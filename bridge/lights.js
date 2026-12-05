// Smart lights for Couch Remote: Philips Hue (through the Hue Bridge's local
// API) and TP-Link Kasa (local protocol on port 9999). Nothing goes through
// the cloud except the one-time lookup of the Hue Bridge's address.
//
// config.json:
//   "lights": {
//     "hueIp": "192.168.1.20", "hueUser": "<made by `node bridge.js lights`>",
//     "scenes": {
//       "Dim": [ { "hue": "Living room", "brightness": 20 },
//                { "kasa": "192.168.1.60", "brightness": 20 } ],
//       "Off": [ { "hue": "Living room", "brightness": 0 },
//                { "kasa": "192.168.1.60", "brightness": 0 } ]
//     }
//   }
// "hue" is a room or zone name from the Hue app; "kasa" is a device address.
// brightness is 1-100, or 0 for off.

'use strict';

const net = require('net');
const dgram = require('dgram');
const readline = require('readline');
const os = require('os');

// Broadcast addresses to search on: the general one plus each local network's
// own (some Macs only send the general one out of one interface).
function broadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      out.add(ip.map((b, i) => (b & mask[i]) | (~mask[i] & 255)).join('.'));
    }
  }
  return [...out];
}

module.exports = function makeLights(config, saveConfig, MOCK) {
  const cfg = () => (config.lights ||= { hueIp: '', hueUser: '', scenes: {} });

  // ------------------------------------------------------------ Hue ---

  const hue = {
    url(path) {
      const { hueIp, hueUser } = cfg();
      if (!hueIp || !hueUser) throw new Error('Hue Bridge not paired. Run: node bridge.js lights');
      return `http://${hueIp}/api/${hueUser}${path}`;
    },
    async get(path) {
      const res = await fetch(this.url(path), { signal: AbortSignal.timeout(4000) });
      const data = await res.json();
      if (Array.isArray(data) && data[0]?.error) throw new Error(`Hue: ${data[0].error.description}`);
      return data;
    },
    async groupId(name) {
      if (/^\d+$/.test(String(name))) return String(name);
      this._groups ||= await this.get('/groups');
      // Compare loosely: ignore case and curly vs straight apostrophes ("Taryn’s Office").
      const norm = (x) => String(x).toLowerCase().replace(/[\u2018\u2019\u02bc`]/g, "'").trim();
      const hit = Object.entries(this._groups).find(([, g]) => norm(g.name) === norm(name));
      if (!hit) { this._groups = null; throw new Error(`No Hue room or zone called "${name}"`); }
      return hit[0];
    },
    async set(name, brightness) {
      const id = await this.groupId(name);
      const body = brightness > 0
        ? { on: true, bri: Math.max(1, Math.round(brightness * 2.54)), transitiontime: 10 }
        : { on: false, transitiontime: 10 };
      const res = await fetch(this.url(`/groups/${id}/action`), {
        method: 'PUT', body: JSON.stringify(body), signal: AbortSignal.timeout(4000),
      });
      const data = await res.json();
      const err = Array.isArray(data) && data.find((d) => d.error);
      if (err) throw new Error(`Hue: ${err.error.description}`);
    },
    async find() {
      try {
        const res = await fetch('https://discovery.meethue.com/', { signal: AbortSignal.timeout(5000) });
        return (await res.json()).map((b) => b.internalipaddress);
      } catch {
        return [];
      }
    },
    // Ask the Hue Bridge for a username; it only says yes within 30 seconds
    // of someone pressing the round button on top of it.
    async pair(ip) {
      for (let i = 0; i < 30; i++) {
        const res = await fetch(`http://${ip}/api`, {
          method: 'POST', body: JSON.stringify({ devicetype: 'couch_remote#bridge' }), signal: AbortSignal.timeout(4000),
        });
        const [r] = await res.json();
        if (r.success) return r.success.username;
        if (r.error?.type !== 101) throw new Error(`Hue: ${r.error?.description}`);
        await new Promise((ok) => setTimeout(ok, 1000));
      }
      throw new Error('The Hue Bridge button was not pressed in time');
    },
  };

  // ----------------------------------------------------------- Kasa ---
  // Older Kasa devices accept JSON "encrypted" with a simple rolling XOR.

  function kasaEncrypt(str) {
    let key = 171;
    const out = Buffer.alloc(str.length);
    for (let i = 0; i < str.length; i++) { key ^= str.charCodeAt(i); out[i] = key; }
    return out;
  }
  function kasaDecrypt(buf) {
    let key = 171;
    let out = '';
    for (const b of buf) { out += String.fromCharCode(key ^ b); key = b; }
    return out;
  }

  const kasa = {
    send(host, obj) {
      return new Promise((resolve, reject) => {
        const payload = kasaEncrypt(JSON.stringify(obj));
        const len = Buffer.alloc(4); len.writeUInt32BE(payload.length);
        const sock = net.connect({ host, port: 9999 });
        let data = Buffer.alloc(0);
        sock.setTimeout(4000, () => { sock.destroy(); reject(new Error(`Kasa device ${host} did not answer`)); });
        sock.on('connect', () => sock.write(Buffer.concat([len, payload])));
        sock.on('data', (d) => {
          data = Buffer.concat([data, d]);
          if (data.length >= 4 && data.length >= 4 + data.readUInt32BE(0)) {
            sock.end();
            try { resolve(JSON.parse(kasaDecrypt(data.subarray(4, 4 + data.readUInt32BE(0))))); } catch (e) { reject(e); }
          }
        });
        sock.on('error', (e) => reject(new Error(`Kasa device ${host}: ${e.code === 'ECONNREFUSED' ? 'uses the newer Kasa login method (not supported yet)' : e.message}`)));
      });
    },
    async sysinfo(host) {
      return (await this.send(host, { system: { get_sysinfo: {} } })).system.get_sysinfo;
    },
    async set(host, brightness) {
      const info = this._info?.[host] || await this.sysinfo(host);
      (this._info ||= {})[host] = info;
      const on = brightness > 0 ? 1 : 0;
      const type = (info.mic_type || info.type || '').toUpperCase();
      if (type.includes('BULB')) {
        const state = { on_off: on, transition_period: 1000, ...(on && info.is_dimmable ? { brightness } : {}) };
        await this.send(host, { 'smartlife.iot.smartbulb.lightingservice': { transition_light_state: state } });
      } else if ('brightness' in info) {
        // Dimmer switch (e.g. HS220, KS220)
        const cmd = { system: { set_relay_state: { state: on } } };
        if (on) cmd['smartlife.iot.dimmer'] = { set_brightness: { brightness } };
        await this.send(host, cmd);
      } else {
        // Plug or on/off switch
        await this.send(host, { system: { set_relay_state: { state: on } } });
      }
    },
    find(ms = 3000) {
      return new Promise((resolve) => {
        const found = new Map();
        const sock = dgram.createSocket('udp4');
        sock.on('message', (msg, rinfo) => {
          try {
            const info = JSON.parse(kasaDecrypt(msg)).system.get_sysinfo;
            found.set(rinfo.address, info);
          } catch {}
        });
        sock.on('error', () => resolve(found));
        sock.bind(() => {
          sock.setBroadcast(true);
          const q = kasaEncrypt(JSON.stringify({ system: { get_sysinfo: {} } }));
          for (let i = 0; i < 3; i++) {
            setTimeout(() => broadcastAddresses().forEach((b) => sock.send(q, 9999, b, () => {})), i * 500);
          }
        });
        setTimeout(() => { sock.close(); resolve(found); }, ms);
      });
    },
  };

  // Newer Kasa devices (and Tapo) don't answer the old search. They answer a
  // small binary query on port 20002 with their model and how they're
  // controlled ("KLAP" = needs the Kasa account login).
  function findNewKasa(ms = 3000) {
    return new Promise((resolve) => {
      const found = new Map();
      const sock = dgram.createSocket('udp4');
      sock.on('message', (msg, rinfo) => {
        try {
          const r = JSON.parse(msg.subarray(16).toString()).result;
          found.set(r.ip || rinfo.address, {
            model: r.device_model,
            type: r.device_type,
            mac: r.mac,
            encrypt: (r.mgt_encrypt_schm && r.mgt_encrypt_schm.encrypt_type) || '?',
            lv: r.mgt_encrypt_schm && r.mgt_encrypt_schm.lv,
          });
        } catch {}
      });
      sock.on('error', () => resolve(found));
      sock.bind(() => {
        sock.setBroadcast(true);
        const q = Buffer.from('020000010000000000000000463cb5d3', 'hex');
        for (let i = 0; i < 3; i++) {
          setTimeout(() => broadcastAddresses().forEach((b) => sock.send(q, 20002, b, () => {})), i * 500);
        }
      });
      setTimeout(() => { sock.close(); resolve(found); }, ms);
    });
  }

  // --------------------------------------------------------- scenes ---

  async function runScene(name) {
    const steps = cfg().scenes?.[name];
    if (!steps) throw new Error(`No light scene called "${name}"`);
    const results = await Promise.allSettled(steps.map((s) => {
      const b = Math.max(0, Math.min(100, Number(s.brightness ?? 100)));
      if (MOCK) return Promise.resolve(console.log(`  lights ${s.hue ? 'hue ' + s.hue : 'kasa ' + s.kasa} -> ${b}%`));
      if (s.hue) return hue.set(s.hue, b);
      if (s.kasa) return kasa.set(s.kasa, b);
      return Promise.reject(new Error('Light step needs "hue" or "kasa"'));
    }));
    const failed = results.filter((r) => r.status === 'rejected').map((r) => r.reason.message);
    if (failed.length) throw new Error(failed.join('; '));
  }

  function sceneNames() {
    return Object.keys(cfg().scenes || {});
  }

  // `node bridge.js lights`: pair with Hue and list everything that can be used.
  async function setup() {
    const c = cfg();
    console.log('Looking for a Philips Hue Bridge...');
    if (!c.hueIp) c.hueIp = (await hue.find())[0] || '';
    if (!c.hueIp) {
      console.log('  None found. If you have one, put its address in config.json as lights.hueIp and run this again.');
    } else {
      console.log(`  Hue Bridge: ${c.hueIp}`);
      if (!c.hueUser) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        await new Promise((ok) => rl.question('  Press the round button on top of the Hue Bridge, then press Enter here... ', ok));
        rl.close();
        c.hueUser = await hue.pair(c.hueIp);
        console.log('  Paired with the Hue Bridge.');
      }
      saveConfig(config);
      const groups = await hue.get('/groups');
      console.log('  Rooms and zones:');
      for (const g of Object.values(groups)) {
        if (g.type === 'Room' || g.type === 'Zone') console.log(`    - ${g.name} (${g.type.toLowerCase()}, ${g.lights.length} lights)`);
      }
    }

    console.log('\nLooking for Kasa devices (3 seconds)...');
    const found = await kasa.find();
    const newer = await findNewKasa();
    for (const ip of found.keys()) newer.delete(ip);
    if (!found.size && !newer.size) console.log('  None answered. Check the Kasa devices are on the same Wi-Fi as this computer.');
    for (const [ip, d] of newer) {
      const kind = /BULB/i.test(d.type) ? 'bulb' : /SWITCH/i.test(d.type) ? 'switch' : /PLUG/i.test(d.type) ? 'plug' : d.type;
      console.log(`  - ${d.model}  ${ip}  ${kind}  (newer type: ${d.type}, ${d.encrypt}${d.lv ? ' v' + d.lv : ''}; needs Kasa login)`);
    }
    for (const [ip, info] of found) {
      const kind = info.mic_type || info.type || '';
      const dims = kind.includes('BULB') ? (info.is_dimmable ? 'dimmable bulb' : 'bulb') : ('brightness' in info ? 'dimmer switch' : 'plug/switch');
      console.log(`  - ${info.alias}  ${ip}  ${info.model}  (${dims})`);
    }
    saveConfig(config);
    console.log(`\nLight scenes are set in config.json under "lights.scenes".`);
  }

  return { runScene, sceneNames, setup, hue, kasa, _test: { kasaEncrypt, kasaDecrypt } };
};
