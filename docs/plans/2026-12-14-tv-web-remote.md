# TV Web Remote Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A web page at `http://tv.lan`, served by the home server, that shows grandma's TV status, runs the `tv` actions, streams the TV screen and offers a virtual remote beside it.

**Architecture:** A small Node service on the home server keeps an SSH connection to the Pi (`tvbox`) that forwards the Pi's adb server and a scrcpy port. Actions run the Pi's existing `tv` command over that connection; screen and fast key presses use a scrcpy 5.1 server session started on the TV through the Pi's adb. Video packets are relayed unchanged over a WebSocket and decoded in the browser with WebCodecs.

**Tech Stack:** Node.js 24+ (home server runs `/usr/local/bin/node` v24, same as PalmHome), `ws` 8.x, `node:test`; Homebrew `scrcpy` 5.1 (server jar only) and `android-platform-tools` (adb client); plain HTML/CSS/JS, no build step; launchd.

**Spec:** `tvbox/docs/2026-12-14-tv-web-remote-design.md`

## Global Constraints

- Everything goes through the Pi's adb server; never `adb connect` to the TV from the home server (the TV accepts one ADB connection).
- Pi: `root@<tvbox>` (Tailscale, fixed); TV serial read from the Pi's `/etc/tv.conf` (`TV_IP`, `TV_PORT`, default 5555).
- Service port `8099`; local forwards on the home server: `127.0.0.1:5038` → Pi `127.0.0.1:5037` (adb server), `127.0.0.1:27185` → Pi `127.0.0.1:27185` (scrcpy).
- scrcpy server version string `5.1`, jar pushed to `/data/local/tmp/scrcpy-server.jar` only when its size differs.
- Stream options: `max_size=1280 video_bit_rate=2000000 max_fps=30 audio=false tunnel_forward=true`.
- Idle limit: session (and stream) stops after **10 minutes** without a press, or when no page is connected.
- Code lives in `~/tvremote` on the home server; LaunchAgent label `com.palmhome.tvremote` (RunAtLoad, KeepAlive); logs `~/Library/Logs/tvremote.log` and `.err.log`.
- Registered in PalmHome as name `tv`, port `8099` (`POST http://127.0.0.1:3000/api/servers`).
- No login on the page; nothing listens beyond the home server (nginx `tv.lan` is the entry, port 8099 is also reachable directly on the LAN like the other services).

## Review Focus

1. Pi or TV unreachable (Pi offline at grandma's, TV off, TV asking "Allow"): the page must say which, and buttons must fail with a visible message, not hang. → tests in Task 2 (`tv` errors become `{ok:false,error}`), Task 6 (API returns 502 with message).
2. SSH tunnel drops (Wi-Fi blip, home server sleeps): the service must reconnect by itself without a restart. → Task 2 test `tunnel restarts after exit`.
3. Two browsers open at once (phone and laptop): both see the stream and either can press. A second viewer must get a picture (needs config + keyframe). → Task 5 test `late viewer gets config and a reset_video`.
4. Text box input: non-ASCII (Hebrew), empty string, over 300 bytes. Hebrew must type (UTF-8), empty is ignored, long text is split into ≤300-byte pieces on character boundaries. → Task 3 tests.
5. Stream left open in a background tab: idle timer must still stop it after 10 minutes without presses. → Task 5 test `idle timer stops session`.

---

## File Structure (in `web/`, deployed to `~/tvremote/`)

```
package.json                 name tvremote, "type": "module", dep ws, scripts.test = node --test
src/config.js                constants from Global Constraints (env overrides for tests)
src/pi.js                    Pi access: run `tv` over SSH, keep the forward tunnel alive
src/protocol.js              scrcpy wire format: control message encoders, video stream parser, key map
src/session.js               one scrcpy server session on the TV (start, keys, text, video, stop)
src/hub.js                   session ownership: viewers, idle timer, late-viewer handling, key fallback
src/server.js                HTTP (static + JSON API) and WebSocket; entry point
public/index.html            page layout (top bar, screen, remote, apps)
public/style.css             dark style, remote beside screen ≥ 900px wide, below it under
public/app.js                API calls, keyboard shortcuts, WebSocket, status refresh every 10 s
public/player.js             WebCodecs H.264 player drawing to a canvas
deploy/com.palmhome.tvremote.plist
deploy/install.sh            one-time setup on the home server (idempotent)
test/*.test.js
```

---

### Task 1: Home server access to the Pi and tools

**Files:**
- Create: `deploy/install.sh` (part 1: prerequisites)

**Interfaces:**
- Produces: on the home server, `~/.ssh/id_ed25519` authorized on the Pi; `/opt/homebrew/bin/adb`; `/opt/homebrew/share/scrcpy/scrcpy-server` (path from `brew --prefix scrcpy`).

- [ ] **Step 1: Write `install.sh` part 1** — idempotent: create `~/.ssh/id_ed25519` (no passphrase, comment `tvremote@homeserver`) only if missing; `brew install scrcpy` and `brew install --cask android-platform-tools` only if missing; print the public key.
- [ ] **Step 2: Run it on the home server, then add the printed key to the Pi** from this Mac: append to `root@<tvbox>:/root/.ssh/authorized_keys` if not present.
- [ ] **Step 3: Verify**
Run on home server: `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new root@<tvbox> tv status`
Expected: the `TV:` / `screen:` / `on top:` lines. And `ADB_SERVER_SOCKET=tcp:127.0.0.1:5038 adb devices` through a manual `ssh -N -L 5038:127.0.0.1:5037` lists the TV serial.
- [ ] **Step 4: Commit** (`git init` in `tvbox/web` first) `deploy/install.sh`.

### Task 2: Pi access module

**Files:** Create `src/config.js`, `src/pi.js`; Test `test/pi.test.js`

**Interfaces:**
- Produces:
  - `config`: `{ piHost, port, adbPort, scrcpyPort, idleMs, scrcpyJar, adbBin, sshBin }` (each overridable by env `TVR_*`).
  - `runTv(args: string[], {timeoutMs=20000}) -> Promise<{ok: boolean, out: string, error?: string}>` — runs `ssh ... root@PI tv <args>` (args shell-quoted), never rejects.
  - `parseStatus(out: string) -> {model, android, screen, onTop}` from the three `tv status` lines.
  - `tvSerial() -> Promise<string>` — `. /etc/tv.conf; echo $TV_IP:${TV_PORT:-5555}` over SSH, cached until a session fails.
  - `class Tunnel extends EventEmitter { start(); stop(); get up(): boolean }` — spawns `ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L adbPort:127.0.0.1:5037 -L scrcpyPort:127.0.0.1:scrcpyPort root@PI`; on exit emits `down` and respawns after 5 s until `stop()`.

- [ ] **Step 1: Failing tests** (inject `sshBin` = a fake script in `test/fixtures/fake-ssh.sh` that echoes canned output by argument):
  - `parseStatus` on `"TV:      <tv-ip>:5555 (BRAVIA 4K 2015, Android 7.0)\nscreen:  Awake\non top:  com.sony.dtv.tvx\n"` → `{model:'BRAVIA 4K 2015', android:'7.0', screen:'Awake', onTop:'com.sony.dtv.tvx'}`.
  - `runTv(['status'])` with fake ssh exiting 1 and stderr `TV not reachable at <tv-ip>:5555 (...)` → `{ok:false, error:'TV not reachable at <tv-ip>:5555 (...)'}`.
  - `runTv` with an argument containing a space and a quote passes it as one argument (fake ssh echoes argv).
  - `runTv` timeout (fake ssh sleeps) → `{ok:false, error:'timed out'}` within `timeoutMs`.
  - `tunnel restarts after exit`: fake ssh exits immediately; with restart delay set to 50 ms, `Tunnel` spawns at least twice within 300 ms and emits `down`.
- [ ] **Step 2: Run** `npm test` — FAIL (modules missing).
- [ ] **Step 3: Implement** `src/config.js`, `src/pi.js` with the signatures above (`child_process.spawn`, collect stdout/stderr, kill on timeout).
- [ ] **Step 4: Run** `npm test` — PASS.
- [ ] **Step 5: Commit.**

### Task 3: scrcpy protocol

**Files:** Create `src/protocol.js`; Test `test/protocol.test.js`

**Interfaces:**
- Produces:
  - `KEYS`: `{UP:19, DOWN:20, LEFT:21, RIGHT:22, OK:23, BACK:4, HOME:3, MENU:82, VOL_UP:24, VOL_DOWN:25, MUTE:164, PLAY_PAUSE:85, WAKE:224, SLEEP:223}`.
  - `encodeKey(action: 0|1, keycode: number) -> Buffer` (14 bytes: type 0, action, u32 keycode, u32 repeat=0, u32 metastate=0, big-endian).
  - `encodeTextChunks(text: string) -> Buffer[]` (type 1, u32 length, UTF-8; each payload ≤ 300 bytes, split on code-point boundaries; empty string → `[]`).
  - `encodeResetVideo() -> Buffer` (`[17]`).
  - `class VideoParser extends EventEmitter { push(chunk: Buffer) }` — input starts after the dummy byte and the 64-byte device name: u32 codec id, then repeated 12-byte headers. Emits `codec(id)`, `session({width,height})` when header bit 63 is set, `packet({config, key, pts: bigint, data: Buffer})` otherwise (bit 62 config, bit 61 key, pts = low 61 bits, u32 size then payload). Handles headers and payloads split across chunks.
- [ ] **Step 1: Failing tests:**
  - `encodeKey(1, 66)` equals the scrcpy test vector `01 01 00000042 00000000 00000000` with type byte `00` first (14 bytes).
  - `encodeTextChunks('hello, world!')` → one buffer `01 0000000d 68656c6c6f2c20776f726c6421`.
  - `encodeTextChunks('שלום')` → one buffer with length 8 and the UTF-8 bytes.
  - `encodeTextChunks('')` → `[]`; `encodeTextChunks('א'.repeat(200))` → two buffers, each payload ≤ 300 bytes, joined payload decodes back to the input.
  - `encodeResetVideo()` → `<Buffer 11>`.
  - `VideoParser`: codec `0x68323634`, a session packet (1280×720), a config packet, a key packet fed one byte at a time → events in order with correct width/height, flags, pts and data.
- [ ] **Step 2: Run** `npm test` — FAIL.
- [ ] **Step 3: Implement** `src/protocol.js`.
- [ ] **Step 4: Run** `npm test` — PASS.
- [ ] **Step 5: Commit.**

### Task 4: scrcpy session on the TV

**Files:** Create `src/session.js`; Test `test/session.test.js`

**Interfaces:**
- Consumes: `config`, `tvSerial()` (Task 2); `encodeKey`, `encodeTextChunks`, `encodeResetVideo`, `VideoParser` (Task 3).
- Produces: `class Session extends EventEmitter`
  - `constructor({serial, video: boolean, adb = runAdb, connect = net.connect})`
  - `async start()` — `adb` steps with `ADB_SERVER_SOCKET=tcp:127.0.0.1:<adbPort>`: compare `stat -c %s /data/local/tmp/scrcpy-server.jar` with the local jar size, `push` if different; `forward tcp:<scrcpyPort> localabstract:scrcpy_<scid>` (scid = random 31-bit, 8 hex digits); spawn `shell CLASSPATH=/data/local/tmp/scrcpy-server.jar app_process / com.genymobile.scrcpy.Server 5.1 scid=<scid> log_level=info tunnel_forward=true audio=false video=<bool> control=true max_size=1280 video_bit_rate=2000000 max_fps=30`; connect sockets in order (video if enabled, then control), retrying each connect up to 50 × 100 ms until the dummy byte arrives on the first socket; skip the 64-byte device name on the first socket.
  - `key(name: keyof KEYS)` — down then up; `text(s)`; `resetVideo()`.
  - events: `codec`, `size({width,height})`, `packet(...)`, `closed(reason: string)`.
  - `stop()` — close sockets, kill the shell process, `forward --remove tcp:<scrcpyPort>`.
- [ ] **Step 1: Failing tests** with a fake `adb` (records calls, returns `734514` for stat) and a fake `connect` returning in-memory duplex streams that send the dummy byte + 64-byte name + codec/session/packet bytes:
  - `start()` with matching jar size does not call `push`; with different size calls `push` once.
  - the `shell` call contains `com.genymobile.scrcpy.Server 5.1`, `video=true` / `video=false` as constructed, and the scid matches the forward's `localabstract:scrcpy_<scid>`.
  - with `video:true`, `size` then `packet` events are emitted; `key('HOME')` writes `encodeKey(0,3)` then `encodeKey(1,3)` to the control socket.
  - control socket ending → `closed` emitted once; `stop()` calls `forward --remove`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Live check** (tunnel from Task 1 open): a 10-line script starts `new Session({video:true})` against the test TV, logs the first `size` and counts packets for 5 s. Expected: `1280x720` (or the TV's scaled size) and > 0 packets.
- [ ] **Step 6: Commit.**

### Task 5: Hub (viewers, idle timer, fallback)

**Files:** Create `src/hub.js`; Test `test/hub.test.js`

**Interfaces:**
- Consumes: `Session` (Task 4), `runTv` (Task 2), `KEYS`.
- Produces: `class Hub extends EventEmitter`
  - `constructor({makeSession = opts => new Session(opts), runTv, idleMs = config.idleMs, now = Date.now})`
  - `async press(name)` — if a session is up: `session.key(name)`; else start a control-only session (no await on the user's first press: fall back to `runTv(['key', 'KEYCODE_...'])` for that press). Resets the idle timer. Returns `{ok, via: 'scrcpy'|'tv'}`.
  - `async type(text)` — session `text()` or `runTv(['text', text])`.
  - `async watch(viewer)` / `unwatch(viewer)` — viewer = `{send(buf|string)}`. First viewer: restart the session with `video:true`. Late viewer: send cached `{type:'size'}` JSON and cached config packet, then `resetVideo()`. Last viewer leaving: restart control-only (or stop if idle).
  - Viewer framing: text JSON `{"type":"size","width":W,"height":H}`; binary `[kind u8 (0 config, 1 key, 2 delta)][pts u64 BE][data]`.
  - Idle: stop session and tell viewers `{"type":"stopped","reason":"idle"}` after `idleMs` with no `press`/`type`.
  - Emits `state({session: 'off'|'control'|'video', viewers: number})`.
- [ ] **Step 1: Failing tests** with a fake session factory:
  - `press('HOME')` with no session → `runTv` called with `['key','KEYCODE_HOME']`, returns `{via:'tv'}`, and a control session is started; next `press` goes `via:'scrcpy'`.
  - first `watch` starts a `video:true` session; packets reach the viewer with the framing above.
  - `late viewer gets config and a reset_video`: second `watch` receives size JSON + last config frame, and `resetVideo` is called once.
  - `idle timer stops session`: with `idleMs = 50`, no presses → session stopped, viewers get the `stopped` message.
  - session `closed` unexpectedly while viewers watch → viewers get `{"type":"stopped","reason":...}`, state goes `off`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. **Step 5: Commit.**

### Task 6: HTTP + WebSocket server

**Files:** Create `src/server.js`; Test `test/server.test.js`

**Interfaces:**
- Consumes: `Hub`, `runTv`, `parseStatus`, `Tunnel`, `config`.
- Produces: `createServer({hub, runTv, tunnel}) -> http.Server`; `node src/server.js` starts tunnel + hub + server on `config.port`.
  - `GET /` and static files from `public/`.
  - `GET /api/status` → `200 {ok:true, tunnel:boolean, tv:{model,android,screen,onTop}, session}` or `502 {ok:false, error}`.
  - `GET /api/apps` → `{ok:true, apps:[package...]}` from `tv apps`.
  - `POST /api/action` body `{action: 'restart'|'reboot'|'wake'|'sleep', app?: string}` → runs `tv <action> [app]`; unknown action → 400.
  - `POST /api/open` body `{app}` → `tv restart <app>` (open = restart for a closed app).
  - `WS /ws`: client messages `{"type":"key","key":"HOME"}`, `{"type":"text","text":"..."}`, `{"type":"watch"}`, `{"type":"unwatch"}`; unknown key → `{"type":"error","error":"unknown key"}`. Closing the socket = `unwatch`.
- [ ] **Step 1: Failing tests** (fake `runTv`, fake hub, real server on port 0):
  - `/api/status` happy path → parsed fields; `runTv` failure → 502 with the `tv` error text.
  - `/api/action` with `{action:'format'}` → 400; with `{action:'restart', app:'com.x'}` → `runTv` got `['restart','com.x']`.
  - app names are validated against `^[A-Za-z0-9_.]+$` → 400 otherwise.
  - WS `key` message → `hub.press('HOME')`; closing the WS → `hub.unwatch` called.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS. **Step 5: Commit.**

### Task 7: The page

**Files:** Create `public/index.html`, `public/style.css`, `public/app.js`, `public/player.js`

**Interfaces:**
- Consumes: Task 6 API and WS framing (Task 5).
- Produces: the approved layout — top bar (status dot + text; Restart app, Reboot TV, Wake, Sleep, Show screen), screen canvas, remote (D-pad, OK, Back, Home, Menu, Vol−, Mute, Vol+, Play/Pause, text box + Send), Apps list (tap → menu with Open / Restart).
  - `player.js`: `createPlayer(canvas) -> {onSize(w,h), onFrame(buf), close()}`; codec string `avc1.PPCCLL` from the SPS in the first config packet (bytes after the NAL header); `VideoDecoder({codec, optimizeForLatency:true})` with Annex-B data; config bytes prepended to the next key frame; draw each `VideoFrame` to the canvas then `close()` it; if `VideoDecoder` is missing, show "This browser can't play the stream (needs Chrome, Edge or Safari 16.4+)".
  - Keyboard: ArrowUp/Down/Left/Right → UP/DOWN/LEFT/RIGHT, Enter → OK, Backspace → BACK, Escape → HOME; ignored while the text box has focus.
  - Status refresh every 10 s; errors shown in a bar under the top bar; Reboot TV asks to confirm.
  - Layout: remote beside the screen at ≥ 900 px, below it under 900 px; buttons ≥ 48 px for touch.
- [ ] **Step 1: Implement** the four files.
- [ ] **Step 2: Verify in the browser** (service running locally against the test TV, `node src/server.js` with the tunnel): open `http://localhost:8099` in the built-in browser; status shows the BRAVIA; press Home → TV goes home; Show screen → home screen visible in the canvas within 3 s; arrow keys move the focus on the live picture; narrow the window to 375 px → remote below the screen.
- [ ] **Step 3: Commit.**

### Task 8: Install on the home server and register in PalmHome

**Files:** Create `deploy/com.palmhome.tvremote.plist`; Modify `deploy/install.sh` (part 2)

**Interfaces:**
- Consumes: everything above.
- Produces: a running service at `http://<home-server>:8099` and `http://tv.lan`, started at login.

- [ ] **Step 1: plist** — `ProgramArguments` `/usr/local/bin/node ~/tvremote/src/server.js`, `WorkingDirectory ~/tvremote`, `RunAtLoad`, `KeepAlive`, `EnvironmentVariables PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`, log paths from Global Constraints.
- [ ] **Step 2: install.sh part 2** — rsync target already in place; `npm ci --omit=dev` in `~/tvremote`; copy plist to `~/Library/LaunchAgents/`; `launchctl bootout gui/$UID/com.palmhome.tvremote` (ignore error) then `launchctl bootstrap gui/$UID ...`; if `servers/tv.conf` does not exist, `curl -X POST http://127.0.0.1:3000/api/servers -H 'Content-Type: application/json' -d '{"name":"tv","port":8099}'` (check the exact body fields in `admin-api/server.js` before running).
- [ ] **Step 3: Deploy** from this Mac: `rsync -a --delete --exclude node_modules --exclude .git web/ you@home-server:tvremote/` then run `install.sh` over SSH.
- [ ] **Step 4: Verify**
  - `curl -s http://<home-server>:8099/api/status` → `"ok":true` with the BRAVIA.
  - `curl -s -H 'Host: tv.lan' http://<home-server>/api/status` → same (nginx proxy).
  - `launchctl kickstart -k gui/$UID/com.palmhome.tvremote` then status again within 10 s → ok (restart works).
  - Built-in browser on `http://<home-server>:8099`: Show screen works; the PalmHome dashboard shows a TV card.
- [ ] **Step 5: Commit.**
