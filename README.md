# Faremote

Help grandma's Google TV from home. A small box next to her TV restarts a stuck app,
presses remote buttons and shows the TV screen, so nobody has to drive over.

```
 grandma's home                       Tailscale                    my home
┌──────────────┐  ADB   ┌──────────────────┐    SSH     ┌──────────────────────────┐
│  Google TV   │◀──────▶│ Orange Pi Zero   │◀──────────▶│ home server              │
│              │ (LAN)  │ "tvbox"          │            │ web remote → http://tv.lan│
└──────────────┘        └──────────────────┘            └──────────────────────────┘
                                 ▲                                    ▲
                                 └──────── tvr (Mac, terminal) ───────┘ browser / phone
```

- **The box** (`pi/`) is an Orange Pi Zero running Armbian. It holds the TV's ADB connection
  and is reachable from anywhere over Tailscale.
- **The web remote** (`web/`) runs on the home server. Open **http://tv.lan**. It shows the TV's
  status and offers Restart this app, Wake, Sleep and Reboot, a list of her apps, and a live
  view of the screen with a virtual remote beside it.
- **`tvr`** (`mac/`) does the same from a Mac terminal, with scrcpy for the screen.

Many TVs accept only **one** ADB connection, so only the box connects to the TV. The home
server and the Mac borrow the box's ADB server through an SSH tunnel instead of connecting
themselves.

## Using it

**From a browser:** open http://tv.lan (or http://<home-server>:8099).

| On the page | What it does |
|---|---|
| Status line | Says whether the box and the TV can be reached, and which app is on screen |
| Show screen | Live picture with about 0.2 s of delay; stops after 10 minutes without a press |
| Remote | D-pad, OK, Back, Home, Menu, volume, mute, play/pause, typing into a search box |
| Keyboard | Arrows move, Enter is OK, Backspace is Back, Esc is Home |
| Restart this app | Closes the app on screen and opens it again |
| Her apps | Opens an app fresh (restarts it if it is already open) |

Live TV inputs and DRM apps such as Netflix show **black** in the screen view, because the TV
blocks recording them. The remote still works on them.

The picture plays in Chrome, Edge, Firefox and Safari (iPhone needs iOS 17.1 or newer).

**From a Mac terminal:**

```bash
tvr status           # is the TV on, and what is showing
tvr restart <pkg>    # close the app and open it again (no <pkg>: APP from /etc/tv.conf)
tvr now              # package name of the app on screen
tvr home             # also back, ok, up, down, left, right, vol+, vol-, mute, wake, sleep
tvr screen           # watch and control the screen (needs: brew install scrcpy)
tvr adb shell ...    # any adb command, through the box
tvr ssh              # shell on the box
```

`tvr` talks to the box by its Tailscale name `tvbox`. If that name doesn't resolve on your Mac,
put `TVBOX=<the box's Tailscale IP>` in `~/.tvboxrc`.

## The box (`pi/`)

| File | Purpose |
|---|---|
| `setup.sh` | One-time setup: hostname `tvbox`, adb, Tailscale, the `tv` command, watchdog |
| `tv` | Controls the TV over ADB (`tv status`, `tv restart`, `tv home`, `tv find`, `tv set-ip` …) |
| `tv.conf.example` | Template for `/etc/tv.conf`: `TV_IP`, `TV_PORT=5555`, `APP=` |
| `wifi-add` | Saves a Wi-Fi network (asks for the password, keeps it only on the box) |

**Network:** Ethernet is used when a cable is plugged in. Otherwise the box joins whichever
saved Wi-Fi network is in range. The Orange Pi Zero's Wi-Fi is **2.4 GHz only**.

**Setting up a new card:**

1. Write Armbian (Debian, minimal) to the SD card. With no Ethernet available, run
   `add-wifi-to-card.sh` on the Mac to put a Wi-Fi network on the card before first boot.
2. Boot, finish Armbian's first-login wizard, then copy `pi/` over and run `bash setup.sh` as root.
3. Run `tailscale up` and sign in. In the Tailscale admin console, **disable key expiry** for
   `tvbox`, or it drops off the network after 180 days.
4. Run `wifi-add` once for each network.

**Moving it to a new TV:**

1. On the TV, go to Settings → System → About and tap **Android TV OS build** 7 times. Then turn
   on **USB debugging** in developer options. Newer Google TVs may only offer **Wireless
   debugging**; use `tv pair <ip:port> <code>` for those.
2. Give the TV a fixed IP in the router (a DHCP reservation).
3. Run `tv set-ip <ip>` on the box (or `tvr set-ip <ip>` from the Mac). If the address is
   unknown, `tv find` scans for it.
4. At the TV, tick **Always allow** and press **OK** on the prompt that appears.

## The web remote (`web/`)

Node.js (24 or newer) with one dependency, `ws`. It needs `scrcpy` and `adb` from Homebrew,
and SSH access to the box as root.

| File | Purpose |
|---|---|
| `src/server.js` | HTTP API, static page, WebSocket; starts the tunnel |
| `src/pi.js` | Runs `tv` on the box over SSH; keeps the SSH tunnel to the box's adb up |
| `src/session.js` | Starts scrcpy-server on the TV and speaks its protocol (video + control) |
| `src/hub.js` | One session shared by all open pages; key fallback; idle stop |
| `src/protocol.js` | Key codes, control messages, video stream parser |
| `src/config.js` | Settings (override with `TVR_*` environment variables) |
| `public/` | The page: `app.js`, `player.js` (Media Source), `mp4.js` (fMP4 packaging), `names.js` |
| `deploy/` | `install.sh` and the LaunchAgent `com.palmhome.tvremote` |

**How the screen gets to the browser:** scrcpy-server on the TV sends H.264. The server
forwards it over a WebSocket, and the page wraps each frame in a small MP4 fragment and plays
it with Media Source. Media Source works on plain-http pages; the browser's WebCodecs decoder
would need HTTPS.

**Settings** (`src/config.js`): set them as environment variables, or put `KEY=value` lines in
`web/.env` on the server (git ignores it). `install.sh` writes it when run with `TVR_PI_HOST=<ip>`.

| Variable | Default |
|---|---|
| `TVR_PI_HOST` | `tvbox` (the box's Tailscale name or IP) |
| `TVR_PORT` | `8099` |
| `TVR_ADB_PORT` / `TVR_SCRCPY_PORT` | `5038` / `27185` (local ends of the tunnel) |
| `TVR_IDLE_MS` | `600000` (10 minutes) |

**API:**

| Endpoint | Purpose |
|---|---|
| `GET /api/status` | Box and TV status |
| `GET /api/apps` | Installed apps |
| `POST /api/action` | `{"action":"restart"\|"reboot"\|"wake"\|"sleep","app"?}` |
| `POST /api/open` | `{"app":"<package>"}` |
| `WS /ws` | `key`, `text`, `watch`, `unwatch`; video frames go out to watchers |

**Install or update on the home server:**

```bash
rsync -a --delete --exclude node_modules --exclude .git --exclude .env web/ you@home-server:tvremote/
ssh you@home-server 'TVR_PI_HOST=<box-ip> bash ~/tvremote/deploy/install.sh'
```

`install.sh` creates an SSH key if there is none (the box must have its public key in
`/root/.ssh/authorized_keys`), installs scrcpy and adb, installs the npm packages, (re)loads the
LaunchAgent, and registers `tv.lan` with the PalmHome admin API the first time.

The service starts at login. The server logs in by itself, so it also comes back after a
restart. It is restarted automatically if it stops.

```bash
launchctl kickstart -k gui/$(id -u)/com.palmhome.tvremote   # restart it
tail -f ~/Library/Logs/tvremote.log ~/Library/Logs/tvremote.err.log
```

**Tests:**

```bash
cd web && npm test
```

The tests use a fake `ssh` (`test/fixtures/fake-ssh.sh`) and fake sockets, so they need no
box or TV.

## Security

There is **no login** on the web remote. Anyone on the home network or the Tailscale network
can control the TV. The box accepts SSH keys from the Mac and the home server.

## Docs

- `docs/2026-12-14-tv-web-remote-design.md`: the design of the web remote
- `docs/plans/2026-12-14-tv-web-remote.md`: the implementation plan
