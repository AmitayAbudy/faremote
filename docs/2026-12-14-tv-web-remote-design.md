# TV web remote on the home server: design

Date: 2026-12-14. Status: approved in chat ("yes" to the proposed design, plus: runs on the
home server and starts by itself after login or restart).

## Why

Grandma's Google TV / Android TV gets stuck and her app needs restarting. The Pi at her home
(`tvbox`, Tailscale <tvbox's Tailscale IP>) already controls the TV over ADB, and `tvr` on the Mac
drives it from a terminal. This adds a web page so the TV can be helped from any browser at
home or over Tailscale, with a live view of the screen and a remote beside it.

## What the user gets (approved)

- A **TV** card on the PalmHome dashboard, opening `http://tv.lan` (home network and Tailscale).
  No login, like the other home-server services.
- **Top bar**: is the TV reachable and awake, which app is on screen; buttons **Restart app**,
  **Reboot TV**, **Wake**, **Sleep**, **Show screen**.
- **Remote**: D-pad + OK, Back, Home, Menu, Volume +/-, Mute, Play/Pause, and a text box that
  types into the focused field. Keyboard shortcuts on a computer: arrows, Enter = OK,
  Backspace = Back, Esc = Home. Works with the screen view off.
- **Show screen**: live screen with the remote beside it (below it on a phone). The stream stops
  when the page closes or after 10 minutes without a press, to spare grandma's upload.
- **Apps**: her installed apps; tap one to open it or restart it.
- Runs entirely on the home server (macOS macOS 14, Apple Silicon) and starts
  by itself at login / after a restart.

## Goals, non-goals, anti-goals

- Goal: one page that does everything `tvr` does plus the live screen and remote.
- Non-goals: user accounts or passwords; audio; controlling more than one TV.
- Anti-goals: anything that takes the TV's only ADB connection away from the Pi (it must keep
  working for `tvr` and for later automation); a stream that keeps running and uses grandma's
  upload when no one is watching; exposing the page beyond the home network and Tailscale.

## Constraints found

- The TV accepts **one ADB connection**. Everything goes through the Pi's adb server.
- The home server has no SSH key and has never connected to the Pi; it needs its own key in the
  Pi's `/root/.ssh/authorized_keys` (user agreed in chat).
- PalmHome registers a service through its admin API (`POST /api/servers` with a name and port);
  that creates `servers/tv.conf` (nginx, WebSocket headers included) and the `tv.lan` DNS pair in
  AdGuard for both the LAN and Tailscale addresses.
- Other services start through LaunchAgents in `~/Library/LaunchAgents` (e.g.
  `com.palmhome.adminapi.plist`); Node 26 and Homebrew are installed; adb and scrcpy are not.
- Some content shows black in any capture: Sony live TV input, DRM apps (Netflix etc.).
  Screenshots (`screencap`) return nothing on the test Sony, so the page does not rely on them.

## Approaches considered (my call: A)

- **A. Own small server relaying scrcpy's video to the browser.** The home server starts the
  scrcpy server on the TV through the Pi's adb (SSH tunnel), receives its raw H.264 stream and
  passes it unchanged to the browser over a WebSocket; the browser decodes with its built-in
  video decoder (WebCodecs). Remote presses go to scrcpy's control channel, so they are instant.
  No re-encoding, light on the home server, page fully ours to lay out.
- B. ws-scrcpy (existing open-source web client). Ready-made viewer, but old, bundles an old
  scrcpy, expects a local adb with direct device access, and its UI is not the agreed page.
- C. Transcode with ffmpeg to HLS or MJPEG. Works in every browser, but adds seconds of delay
  (HLS) or heavy CPU and bandwidth (MJPEG), and still needs its own control path.

## How it works (my calls, for the builder)

- **Service**: Node.js (already on the server), one dependency (`ws`), in
  `~/tvremote/` on the home server, listening on port 8099, LaunchAgent
  `com.palmhome.tvremote` with RunAtLoad + KeepAlive, logs in `~/Library/Logs/`.
- **Path to the TV**: a persistent SSH connection from the home server to the Pi
  (ControlMaster, auto-reconnect) forwarding a local port to the Pi's adb server (127.0.0.1:5037)
  and one for the scrcpy socket. The service runs Homebrew's `adb` client with
  `ADB_SERVER_SOCKET` pointing at that forward, and the TV serial from the Pi's `/etc/tv.conf`.
- **Status, apps, restart, reboot, wake/sleep**: run the Pi's existing `tv` command over the same
  SSH connection, so the logic stays in one place.
- **Screen + fast remote**: a scrcpy server session (scrcpy 5.1 jar from Homebrew's scrcpy) with
  control on; video on only while "Show screen" is open. Session ends after 10 minutes without a
  press or when no page is connected. When no session is running, remote presses fall back to
  `tv key ...` (slower, about a second).
- **Browser**: one static page (no build step), dark style to sit beside PalmHome; WebCodecs
  H.264 decoding into a canvas; WebSocket for video and for presses; status refreshed every
  10 s. Layout: remote beside the screen on wide screens, below it on phones.
- **Registration**: add the service through PalmHome's admin API as `tv` on port 8099.

## Left to the builder

Exact scrcpy server options and message encoding (from scrcpy 5.1's protocol), reconnect and
error messages, button styling, and how the apps list is labeled (package names, or app labels
if they can be read cheaply).
