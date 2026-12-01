'use strict';

// Pairing details live only on this phone (localStorage), never in the code.
const store = {
  get(k) { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

const $ = (id) => document.getElementById(id);
let bridgeUrl = store.get('bridgeUrl');
let bridgeKey = store.get('bridgeKey');
let target = store.get('target') || 'firetv';

// ---- Pairing link: https://<app>/#pair=<base64url {"u": url, "k": key}> ----
(function readPairLink() {
  const m = location.hash.match(/pair=([\w-]+)/);
  if (!m) return;
  try {
    const json = atob(m[1].replace(/-/g, '+').replace(/_/g, '/'));
    const { u, k } = JSON.parse(json);
    if (u && k) {
      bridgeUrl = u; bridgeKey = k;
      store.set('bridgeUrl', u); store.set('bridgeKey', k);
      setTimeout(() => toast('Paired with your bridge', true), 300);
    }
  } catch {
    setTimeout(() => toast('That pairing link looks broken'), 300);
  }
  history.replaceState(null, '', location.pathname);
})();

// ---- Talking to the bridge ----
async function api(path, body) {
  if (!bridgeUrl || !bridgeKey) {
    openSettings();
    throw new Error('Pair this phone with the bridge first');
  }
  const res = await fetch(bridgeUrl.replace(/\/$/, '') + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${bridgeKey}`, ...(body && { 'Content-Type': 'application/json' }) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Bridge error ${res.status}`);
  return data;
}

function send(path, body) {
  api(path, body).then(
    () => setStatus('ok'),
    (e) => {
      toast(friendly(e));
      if (e.name === 'TimeoutError' || e instanceof TypeError) setStatus('bad');
    },
  );
}

function friendly(e) {
  if (e.name === 'TimeoutError') return 'The bridge took too long to answer';
  if (e instanceof TypeError) return "Can't reach the bridge. Is the computer at home on?";
  return e.message;
}

// ---- Status pill ----
function setStatus(state, text) {
  $('statusDot').className = 'dot ' + ({ ok: 'on', bad: 'off' }[state] || '');
  $('statusText').textContent = text || { ok: 'Connected', bad: 'Bridge offline', '': 'Not paired' }[state || ''];
}

async function refreshStatus() {
  if (!bridgeUrl || !bridgeKey) return setStatus('');
  try {
    const s = await api('/api/status');
    const problems = [];
    if (!s.roku.ok) problems.push('TV');
    if (!s.firetv.ok) problems.push('Fire TV');
    setStatus(problems.length ? 'bad' : 'ok', problems.length ? `${problems.join(' & ')} not responding` : 'Connected');
    renderLights(s.lightScenes || []);
    return s;
  } catch (e) {
    setStatus('bad', e.message.includes('key') ? 'Re-pair needed' : 'Bridge offline');
    throw e;
  }
}

// ---- Buttons ----
function deviceOf(btn) {
  return btn.dataset.device || target;
}

function press(btn) {
  send('/api/press', { device: deviceOf(btn), key: btn.dataset.key });
}

document.querySelectorAll('[data-key]').forEach((btn) => {
  if (btn.hasAttribute('data-repeat')) {
    // Press and hold repeats, like a real remote.
    let delay, repeat;
    const stop = () => {
      clearTimeout(delay); clearInterval(repeat);
      btn.classList.remove('pressed');
    };
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      btn.setPointerCapture?.(e.pointerId);
      btn.classList.add('pressed');
      press(btn);
      delay = setTimeout(() => { repeat = setInterval(() => press(btn), 200); }, 450);
    });
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((t) => btn.addEventListener(t, stop));
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  } else {
    btn.addEventListener('click', () => press(btn));
  }
});

document.querySelectorAll('[data-app]').forEach((btn) => {
  btn.addEventListener('click', () => send('/api/app', { app: btn.dataset.app }));
});

document.querySelectorAll('[data-scene]').forEach((btn) => {
  btn.addEventListener('click', () => send('/api/scene', { scene: btn.dataset.scene }));
});

// ---- Light scenes (whatever is set up in the bridge's config.json) ----
function renderLights(names) {
  store.set('lightScenes', JSON.stringify(names));
  const box = $('lightButtons');
  box.replaceChildren(...names.map((name) => {
    const b = document.createElement('button');
    b.className = 'pill';
    b.textContent = name;
    b.addEventListener('click', () => send('/api/lights', { scene: name }));
    return b;
  }));
  $('lights').hidden = names.length === 0;
}
try { renderLights(JSON.parse(store.get('lightScenes') || '[]')); } catch {}

// ---- Fire TV / TV tabs ----
function setTarget(t) {
  target = t;
  store.set('target', t);
  document.querySelectorAll('.tab').forEach((tab) => tab.setAttribute('aria-selected', String(tab.dataset.target === t)));
  $('tvExtras').hidden = t !== 'roku';
  $('kbTarget').textContent = t === 'roku' ? 'TV' : 'Fire TV';
}
document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => setTarget(tab.dataset.target)));
setTarget(target);

// ---- Keyboard sheet ----
$('openKeyboard').addEventListener('click', () => {
  $('kbInput').value = '';
  $('keyboardSheet').showModal();
  $('kbInput').focus();
});
$('kbCancel').addEventListener('click', () => $('keyboardSheet').close());
$('keyboardForm').addEventListener('submit', () => {
  const text = $('kbInput').value;
  if (text) send('/api/text', { device: target, text });
});

// ---- Settings sheet ----
function openSettings() {
  $('setUrl').value = bridgeUrl;
  $('setKey').value = bridgeKey;
  $('deviceStatus').innerHTML = '';
  if (!$('settingsSheet').open) $('settingsSheet').showModal();
}
$('openSettings').addEventListener('click', openSettings);
$('status').addEventListener('click', openSettings);
$('setClose').addEventListener('click', () => $('settingsSheet').close());
$('settingsForm').addEventListener('submit', () => {
  bridgeUrl = $('setUrl').value.trim();
  bridgeKey = $('setKey').value.trim();
  store.set('bridgeUrl', bridgeUrl);
  store.set('bridgeKey', bridgeKey);
  refreshStatus().catch(() => {});
});
$('setTest').addEventListener('click', async () => {
  bridgeUrl = $('setUrl').value.trim();
  bridgeKey = $('setKey').value.trim();
  const out = $('deviceStatus');
  out.textContent = 'Checking...';
  try {
    const s = await refreshStatus();
    const line = (label, d, extra) =>
      `<div class="${d.ok ? 's-ok' : 's-bad'}">${d.ok ? '✓' : '✗'} ${label}${d.ok ? (extra ? ` (${extra})` : '') : `: ${escapeHtml(d.error || 'not responding')}`}</div>`;
    out.innerHTML = '<div class="s-ok">✓ Bridge</div>' + line('TV', s.roku, escapeHtml(s.roku.name || '')) + line('Fire TV', s.firetv);
  } catch (e) {
    out.innerHTML = `<div class="s-bad">✗ ${escapeHtml(friendly(e))}</div>`;
  }
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---- Toast ----
let toastTimer;
function toast(msg, good) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast show' + (good ? ' good' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast' + (good ? ' good' : ''); }, 3500);
}

// ---- Start ----
refreshStatus().catch(() => {});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshStatus().catch(() => {});
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
