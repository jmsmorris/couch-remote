# Couch Remote

A phone remote for the living room: Fire TV Stick 4K + Hisense Roku TV (+ Samsung soundbar later).

```
Phone (Safari, added to Home Screen)
  └─> web app on Vercel  (web/)
        └─> https address from Tailscale Funnel
              └─> bridge on an always-on computer at home  (bridge/)
                    ├─> Roku TV   via Roku's External Control Protocol (port 8060)
                    └─> Fire TV   via ADB over Wi-Fi (port 5555)
```

The web app is a static page with no build step. Each phone stores the bridge address and key
itself (in the browser), so no secrets live in this repo or on Vercel.

## 1. Deploy the web app (once)

Import this repo at vercel.com/new. `vercel.json` already tells Vercel to serve the `web/` folder,
so keep the defaults and click Deploy.

## 2. Set up the bridge computer

**Raspberry Pi (easiest):** flash Raspberry Pi OS Lite with Raspberry Pi Imager (set hostname
`couch-remote`, turn on SSH, enter your Wi-Fi), boot it, then from a computer run
`ssh <your-username>@couch-remote.local` and:

```bash
curl -fsSL https://raw.githubusercontent.com/jmsmorris/couch-remote/main/bridge/install-pi.sh | bash
```

That does all of sections 2–4 below, including auto-start. The steps below are for any other computer.

Any Mac, Windows or Linux computer (or Raspberry Pi) that stays on and is on the home Wi-Fi.

1. **Install Node.js 18 or newer:** https://nodejs.org (LTS installer).
2. **Install `adb`** (Android platform-tools):
   - Mac: `brew install android-platform-tools`
   - Windows: `winget install Google.PlatformTools`
   - Linux / Raspberry Pi: `sudo apt install adb`
3. **Get the code:** download this repo (Code → Download ZIP) or `git clone` it.
4. **Find the TV and Fire TV:**
   ```bash
   cd bridge
   node bridge.js discover
   ```
   This writes their addresses to `bridge/config.json`. If it finds more than one, edit the file.
   Tip: give both devices a reserved IP address in your router so they never change.
5. **Start it:**
   ```bash
   node bridge.js
   ```
   The first time, the Fire TV shows **"Allow USB debugging?"**. Tick *Always allow from this
   computer* and press OK on the Fire TV remote.

### TV settings to check

- **Settings → System → Advanced system settings → Control by mobile apps → Network access:**
  *Permissive*. (*Limited* and *Disabled* block button presses, and some TVs block them on *Default* too: the bridge then reports "403".)
- **Settings → System → Power → Fast TV start: On**. Without it the TV can't be turned on over Wi-Fi.

## 3. Give the bridge an https address (Tailscale Funnel, free)

Phones load the app over https, and Safari only lets an https page talk to https addresses.

1. Install Tailscale on the bridge computer (https://tailscale.com/download) and sign in.
2. Run:
   ```bash
   tailscale funnel --bg 8787
   ```
   It prints an address like `https://laptop.tail1234.ts.net`. The first time, it gives you a link to
   approve Funnel for your account.
3. Put that address in `bridge/config.json` as `publicUrl`. (`webAppUrl` already defaults to https://couch-remote-chi.vercel.app.)

This also makes the remote work away from home. Nobody else can use it without the key.

## 4. Pair each phone

```bash
node bridge.js pair
```

Send the printed link to each phone (e.g. AirDrop or iMessage to yourself), open it in Safari, then
tap **Share → Add to Home Screen**. The link contains the key, so don't post it anywhere public.

## Lights (Philips Hue and Kasa)

```bash
node bridge.js lights
```

Pairs with the Hue Bridge (press its button when asked) and lists Hue rooms/zones and Kasa devices.
Then add scenes to `config.json` under `lights.scenes`; each one becomes a button in the app:

```json
"lights": {
  "hueIp": "...", "hueUser": "...",
  "scenes": {
    "Dim": [ { "hue": "Living room", "brightness": 20 }, { "kasa": "192.168.1.60", "brightness": 20 } ],
    "Off": [ { "hue": "Living room", "brightness": 0 },  { "kasa": "192.168.1.60", "brightness": 0 } ]
  }
}
```

Kasa support covers devices using Kasa's original local protocol. Newer Kasa devices that need a
Kasa account login are not supported yet.

## config.json

| Setting | Meaning |
|---|---|
| `rokuIp` / `fireTvIp` | Device addresses on the home network |
| `fireTvInput` | TV input the Fire TV is plugged into (`InputHDMI1` … `InputHDMI4`), used by "Watch Fire TV" |
| `fireTvFastKeys` | `true` (default) keeps Android's "monkey" tool running on the Fire TV for near-instant presses; `false` uses the slower `input keyevent` only |
| `fireTvHomeApp` | What the Home button opens on the Fire TV tab. Unset (default): Projectivy Launcher if it's installed, otherwise Fire TV's home screen. A package name opens that app; `false` always uses Fire TV's home screen. Pressing and holding Home always opens Fire TV's own home screen |
| `volumeTarget` | Where volume buttons go: `firetv`, `roku` or `none` |
| `key` | Shared secret; delete it and restart to generate a new one (then re-pair phones) |
| `publicUrl` / `webAppUrl` | Used to build the pairing link |

## Trying it without devices

`MOCK=1 node bridge.js` logs button presses instead of sending them.
