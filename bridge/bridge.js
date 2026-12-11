#!/usr/bin/env node
// Couch Remote bridge: runs on an always-on computer at home and turns
// button presses from the web app into commands for the Roku TV (ECP over
// HTTP) and the Fire TV Stick (ADB over the network).
//
//   node bridge.js            start the bridge
//   node bridge.js discover   find the Roku TV and Fire TV on your Wi-Fi
//   node bridge.js pair [url] print the link that pairs a phone with this bridge
//                             (url = the bridge's https address; saved for next time)
//   node bridge.js apps       show which Fire TV apps the app buttons will open
//   node bridge.js lights     pair with Philips Hue and list Hue rooms and Kasa devices
//
// No npm packages needed. Requires Node 18+ and the `adb` command
// (Android platform-tools) for the Fire TV.

'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const dgram = require('dgram');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const CONFIG_PATH = process.env.COUCH_REMOTE_CONFIG || path.join(__dirname, 'config.json');
const MOCK = process.env.MOCK === '1';

// ---------------------------------------------------------------- config ---

function loadConfig() {
  let cfg = {};
  if (fs.existsSync(CONFIG_PATH)) {
    cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  }
  const defaults = {
    port: 8787,
    key: '',                 // shared secret the phones send; generated on first run
    rokuIp: '',              // e.g. "192.168.1.40"
    fireTvIp: '',            // e.g. "192.168.1.41"
    fireTvInput: 'InputHDMI1', // which TV input the Fire TV is plugged into
    volumeTarget: 'firetv',  // where volume buttons go: "firetv" | "roku" | "none"
    publicUrl: '',           // the bridge's https address, e.g. from Tailscale Funnel
    webAppUrl: 'https://couch-remote-chi.vercel.app', // the Vercel address of the remote app
  };
  cfg = { ...defaults, ...cfg };
  if (!cfg.key) {
    cfg.key = crypto.randomBytes(24).toString('base64url');
    saveConfig(cfg);
    console.log(`Created ${CONFIG_PATH} with a new secret key.`);
  }
  return cfg;
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n');
}

const config = loadConfig();
const lights = require('./lights')(config, saveConfig, MOCK);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ Roku ---
// Roku External Control Protocol: https://developer.roku.com/docs/developer-program/dev-tools/external-control-api.md

const ROKU_KEYS = {
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', ok: 'Select',
  back: 'Back', home: 'Home', menu: 'Info', star: 'Info', replay: 'InstantReplay',
  play: 'Play', rew: 'Rev', ff: 'Fwd',
  volup: 'VolumeUp', voldown: 'VolumeDown', mute: 'VolumeMute',
  power: 'Power', poweron: 'PowerOn', poweroff: 'PowerOff',
  'input:HDMI1': 'InputHDMI1', 'input:HDMI2': 'InputHDMI2',
  'input:HDMI3': 'InputHDMI3', 'input:HDMI4': 'InputHDMI4',
  'input:Tuner': 'InputTuner', 'input:AV1': 'InputAV1',
};

const roku = {
  base() {
    if (!config.rokuIp) throw new Error('Roku TV address not set. Run: node bridge.js discover');
    return `http://${config.rokuIp}:8060`;
  },
  async post(pathname) {
    if (MOCK) return log('roku', pathname);
    const res = await fetch(this.base() + pathname, { method: 'POST', signal: AbortSignal.timeout(3000) });
    if (res.status === 403) {
      throw new Error('The TV is blocking remote control. On the TV: Settings > System > Advanced system settings > Control by mobile apps > Network access > Permissive.');
    }
    if (!res.ok) throw new Error(`Roku TV answered ${res.status} for ${pathname}`);
  },
  async press(key) {
    const k = ROKU_KEYS[key] || (/^Input\w+$/.test(key) ? key : null);
    if (!k) throw new Error(`Unknown Roku key: ${key}`);
    await this.post(`/keypress/${k}`);
  },
  async text(str) {
    for (const ch of str) await this.post(`/keypress/Lit_${encodeURIComponent(ch)}`);
  },
  // What the TV is showing, e.g. "tvinput.hdmi1" for HDMI 1.
  async activeApp() {
    if (MOCK) return 'tvinput.hdmi1';
    const res = await fetch(this.base() + '/query/active-app', { signal: AbortSignal.timeout(2000) });
    const xml = await res.text();
    return ((xml.match(/<app[^>]*\bid="([^"]*)"/) || [])[1] || '').toLowerCase();
  },
  async info() {
    if (MOCK) return { ok: true, name: 'Mock Roku TV', power: 'PowerOn' };
    try {
      const res = await fetch(this.base() + '/query/device-info', { signal: AbortSignal.timeout(2000) });
      const xml = await res.text();
      const tag = (t) => (xml.match(new RegExp(`<${t}>([^<]*)</${t}>`)) || [])[1];
      return { ok: true, name: tag('user-device-name') || tag('friendly-device-name') || 'Roku TV', power: tag('power-mode') };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  },
};

// --------------------------------------------------------------- Fire TV ---
// Android keycodes sent with `input keyevent` over a persistent `adb shell`.

const FIRETV_KEYS = {
  up: 19, down: 20, left: 21, right: 22, ok: 23,
  back: 4, home: 3, firetvhome: 3, menu: 82,
  play: 85, rew: 89, ff: 90,
  volup: 24, voldown: 25, mute: 164,
  power: 26, poweron: 224, poweroff: 223,
};

// Apps on the Fire TV. Each one is found by matching its package name against
// what's installed, so sideloaded apps work without knowing the exact name.
// Override with "apps": { "cbcgem": "exact.package.name" } in config.json.
const FIRETV_APPS = {
  oneclicktv: { name: '1ClickTV', match: /1click|oneclick/i },
  cbcgem: { name: 'CBC Gem', match: /cbc/i },
  appletv: { name: 'Apple TV', match: /^com\.apple\.atve/ },
  smarttube: { name: 'SmartTube', match: /smarttube|teamsmart|liskovsoft/i },
};

// Reads `dumpsys package <pkg>` and returns "pkg/activity" for the activity
// whose intent filter has MAIN plus LEANBACK_LAUNCHER (preferred) or LAUNCHER.
function parseLaunchActivity(text, pkg) {
  const found = {};
  let current = null;
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*[0-9a-f]+\s+(\S+\/\S+)\s+filter\b/);
    if (m) { current = m[1].startsWith(pkg + '/') ? m[1] : null; continue; }
    const c = current && line.match(/Category: "android\.intent\.category\.(LEANBACK_LAUNCHER|LAUNCHER)"/);
    if (c && !found[c[1]]) found[c[1]] = current;
  }
  return found.LEANBACK_LAUNCHER || found.LAUNCHER || '';
}

function adb(args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile('adb', args, { timeout }, (err, stdout, stderr) => {
      resolve({ err, out: `${stdout || ''}${stderr || ''}`.trim() });
    });
  });
}

const firetv = {
  shell: null,
  buffer: '',
  waiters: new Map(),
  seq: 0,
  queue: [],
  busy: false,
  lastError: '',
  keyCmd: 'input keyevent',

  serial() {
    if (!config.fireTvIp) throw new Error('Fire TV address not set. Run: node bridge.js discover');
    return `${config.fireTvIp}:5555`;
  },

  async connect() {
    const { err, out } = await adb(['connect', this.serial()]);
    if (err && err.code === 'ENOENT') throw new Error('The "adb" command is not installed on this computer (see bridge/README.md).');
    if (/failed to authenticate|unauthorized/.test(out)) {
      throw new Error('The Fire TV hasn\'t approved this computer yet. Switch the TV to the Fire TV, then look for "Allow USB debugging?", tick "Always allow from this computer" and press OK.');
    }
    if (!/connected to/.test(out)) throw new Error(`Could not reach the Fire TV: ${out || err?.message}`);
    const state = await adb(['-s', this.serial(), 'get-state']);
    if (/unauthorized/.test(state.out)) {
      throw new Error('The Fire TV is asking for permission. On the TV, tick "Always allow from this computer" and press OK, then try again.');
    }
    if (state.out !== 'device') throw new Error(`Fire TV not ready: ${state.out}`);
  },

  // Connect, and if adb has a stale "offline" connection (Fire TV slept or
  // dropped off Wi-Fi), throw it away and connect fresh.
  async connectFresh() {
    try {
      await this.connect();
    } catch (e) {
      if (/approved|not installed/.test(e.message)) throw e;
      console.log(`  Fire TV: ${e.message}. Reconnecting...`);
      await adb(['disconnect', this.serial()]);
      await this.connect();
    }
  },

  // Only one connection attempt at a time, however many presses arrive meanwhile.
  ensureShell() {
    if (this.shell) return Promise.resolve();
    if (!this.starting) this.starting = this.startShell().finally(() => { this.starting = null; });
    return this.starting;
  },

  async startShell() {
    await this.connectFresh();
    const sh = spawn('adb', ['-s', this.serial(), 'shell'], { stdio: ['pipe', 'pipe', 'pipe'] });
    sh.stdout.on('data', (d) => this.onData(d));
    sh.stderr.on('data', (d) => this.onData(d));
    sh.on('exit', () => {
      if (this.shell === sh) this.shell = null;
      for (const [, w] of this.waiters) w.reject(new Error('Lost the connection to the Fire TV'));
      this.waiters.clear();
    });
    sh.on('error', () => {});
    this.shell = sh;
    await this.pickKeyCommand();
  },

  // `input keyevent` always works but is slow on Fire TV (it starts a small
  // Java program for every press). `cmd input keyevent` is much faster but on
  // some Fire OS versions it reports success without pressing anything, and
  // the bridge can't see the screen to tell. So the slow one is the default;
  // set "fireTvKeyCommand": "cmd" in config.json once it's confirmed to work.
  async pickKeyCommand() {
    this.keyCmd = config.fireTvKeyCommand === 'cmd' ? 'cmd input keyevent' : 'input keyevent';
    console.log(`  Fire TV key command: "${this.keyCmd}"${config.fireTvKeyCommand === 'cmd' ? '' : ' (set "fireTvKeyCommand": "cmd" in config.json to try the faster one)'}`);
  },

  onData(d) {
    this.buffer += d.toString();
    let m;
    while ((m = this.buffer.match(/__DONE_(\d+)__/))) {
      const id = Number(m[1]);
      const before = this.buffer.slice(0, m.index);
      this.buffer = this.buffer.slice(m.index + m[0].length);
      const w = this.waiters.get(id);
      if (w) { this.waiters.delete(id); w.resolve(before.trim()); }
    }
  },

  async run(cmd) {
    if (MOCK) return log('firetv', cmd);
    await this.ensureShell();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        this.shell?.kill();
        reject(new Error('The Fire TV did not respond in time'));
      }, 8000);
      this.waiters.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.shell.stdin.write(`${cmd}; echo __DONE_${id}__\n`);
    });
  },

  // `input keyevent` is slow on Fire TV (it starts a small Java program each
  // time), so presses that arrive while one is running are batched together.
  press(key) {
    if (key === 'home') return this.home();
    if (key === 'firetvhome') return this.fireTvHome();
    const code = FIRETV_KEYS[key];
    if (code === undefined) return Promise.reject(new Error(`Unknown Fire TV key: ${key}`));
    return new Promise((resolve, reject) => {
      this.queue.push({ code, resolve, reject });
      this.drain();
    });
  },

  async drain() {
    if (this.busy || !this.queue.length) return;
    this.busy = true;
    const batch = this.queue.splice(0, 10);
    const started = Date.now();
    try {
      if (monkey.send(batch.map((b) => b.code))) {
        if (!MOCK) console.log(`           (Fire TV fast path, ${Date.now() - started} ms)`);
        batch.forEach((b) => b.resolve());
        return;
      }
      monkey.startSoon();
      const out = await this.run(`${this.keyCmd} ${batch.map((b) => b.code).join(' ')} 2>&1`);
      if (!MOCK) console.log(`           (Fire TV took ${Date.now() - started} ms)${out ? `  Fire TV said: ${out}` : ''}`);
      this.lastError = '';
      batch.forEach((b) => b.resolve());
    } catch (e) {
      this.lastError = e.message;
      batch.forEach((b) => b.reject(e));
    } finally {
      this.busy = false;
      this.drain();
    }
  },

  async packages() {
    if (this._pkgs && Date.now() - this._pkgsAt < 10 * 60 * 1000) return this._pkgs;
    const out = MOCK ? 'package:com.example.oneclicktv\npackage:ca.cbc.gem\npackage:com.apple.atve.amazon.appletv\npackage:com.teamsmart.videomanager.tv\npackage:com.spocky.projengmenu' : await this.run('pm list packages');
    this._pkgs = out.split(/\s+/).filter((l) => l.startsWith('package:')).map((l) => l.slice(8));
    this._pkgsAt = Date.now();
    return this._pkgs;
  },

  async findApp(id) {
    const app = FIRETV_APPS[id];
    if (config.apps?.[id]) return config.apps[id];
    if (!app) throw new Error(`Unknown app: ${id}`);
    const matches = (await this.packages()).filter((p) => app.match.test(p));
    if (!matches.length) throw new Error(`${app.name} doesn't seem to be installed on the Fire TV`);
    // Prefer the shortest name, which skips helper packages like "...tv.service".
    return matches.sort((a, b) => a.length - b.length)[0];
  },

  async launch(id) {
    const pkg = await this.findApp(id);
    await this.run('input keyevent 224'); // wake the TV if it's asleep
    if (!(await this.open(pkg))) {
      this._pkgs = null;
      throw new Error(`Couldn't open ${FIRETV_APPS[id]?.name || id} (${pkg})`);
    }
  },

  // Opens an app's TV home screen by its exact activity name, the way a
  // launcher does. Falls back to a by-category launch, then to "monkey" (which
  // can hang while the fast-keys monkey is running).
  async open(pkg, category = 'LEANBACK_LAUNCHER') {
    const started = (out) => /Starting:/.test(out || '') && !/Error/i.test(out || '');
    const comp = await this.launchActivity(pkg).catch(() => '');
    if (comp && started(await this.run(`am start -n ${comp} 2>&1`))) return true;
    for (const cat of [category, 'LAUNCHER']) {
      const out = await this.run(`am start -a android.intent.action.MAIN -c android.intent.category.${cat} -p ${pkg} 2>&1`);
      if (MOCK || started(out)) return true;
    }
    const out = await this.run(
      `timeout 5 monkey -p ${pkg} -c android.intent.category.LEANBACK_LAUNCHER -c android.intent.category.LAUNCHER 1 2>&1`,
    );
    return /Events injected: 1/.test(out || '');
  },

  // Finds the activity an app shows on the TV home screen (LEANBACK_LAUNCHER),
  // or its phone-style launcher activity, from `dumpsys package`.
  async launchActivity(pkg) {
    this._comps ||= {};
    if (this._comps[pkg]) return this._comps[pkg];
    if (MOCK) return '';
    const comp = parseLaunchActivity(await this.run(`dumpsys package ${pkg}`), pkg);
    if (comp) this._comps[pkg] = comp;
    return comp;
  },

  // Home opens the launcher app (e.g. Projectivy) when one is installed, like
  // the physical remote does. "fireTvHomeApp" in config.json can name another
  // package, or be false to always use Fire TV's own home screen.
  async homeApp() {
    if (config.fireTvHomeApp === false) return '';
    if (config.fireTvHomeApp) return config.fireTvHomeApp;
    return (await this.packages()).find((p) => /projengmenu|projectivy/i.test(p)) || '';
  },

  async home() {
    const pkg = await this.homeApp().catch(() => '');
    if (pkg) {
      if (await this.open(pkg)) return;
      this._pkgs = null;
      console.log(`           (Couldn't open ${pkg} for Home; using Fire TV's home screen)`);
    }
    return this.fireTvHome();
  },

  // Fire TV's own home screen, opened directly so a launcher app that catches
  // the Home key (like Projectivy) can't redirect it.
  async fireTvHome() {
    const out = await this.run('am start -a android.intent.action.MAIN -c android.intent.category.HOME -p com.amazon.tv.launcher 2>&1');
    if (MOCK || (/Starting:/.test(out || '') && !/Error/i.test(out || ''))) return;
    return new Promise((resolve, reject) => {
      this.queue.push({ code: FIRETV_KEYS.home, resolve, reject });
      this.drain();
    });
  },

  async text(str) {
    // `input text` needs spaces as %s and shell-special characters escaped.
    const safe = str.replace(/[^\w %.,@:/+-]/g, '').replace(/ /g, '%s');
    if (safe) await this.run(`input text '${safe}'`);
  },

  async info() {
    if (MOCK) return { ok: true };
    try {
      await this.ensureShell();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  },
};

// ----------------------------------------------------- Fire TV fast keys ---
// Android's "monkey" test tool can stay running on the Fire TV and accept key
// presses over a socket, which avoids the ~1 second startup cost of
// `input keyevent` on every press. If it isn't running, presses fall back to
// `input keyevent` and the bridge restarts it in the background.
// Turn off with "fireTvFastKeys": false in config.json.

const MONKEY_PORT = 1080;   // on the Fire TV
const MONKEY_LOCAL = 11080; // on this computer, forwarded by adb

const monkey = {
  proc: null,
  sock: null,
  starting: null,
  lastFail: 0,

  enabled() {
    return !MOCK && config.fireTvFastKeys !== false && !!config.fireTvIp;
  },

  // Returns true if the presses were sent the fast way.
  send(codes) {
    if (!this.enabled() || !this.sock || this.sock.destroyed) return false;
    try {
      this.sock.write(codes.map((c) => `press ${c}\n`).join(''));
      return true;
    } catch {
      this.down('write failed');
      return false;
    }
  },

  startSoon() {
    if (!this.enabled() || this.starting || this.sock) return;
    if (Date.now() - this.lastFail < 15000) return; // after a failed start, wait before retrying
    this.starting = this.start()
      .then(() => console.log('  Fire TV fast keys: on'))
      .catch((e) => { this.lastFail = Date.now(); this.down(); console.log(`  Fire TV fast keys unavailable for now (${e.message}); using the slower method.`); })
      .finally(() => { this.starting = null; });
  },

  async start() {
    const serial = firetv.serial();
    await firetv.ensureShell();
    // Stop any copy left over from an earlier run, which would hold the port.
    await firetv.run('pkill -f com.android.commands.monkey 2>/dev/null; true');
    await sleep(500);
    let said = '';
    // Exactly as tested on the Fire TV: Fire OS's monkey rejects the extra
    // --ignore-* options and prints its usage text instead of starting.
    const proc = spawn('adb', ['-s', serial, 'shell', 'monkey', '--port', String(MONKEY_PORT)], { stdio: ['ignore', 'pipe', 'pipe'] });
    const collect = (d) => { said = (said + d.toString()).slice(-400); };
    proc.stdout.on('data', collect);
    proc.stderr.on('data', collect);
    let exited = false;
    proc.on('exit', () => { exited = true; if (this.proc === proc) this.down('stopped'); });
    proc.on('error', () => {});
    this.proc = proc;

    const fwd = await adb(['-s', serial, 'forward', `tcp:${MONKEY_LOCAL}`, `tcp:${MONKEY_PORT}`]);
    if (fwd.err) throw new Error(`adb forward failed: ${fwd.out}`);

    // It can take a few seconds to start on the Fire TV. Until it's listening,
    // adb accepts our connection and then closes it straight away, so keep
    // trying until a connection stays open.
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      if (exited) throw new Error(`it exited${said.trim() ? ': ' + said.trim().split('\n').pop() : ''}`);
      await sleep(800);
      const sock = await new Promise((resolve) => {
        const c = net.connect({ host: '127.0.0.1', port: MONKEY_LOCAL });
        c.once('connect', () => resolve(c));
        c.once('error', () => resolve(null));
      });
      if (!sock) continue;
      sock.on('error', () => {});
      await sleep(600);
      if (sock.destroyed) continue;
      sock.setNoDelay(true);
      sock.on('data', () => {});
      sock.on('close', () => { if (this.sock === sock) this.down('connection closed'); });
      this.sock = sock;
      return;
    }
    throw new Error(`it didn't start listening within 12 seconds${said.trim() ? ' (' + said.trim().split('\n').pop() + ')' : ''}`);
  },

  down(why) {
    const wasUp = !!this.sock;
    if (this.sock) this.sock.destroy();
    this.sock = null;
    if (this.proc) this.proc.kill();
    this.proc = null;
    if (wasUp && why) console.log(`  Fire TV fast keys: ${why}; will restart on the next press.`);
  },
};

// On exit, also stop the tool on the Fire TV so the next start finds the port free.
function shutdown() {
  if (monkey.proc && config.fireTvIp) {
    try {
      require('child_process').spawnSync('adb', ['-s', `${config.fireTvIp}:5555`, 'shell', 'pkill -f com.android.commands.monkey'], { timeout: 3000 });
    } catch {}
  }
  monkey.down();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ---------------------------------------------------------------- routing ---

function deviceFor(name) {
  if (name === 'roku') return roku;
  if (name === 'firetv') return firetv;
  if (name === 'sound') {
    if (config.volumeTarget === 'roku') return roku;
    if (config.volumeTarget === 'firetv') return firetv;
    throw new Error('Volume control is not set up yet.');
  }
  throw new Error(`Unknown device: ${name}`);
}

// Turn the TV on and switch it to the Fire TV's input, skipping what's already done.
async function showFireTv() {
  if ((await roku.info()).power !== 'PowerOn') {
    await roku.press('poweron');
    await sleep(2500); // the TV ignores input changes while starting up
  }
  const want = 'tv' + config.fireTvInput.toLowerCase(); // "InputHDMI1" -> "tvinputhdmi1"
  const now = await roku.activeApp().catch(() => '');
  if (now.replace('.', '') !== want) await roku.press(config.fireTvInput);
}

// Picture mode has no direct command, so step through the TV's * menu.
// From the user's TV (menus wrap around, so "press Up until the top" doesn't work):
//   * menu opens on:           Sleep timer        -> Down 1 = Picture settings
//   Picture settings opens on: Display brightness -> Down 1 = Picture mode
//   Picture mode opens on the current mode: Low power, Standard, Vivid, Sports, Movie
// The TV can't report its current mode, so the bridge remembers the last mode
// it set for each input (state.json), starting from config.defaultPictureMode.
const PICTURE_MODES = ['Low power', 'Standard', 'Vivid', 'Sports', 'Movie'];
const STATE_PATH = path.join(path.dirname(CONFIG_PATH), 'state.json');
let pictureBusy = false;

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch { return {}; }
}
function saveState(st) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(st, null, 2) + '\n');
}

async function setPictureMode(name) {
  const modes = config.pictureModes || PICTURE_MODES;
  const target = modes.findIndex((m) => m.toLowerCase() === String(name).toLowerCase());
  if (target < 0) throw new Error(`Unknown picture mode "${name}". Choices: ${modes.join(', ')}`);
  if (pictureBusy) throw new Error('Already changing the picture mode');
  pictureBusy = true;
  // The TV drops presses that arrive too fast, especially while a menu is
  // still sliding in. Both are adjustable in config.json.
  const delay = config.menuDelay || 700;      // between presses within a menu
  const opening = config.menuOpenDelay || 2200; // after opening a menu
  const step = async (key, wait = delay) => { await roku.press(key); await sleep(wait); };
  try {
    const input = (await roku.activeApp().catch(() => '')) || 'unknown';
    const st = loadState();
    st.pictureMode ||= {};
    const currentName = st.pictureMode[input] || config.defaultPictureMode || 'Low power';
    const current = Math.max(0, modes.findIndex((m) => m.toLowerCase() === currentName.toLowerCase()));
    const downs = (target - current + modes.length) % modes.length;

    await step('star', opening);            // open the * menu (on Sleep timer)
    await step('down');                     // Picture settings
    await step('ok', opening);              // (on Display brightness)
    await step('down');                     // Picture mode
    await step('ok', opening);              // (on the current mode)
    for (let i = 0; i < downs; i++) await step('down');
    await step('ok', 1200);                 // choose the mode
    await step('star', 0);                  // close the menu

    st.pictureMode[input] = modes[target];
    saveState(st);
    log('roku', `picture mode ${currentName} -> ${modes[target]} on ${input}`);
  } finally {
    pictureBusy = false;
  }
}

const SCENES = {
  // Turn the TV on, switch to the Fire TV's input and wake the Fire TV.
  async 'watch-firetv'() {
    firetv.press('poweron').catch(() => {});
    await showFireTv();
  },
  async 'all-off'() {
    await firetv.press('poweroff').catch(() => {});
    await roku.press('poweroff');
  },
};

function log(device, what) {
  console.log(`${new Date().toLocaleTimeString()}  ${device.padEnd(6)} ${what}`);
}

// ------------------------------------------------------------ HTTP server ---

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function authorized(req) {
  const given = Buffer.from((req.headers.authorization || '').replace(/^Bearer /, ''));
  const want = Buffer.from(config.key);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 4096) { reject(new Error('Request too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('Bad JSON')); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const url = new URL(req.url, 'http://bridge');
  if (url.pathname === '/health') return send(res, 200, { ok: true, app: 'couch-remote' });
  if (!authorized(req)) return send(res, 401, { error: 'Wrong or missing key. Re-pair this phone.' });

  try {
    if (req.method === 'GET' && url.pathname === '/api/status') {
      const [r, f] = await Promise.all([roku.info(), firetv.info()]);
      return send(res, 200, { roku: r, firetv: f, volumeTarget: config.volumeTarget, fireTvInput: config.fireTvInput, lightScenes: lights.sceneNames() });
    }
    if (req.method === 'POST' && url.pathname === '/api/press') {
      const { device, key } = await readJson(req);
      log(device, key);
      await deviceFor(device).press(String(key));
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/text') {
      const { device, text } = await readJson(req);
      log(device, `text "${text}"`);
      await deviceFor(device).text(String(text).slice(0, 200));
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/app') {
      const { app } = await readJson(req);
      log('firetv', `open ${app}`);
      await Promise.all([firetv.launch(String(app)), showFireTv().catch(() => {})]);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/picture') {
      const { mode } = await readJson(req);
      log('roku', `picture mode ${mode}`);
      await setPictureMode(String(mode));
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/lights') {
      const { scene } = await readJson(req);
      log('lights', String(scene));
      await lights.runScene(String(scene));
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/scene') {
      const { scene } = await readJson(req);
      if (!SCENES[scene]) return send(res, 404, { error: `Unknown scene: ${scene}` });
      log('scene', scene);
      await SCENES[scene]();
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error(`  ! ${e.message}`);
    send(res, 502, { error: e.message });
  }
});

// -------------------------------------------------------------- discovery ---

function findRokus(ms = 3000) {
  return new Promise((resolve) => {
    const found = new Set();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('message', (msg) => {
      const loc = msg.toString().match(/LOCATION:\s*http:\/\/([\d.]+):8060/i);
      if (loc) found.add(loc[1]);
    });
    sock.on('error', () => resolve([...found]));
    sock.bind(() => {
      const q = 'M-SEARCH * HTTP/1.1\r\nHost: 239.255.255.250:1900\r\nMan: "ssdp:discover"\r\nST: roku:ecp\r\nMX: 2\r\n\r\n';
      for (let i = 0; i < 3; i++) setTimeout(() => sock.send(q, 1900, '239.255.255.250'), i * 400);
    });
    setTimeout(() => { sock.close(); resolve([...found]); }, ms);
  });
}

function portOpen(host, port, ms = 500) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(ms, () => done(false));
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
  });
}

async function findAdbDevices() {
  const hosts = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || !/^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(a.address)) continue;
      const prefix = a.address.split('.').slice(0, 3).join('.');
      for (let i = 1; i < 255; i++) hosts.push(`${prefix}.${i}`);
    }
  }
  const found = [];
  for (let i = 0; i < hosts.length; i += 64) {
    const chunk = hosts.slice(i, i + 64);
    const res = await Promise.all(chunk.map((h) => portOpen(h, 5555)));
    chunk.forEach((h, j) => res[j] && found.push(h));
  }
  return found;
}

async function discover() {
  console.log('Looking for a Roku TV (3 seconds)...');
  const rokus = await findRokus();
  for (const ip of rokus) {
    config.rokuIp = ip;
    const i = await roku.info();
    console.log(`  Roku: ${ip}  ${i.name || ''}`);
  }
  if (!rokus.length) console.log('  None found. Check the TV is on and on the same Wi-Fi as this computer.');

  console.log('Looking for a Fire TV with ADB debugging on (about 10 seconds)...');
  const fires = await findAdbDevices();
  fires.forEach((ip) => console.log(`  Fire TV (or other ADB device): ${ip}`));
  if (!fires.length) console.log('  None found. On the Fire TV: Settings > My Fire TV > Developer Options > ADB Debugging = ON.');

  if (rokus.length === 1) config.rokuIp = rokus[0];
  if (fires.length === 1) config.fireTvIp = fires[0];
  saveConfig(config);
  console.log(`\nSaved to ${CONFIG_PATH}:  rokuIp=${config.rokuIp || '(not set)'}  fireTvIp=${config.fireTvIp || '(not set)'}`);
  if (rokus.length > 1 || fires.length > 1) console.log('More than one was found: put the right address in config.json yourself.');
}

function pairLink(url) {
  if (url) {
    if (!/^https:\/\//.test(url)) { console.log('The bridge address must start with https://'); return; }
    config.publicUrl = url.replace(/\/$/, '');
    saveConfig(config);
  }
  if (!config.publicUrl || !config.webAppUrl) {
    console.log('Set "publicUrl" (the bridge\'s https address) and "webAppUrl" (the Vercel address) in config.json first.');
    return;
  }
  const blob = Buffer.from(JSON.stringify({ u: config.publicUrl.replace(/\/$/, ''), k: config.key })).toString('base64url');
  console.log('\nOpen this link on each phone to pair it with the bridge (keep it private; it contains the key):\n');
  console.log(`  ${config.webAppUrl.replace(/\/$/, '')}/#pair=${blob}\n`);
}

// ------------------------------------------------------------------ main ---

const cmd = process.argv[2];
if (cmd === 'discover') {
  discover().then(() => process.exit(0));
} else if (cmd === 'pair') {
  pairLink(process.argv[3]);
} else if (cmd === 'lights') {
  lights.setup().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
} else if (cmd === 'apps') {
  (async () => {
    for (const [id, app] of Object.entries(FIRETV_APPS)) {
      try { console.log(`  ${app.name.padEnd(10)} -> ${await firetv.findApp(id)}`); } catch (e) { console.log(`  ${app.name.padEnd(10)} -> ${e.message}`); }
    }
    console.log('\nAll apps installed by you:');
    console.log((await firetv.run('pm list packages -3')).replace(/package:/g, '  '));
    process.exit(0);
  })().catch((e) => { console.error(e.message); process.exit(1); });
} else {
  server.listen(config.port, process.env.HOST || '127.0.0.1', () => {
    console.log(`Couch Remote bridge listening on http://127.0.0.1:${config.port}${MOCK ? '  (MOCK mode: no real devices)' : ''}`);
    console.log(`  Roku TV: ${config.rokuIp || '(not set)'}   Fire TV: ${config.fireTvIp || '(not set)'}   volume -> ${config.volumeTarget}`);
    if (!MOCK && config.fireTvIp) firetv.ensureShell().then(
      () => { console.log('  Fire TV connected.'); monkey.startSoon(); },
      (e) => console.log(`  Fire TV: ${e.message}`),
    );
  });
}
