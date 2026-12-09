'use strict';

// Pairing details live only on this phone (localStorage), never in the code.
const store = {
  get(k) { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

const $ = (id) => document.getElementById(id);

// ---- Fallbacks so older iPads (iOS 12-15) work too ----
function timeoutSignal(ms) {
  if (window.AbortSignal && AbortSignal.timeout) return AbortSignal.timeout(ms);
  if (!window.AbortController) return undefined;
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}
function openSheet(el) {
  if (el.hasAttribute('open')) return;
  if (typeof el.showModal === 'function') el.showModal();
  else { el.classList.add('fallback'); el.setAttribute('open', ''); }
}
function closeSheet(el) {
  if (typeof el.close === 'function') el.close();
  else el.removeAttribute('open');
}
let bridgeUrl = store.get('bridgeUrl');
let bridgeKey = store.get('bridgeKey');
let target = store.get('target') || 'firetv';

// ---- Pairing link: https://<app>/#pair=<base64url {"u": url, "k": key}> ----
// iOS gives a Home Screen app its own empty storage, separate from Safari. So in
// Safari the pairing stays in the page address: "Add to Home Screen" then saves
// it, and the Home Screen app pairs itself the first time it opens.
const standalone = window.navigator.standalone === true ||
  (window.matchMedia && matchMedia('(display-mode: standalone)').matches);

function applyPairing(text) {
  const m = String(text || '').match(/pair=([\w-]+)/);
  if (!m) return false;
  try {
    const { u, k } = JSON.parse(atob(m[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (!u || !k) return false;
    bridgeUrl = u; bridgeKey = k;
    store.set('bridgeUrl', u); store.set('bridgeKey', k);
    return true;
  } catch {
    return false;
  }
}

(function readPairLink() {
  if (!/pair=/.test(location.hash)) return;
  const ok = applyPairing(location.hash);
  if (!ok) setTimeout(() => toast('That pairing link looks broken'), 300);
  else if (standalone) setTimeout(() => toast('Paired with your bridge', true), 300);
  else setTimeout(() => toast('Paired! Now tap Share, then "Add to Home Screen"', true), 300);
  // Keep the pairing in the address in Safari so "Add to Home Screen" captures it.
  if (standalone || !ok) history.replaceState(null, '', location.pathname);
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
    signal: timeoutSignal(path === '/api/picture' ? 25000 : 10000), // picture changes step through menus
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
      if (e.name === 'TimeoutError' || e.name === 'AbortError' || e instanceof TypeError) setStatus('bad');
    },
  );
}

function friendly(e) {
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return 'The bridge took too long to answer';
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
    const hasPointer = !!window.PointerEvent;
    btn.addEventListener(hasPointer ? 'pointerdown' : 'touchstart', (e) => {
      e.preventDefault();
      if (hasPointer && btn.setPointerCapture) btn.setPointerCapture(e.pointerId);
      btn.classList.add('pressed');
      press(btn);
      delay = setTimeout(() => { repeat = setInterval(() => press(btn), 200); }, 450);
    });
    (hasPointer ? ['pointerup', 'pointercancel', 'lostpointercapture'] : ['touchend', 'touchcancel']).forEach((t) => btn.addEventListener(t, stop));
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  } else if (btn.dataset.holdKey) {
    // Tap sends the normal key; press and hold sends a second one. Home uses
    // this: tap opens Projectivy, hold opens the Fire TV's own home screen.
    let timer, held = false;
    const cancel = () => clearTimeout(timer);
    const hasPointer = !!window.PointerEvent;
    btn.addEventListener(hasPointer ? 'pointerdown' : 'touchstart', () => {
      held = false;
      cancel();
      timer = setTimeout(() => {
        if (deviceOf(btn) !== 'firetv') return;
        held = true;
        toast('Fire TV home screen', true);
        send('/api/press', { device: 'firetv', key: btn.dataset.holdKey });
      }, 600);
    });
    (hasPointer ? ['pointerup', 'pointercancel', 'pointerleave'] : ['touchend', 'touchcancel']).forEach((t) => btn.addEventListener(t, cancel));
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
    btn.addEventListener('click', () => {
      if (held) { held = false; return; }
      press(btn);
    });
  } else {
    btn.addEventListener('click', () => press(btn));
  }
});

document.querySelectorAll('[data-app]').forEach((btn) => {
  btn.addEventListener('click', () => send('/api/app', { app: btn.dataset.app }));
});

// Picture mode: the bridge steps through the TV's * menu, which takes a few seconds.
document.querySelectorAll('[data-picture]').forEach((btn) => {
  btn.addEventListener('click', () => {
    toast(`Setting the picture to ${btn.dataset.picture}...`, true);
    send('/api/picture', { mode: btn.dataset.picture });
  });
});

document.querySelectorAll('[data-scene]').forEach((btn) => {
  btn.addEventListener('click', () => send('/api/scene', { scene: btn.dataset.scene }));
});

// ---- Light scenes (whatever is set up in the bridge's config.json) ----
function renderLights(names) {
  store.set('lightScenes', JSON.stringify(names));
  const box = $('lightButtons');
  box.innerHTML = '';
  names.forEach((name) => {
    const b = document.createElement('button');
    b.className = 'pill';
    b.textContent = name;
    b.addEventListener('click', () => send('/api/lights', { scene: name }));
    box.appendChild(b);
  });
  $('lights').hidden = names.length === 0;
}
try { renderLights(JSON.parse(store.get('lightScenes') || '[]')); } catch {}

// ---- Fire TV / TV tabs ----
function setTarget(t) {
  target = t;
  store.set('target', t);
  document.querySelectorAll('.tab').forEach((tab) => tab.setAttribute('aria-selected', String(tab.dataset.target === t)));
  $('tvExtras').hidden = t !== 'roku';
  $('remote').classList.toggle('tv-tab', t === 'roku');
  $('kbTarget').textContent = t === 'roku' ? 'TV' : 'Fire TV';
}
document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => setTarget(tab.dataset.target)));
// The * button opens the TV's options menu, so the arrows should go to the TV next.
document.querySelector('[data-key="star"]').addEventListener('click', () => setTarget('roku'));
setTarget(target);

// ---- Keyboard sheet ----
$('openKeyboard').addEventListener('click', () => {
  $('kbInput').value = '';
  openSheet($('keyboardSheet'));
  $('kbInput').focus();
});
$('kbCancel').addEventListener('click', () => closeSheet($('keyboardSheet')));
$('keyboardForm').addEventListener('submit', (e) => {
  e.preventDefault();
  closeSheet($('keyboardSheet'));
  const text = $('kbInput').value;
  if (text) send('/api/text', { device: target, text });
});

// ---- Settings sheet ----
// Pasting a pairing link into settings pairs straight away.
$('setLink').addEventListener('input', () => {
  if (applyPairing($('setLink').value)) {
    $('setLink').value = '';
    $('setUrl').value = bridgeUrl;
    $('setKey').value = bridgeKey;
    toast('Paired with your bridge', true);
    refreshStatus().catch(() => {});
  }
});

function openSettings() {
  $('setLink').value = '';
  $('setUrl').value = bridgeUrl;
  $('setKey').value = bridgeKey;
  $('deviceStatus').innerHTML = '';
  openSheet($('settingsSheet'));
}
$('openSettings').addEventListener('click', openSettings);
$('status').addEventListener('click', openSettings);
$('setClose').addEventListener('click', () => closeSheet($('settingsSheet')));
$('settingsForm').addEventListener('submit', (e) => {
  e.preventDefault();
  closeSheet($('settingsSheet'));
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
