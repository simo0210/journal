// Stockage local, chiffrement des sauvegardes et appels à l'API.

/* ---------- IndexedDB ---------- */
let dbPromise;
function db() {
  return dbPromise ??= new Promise((ok, ko) => {
    const r = indexedDB.open('journal', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('entries', { keyPath: 'date' });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => ko(r.error);
  });
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((ok, ko) => {
    const t = d.transaction('entries', mode);
    const req = fn(t.objectStore('entries'));
    t.oncomplete = () => ok(req?.result);
    t.onerror = t.onabort = () => ko(t.error);
  });
}
export const allEntries = () => tx('readonly', s => s.getAll());
export const putEntries = list => tx('readwrite', s => { list.forEach(e => s.put(e)); });
export const deleteEntry = date => tx('readwrite', s => s.delete(date));
export const clearEntries = () => tx('readwrite', s => s.clear());

/* ---------- Sauvegarde chiffrée : PBKDF2-SHA256 + AES-256-GCM ---------- */
const ITER = 600000;
const b64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 32768) s += String.fromCharCode(...u8.subarray(i, i + 32768)); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function derive(pass, salt, iterations) {
  if (!crypto.subtle) throw new Error("Le chiffrement exige une page en HTTPS (ou localhost).");
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, k,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function encryptBackup(entries, pass) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await derive(pass, salt, ITER);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(entries)));
  return JSON.stringify({ format: 'journal-backup', version: 1, iterations: ITER, salt: b64(salt), iv: b64(iv), data: b64(new Uint8Array(data)) });
}
export async function decryptBackup(text, pass) {
  let f;
  try { f = JSON.parse(text); } catch { throw new Error("Ce fichier n'est pas une sauvegarde du journal."); }
  if (f?.format !== 'journal-backup' || f.version !== 1 || !(f.iterations > 0 && f.iterations <= 5e6)) throw new Error("Ce fichier n'est pas une sauvegarde reconnue.");
  const key = await derive(pass, unb64(f.salt), f.iterations);
  let plain;
  try { plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(f.iv) }, key, unb64(f.data)); }
  catch { throw new Error('Mot de passe incorrect ou fichier abîmé.'); }
  const entries = JSON.parse(new TextDecoder().decode(plain));
  const good = Array.isArray(entries) && entries.every(e => /^\d{4}-\d\d-\d\d$/.test(e?.date) && Array.isArray(e.messages) &&
    e.messages.every(m => typeof m.id === 'string' && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string' && Number.isFinite(m.ts)));
  if (!good) throw new Error('Contenu de la sauvegarde invalide.');
  return entries;
}
// Fusion sans perte : on garde les messages des deux côtés.
export function mergeEntries(current, incoming) {
  return incoming.map(e => {
    const byId = new Map(e.messages.map(m => [m.id, m]));
    for (const m of current.get(e.date)?.messages ?? []) byId.set(m.id, m);
    return { date: e.date, messages: [...byId.values()].sort((a, b) => a.ts - b.ts) };
  });
}

/* ---------- API au format OpenAI ---------- */
async function call(cfg, path, init = {}) {
  let url;
  try { url = new URL(cfg.url.trim().replace(/\/+$/, '') + path); } catch { throw new Error("L'URL de l'API est invalide."); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local && (cfg.key || location.protocol === 'https:'))
    throw new Error("Cette URL n'est pas en HTTPS. Utilise une adresse sécurisée, par exemple avec Tailscale Serve.");
  let r;
  try {
    r = await fetch(url, { ...init, credentials: 'omit', cache: 'no-store',
      headers: { ...(init.body && { 'Content-Type': 'application/json' }), ...(cfg.key && { Authorization: 'Bearer ' + cfg.key.trim() }) } });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error(navigator.onLine ? "Connexion impossible. Vérifie l'URL ; le fournisseur refuse peut-être aussi les appels depuis un navigateur (CORS)." : 'Tu es hors ligne.');
  }
  if (r.ok) return r;
  let detail = '';
  try { const j = await r.json(); detail = j.error?.message ?? j.message ?? ''; } catch {}
  const why = { 401: 'Clé API refusée.', 403: 'Accès refusé par le fournisseur.', 404: 'URL ou modèle introuvable.', 429: 'Limite du fournisseur atteinte. Réessaie plus tard.' }[r.status] ?? `Erreur ${r.status} du fournisseur.`;
  throw new Error(detail ? `${why} ${String(detail).slice(0, 300)}` : why);
}
export async function listModels(cfg) {
  const j = await (await call(cfg, '/models')).json();
  return (Array.isArray(j) ? j : j.data ?? []).map(m => m.id).filter(Boolean).sort();
}
export async function chat(cfg, messages, signal, onText) {
  const r = await call(cfg, '/chat/completions', { method: 'POST', signal, body: JSON.stringify({ model: cfg.model, messages, stream: true }) });
  let text = '';
  if (r.headers.get('content-type')?.includes('application/json')) {
    text = (await r.json()).choices?.[0]?.message?.content ?? '';
    onText(text);
    return text;
  }
  const line = l => {
    if (!l.startsWith('data:')) return;
    const d = l.slice(5).trim();
    if (!d || d === '[DONE]') return;
    const j = JSON.parse(d);
    if (j.error) throw new Error(j.error.message ?? 'Réponse interrompue par le fournisseur.');
    const c = j.choices?.[0]?.delta?.content;
    if (typeof c === 'string' && c) onText(text += c);
  };
  const reader = r.body.getReader(), dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    buf += done ? dec.decode() : dec.decode(value, { stream: true });
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    lines.forEach(line);
    if (done) { line(buf); return text; }
  }
}
// Certains modèles affichent leur raisonnement entre balises <think>.
export const visible = t => t.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();
// Limite ce qui est envoyé : les derniers messages de la journée seulement.
export function context(messages, max = 24000) {
  const out = [];
  let n = 0;
  for (const m of messages.slice(-40).reverse()) {
    n += m.content.length;
    if (out.length && n > max) break;
    out.unshift({ role: m.role, content: m.content });
  }
  return out;
}
