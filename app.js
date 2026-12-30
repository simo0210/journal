import { allEntries, putEntries, deleteEntry, clearEntries, encryptBackup, decryptBackup, mergeEntries, listModels, chat, visible, context } from './core.js';

const $ = id => document.getElementById(id);
const PROMPT = `Tu accompagnes la personne dans son journal intime. Réponds dans sa langue, avec chaleur et sobriété, en quelques phrases.
Reflète l'essentiel de ce qu'elle dit, puis pose au plus une question ouverte. Ne donne de conseils que si elle en demande.
Ne pose pas de diagnostic et ne flatte pas. Si elle évoque un danger pour elle ou autrui, encourage-la à contacter tout de suite les urgences locales ou un proche.
Écris en texte simple, sans Markdown.`;
const PROVIDERS = {
  groq: ['Groq', 'https://api.groq.com/openai/v1', "Active Zero Data Retention dans les réglages de ton compte Groq avant d'écrire quoi que ce soit d'intime."],
  mistral: ['Mistral', 'https://api.mistral.ai/v1', "Vérifie dans ton compte l'entraînement sur tes données et la durée de conservation : ce sont deux réglages distincts."],
  together: ['Together AI', 'https://api.together.xyz/v1', 'Vérifie les réglages de confidentialité de ton compte.'],
  ollama: ['Ollama (chez toi)', 'http://localhost:11434/v1', "Aucune clé requise. Depuis le téléphone, il faut une adresse HTTPS vers ton ordinateur et autoriser l'origine de l'app avec OLLAMA_ORIGINS."],
  custom: ['Autre', '', "Toute API compatible avec le format OpenAI."],
};

/* ---------- État ---------- */
const load = () => { try { return JSON.parse(localStorage.getItem('settings')) ?? {}; } catch { return {}; } };
// Une configuration par fournisseur : une clé ne part jamais chez un autre.
let settings = { provider: 'groq', configs: {}, prompt: PROMPT, ...load() };
const cfg = () => settings.configs[settings.provider] ??= { url: PROVIDERS[settings.provider][1], key: '', model: '' };
const saveSettings = () => localStorage.setItem('settings', JSON.stringify(settings));
const ready = () => !!(cfg().url && cfg().model);

const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const label = k => {
  const [y, m, d] = k.split('-').map(Number), date = new Date(y, m - 1, d);
  if (k === dayKey()) return "Aujourd'hui";
  return date.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'long', ...(y !== new Date().getFullYear() && { year: 'numeric' }) });
};
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');

let entries = new Map(), current = dayKey(), today = current;
let run = null;      // réponse en cours : { date, ctrl, text }
let failure = null;  // dernière erreur : { date, message }

const entry = date => entries.get(date) ?? { date, messages: [] };
async function add(date, role, content) {
  const e = entry(date);
  const next = { date, messages: [...e.messages, { id: uid(), role, content, ts: Date.now() }] };
  await putEntries([next]);
  entries.set(date, next);
}
async function reload() { entries = new Map((await allEntries()).map(e => [e.date, e])); }

/* ---------- Affichage ---------- */
function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
function button(text, fn, cls) { const b = el('button', cls, text); b.type = 'button'; b.onclick = fn; return b; }
const box = $('messages');
const nearBottom = () => box.scrollHeight - box.scrollTop - box.clientHeight < 120;
const toBottom = () => { box.scrollTop = box.scrollHeight; };

function render() {
  $('title').textContent = label(current);
  box.replaceChildren();
  const msgs = entry(current).messages;
  if (!msgs.length) {
    const e = el('div', 'empty');
    e.append(el('h2', '', 'Une page pour ce que tu as en tête.'),
      el('p', '', ready() ? "Écris librement. Tes pages restent sur cet appareil ; les messages de la journée sont envoyés à ton fournisseur d'IA pour obtenir une réponse."
        : "Tu peux déjà écrire : tout reste sur cet appareil. Pour recevoir des réponses, connecte une IA."));
    if (!ready()) e.append(button("Connecter une IA", openSettings, 'primary'));
    box.append(e);
  }
  for (const m of msgs) box.append(el('div', 'msg ' + m.role, m.content));
  if (run?.date === current) {
    const w = el('div', 'msg assistant'); w.id = 'live'; box.append(w); paintLive();
  } else if (failure?.date === current) {
    const f = el('div', 'error'); f.setAttribute('role', 'alert');
    f.append(el('p', '', failure.message), button('Réessayer', () => answer(current)));
    box.append(f);
  } else if (!run && ready() && msgs.at(-1)?.role === 'user') box.append(button('Demander une réponse', () => answer(current)));
  $('send').textContent = run ? 'Arrêter' : 'Envoyer';
  toBottom();
}
function paintLive() {
  const w = $('live'); if (!w) return;
  const stick = nearBottom(), t = visible(run.text);
  w.textContent = t || 'Réflexion en cours…';
  w.classList.toggle('wait', !t);
  if (stick) toBottom();
}

/* ---------- Conversation ---------- */
async function answer(date) {
  if (run) return;
  if (!ready()) return openSettings();
  failure = null;
  const me = run = { date, ctrl: new AbortController(), text: '' };
  render();
  let error = null;
  try {
    await chat({ ...cfg() }, [{ role: 'system', content: settings.prompt }, ...context(entry(date).messages)], me.ctrl.signal, t => { me.text = t; paintLive(); });
    if (!visible(me.text)) error = "Le modèle n'a rien répondu.";
  } catch (e) { if (e.name !== 'AbortError') error = e.message; }
  // Un arrêt ou une coupure garde le texte déjà reçu.
  const text = visible(me.text);
  try { if (text && !me.discard) await add(date, 'assistant', text); } catch { error = "La réponse n'a pas pu être enregistrée sur l'appareil."; }
  if (error && !me.discard) failure = { date, message: error };
  run = null;
  render();
}
const input = $('input');
const grow = () => { input.style.height = 'auto'; input.style.height = input.scrollHeight + 2 + 'px'; };
input.addEventListener('input', () => { localStorage.setItem('draft', input.value); grow(); });
input.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer:fine)').matches) { e.preventDefault(); if (!run) $('composer').requestSubmit(); }
});
let sending = false;
$('composer').addEventListener('submit', async e => {
  e.preventDefault();
  if (run) return run.ctrl.abort();
  const text = input.value.trim();
  if (!text || sending) return;
  sending = true;
  rollover();
  const date = current;
  try {
    await add(date, 'user', text);
    input.value = ''; localStorage.removeItem('draft'); grow();
    failure = null;
    render();
    navigator.storage?.persist?.();
    if (ready()) answer(date);
  } catch { failure = { date, message: "Impossible d'enregistrer sur l'appareil. Ton texte est toujours dans le champ." }; render(); }
  finally { sending = false; }
});

/* ---------- Boîtes de dialogue ---------- */
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();
// Deux appuis pour une action définitive.
function confirmTwice(b, fn, ask = 'Confirmer') {
  const text = b.textContent; let timer;
  b.onclick = () => {
    if (b.dataset.armed) { clearTimeout(timer); delete b.dataset.armed; b.textContent = text; return fn(); }
    b.dataset.armed = 1; b.textContent = ask;
    timer = setTimeout(() => { delete b.dataset.armed; b.textContent = text; }, 4000);
  };
}
function discard(date) { if (run && (!date || run.date === date)) { run.discard = true; run.ctrl.abort(); } }

function renderList() {
  const q = $('search').value.trim().toLocaleLowerCase('fr');
  const dates = [...new Set([dayKey(), ...entries.keys()])].sort().reverse();
  const items = [];
  for (const d of dates) {
    const msgs = entry(d).messages;
    const hit = q ? msgs.find(m => m.content.toLocaleLowerCase('fr').includes(q)) : msgs.find(m => m.role === 'user');
    if (q && !hit) continue;
    const li = el('li'), b = button('', () => { current = d; $('list-dialog').close(); render(); }, 'day');
    const at = q ? Math.max(0, hit.content.toLocaleLowerCase('fr').indexOf(q) - 15) : 0;
    b.append(el('strong', '', label(d)), el('span', '', hit ? hit.content.slice(at, at + 120) : 'Page vide'));
    li.append(b);
    if (msgs.length) {
      const del = button('Supprimer', null, 'danger');
      del.setAttribute('aria-description', label(d));
      confirmTwice(del, async () => { discard(d); await deleteEntry(d); entries.delete(d); if (failure?.date === d) failure = null; render(); renderList(); });
      li.append(del);
    }
    items.push(li);
  }
  $('days').replaceChildren(...(items.length ? items : [el('li', '', 'Aucune page ne correspond.')]));
}
$('open-list').onclick = () => { $('search').value = ''; renderList(); $('list-dialog').showModal(); };
$('search').oninput = renderList;

for (const [id, [name]] of Object.entries(PROVIDERS)) $('provider').append(new Option(name, id));
function fillSettings() {
  $('provider').value = settings.provider;
  $('provider-note').textContent = PROVIDERS[settings.provider][2];
  for (const f of ['url', 'key', 'model']) $(f).value = cfg()[f];
  $('prompt').value = settings.prompt;
  $('models').replaceChildren(); $('model-list').hidden = true; $('ai-status').textContent = '';
}
function openSettings() { fillSettings(); $('backup-status').textContent = ''; $('settings-dialog').showModal(); }
$('open-settings').onclick = openSettings;
$('settings-dialog').addEventListener('close', () => { $('pass').value = ''; render(); });
$('provider').onchange = () => { settings.provider = $('provider').value; saveSettings(); fillSettings(); };
for (const f of ['url', 'key', 'model']) $(f).oninput = () => { cfg()[f] = $(f).value.trim(); saveSettings(); };
$('prompt').oninput = () => { settings.prompt = $('prompt').value; saveSettings(); };
$('reset-prompt').onclick = () => { settings.prompt = $('prompt').value = PROMPT; saveSettings(); };
$('model-list').onchange = () => { if ($('model-list').value) { cfg().model = $('model').value = $('model-list').value; saveSettings(); } };
$('load-models').onclick = async () => {
  const s = $('ai-status'), provider = settings.provider;
  s.textContent = 'Connexion…'; $('load-models').disabled = true;
  try {
    const ids = await listModels({ ...cfg() });
    if (provider !== settings.provider) return;
    $('models').replaceChildren(...ids.map(i => new Option(i, i)));
    $('model-list').replaceChildren(new Option('Choisir un modèle…', ''), ...ids.map(i => new Option(i, i)));
    $('model-list').value = ids.includes(cfg().model) ? cfg().model : '';
    $('model-list').hidden = !ids.length;
    s.textContent = ids.length ? `Connexion réussie : ${ids.length} modèle${ids.length > 1 ? 's' : ''}.` : 'Connexion réussie, mais aucun modèle disponible.';
  } catch (e) { if (provider === settings.provider) s.textContent = e.message; }
  finally { $('load-models').disabled = false; }
};

/* ---------- Sauvegarde ---------- */
const backup = t => { $('backup-status').textContent = t; };
function download(file) {
  const a = el('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
$('export').onclick = async () => {
  if ($('pass').value.length < 12) return backup('Choisis un mot de passe de 12 caractères ou plus.');
  if (!entries.size) return backup("Le journal est vide : rien à exporter.");
  backup('Chiffrement…');
  try {
    const file = new File([await encryptBackup([...entries.values()], $('pass').value)], `journal-${dayKey()}.json`, { type: 'application/json' });
    if (matchMedia('(pointer:coarse)').matches && navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file] }); }
      catch (e) { if (e.name === 'AbortError') return backup('Export annulé.'); download(file); }
    } else download(file);
    backup('Sauvegarde créée. Garde le mot de passe en lieu sûr.');
  } catch (e) { backup(e.message); }
};
$('import').onclick = () => $('pass').value ? $('file').click() : backup("Saisis d'abord le mot de passe de la sauvegarde.");
$('file').onchange = async () => {
  const file = $('file').files[0]; $('file').value = '';
  if (!file) return;
  if (run) return backup("Attends la fin de la réponse en cours, puis réessaie.");
  backup('Déchiffrement…');
  try {
    const list = mergeEntries(entries, await decryptBackup(await file.text(), $('pass').value));
    await putEntries(list); await reload(); render();
    backup(`${list.length} journée${list.length > 1 ? 's importées' : ' importée'}. Rien n'a été écrasé.`);
  } catch (e) { backup(e.message); }
};
confirmTwice($('wipe'), async () => {
  discard(); await clearEntries(); localStorage.clear(); location.reload();
}, 'Tout effacer définitivement ?');

/* ---------- Démarrage ---------- */
// Passe à la nouvelle page après minuit si on était sur celle du jour.
function rollover() { const now = dayKey(); if (now !== today) { if (current === today) current = now; today = now; } }
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || run || sending) return;
  const before = current, count = entry(current).messages.length;
  await reload(); rollover();
  if (!run && (before !== current || count !== entry(current).messages.length)) render();
});
try { await reload(); } catch { failure = { date: current, message: "Le stockage local est indisponible. Quitte la navigation privée, puis recharge l'app." }; }
input.value = localStorage.getItem('draft') ?? '';
render(); grow();
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
