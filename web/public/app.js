import { createPlayer, supported } from './player.js';
import { friendlyApp } from './names.js';

const $ = id => document.getElementById(id);
const video = $('video');
const screenOff = $('screen-off');
const btnScreen = $('btn-screen');
let watching = false;
let lastStatus = null;
let ws = null;

// Messages under the top bar.
let messageTimer;
function say(text, kind = 'error') {
  const m = $('message');
  m.textContent = text;
  m.className = `message ${kind === 'info' ? 'info' : ''}`;
  m.hidden = false;
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => { m.hidden = true; }, kind === 'info' ? 4000 : 10000);
}

const player = createPlayer(video, {
  onError: text => say(text),
  onFirstFrame: () => { video.hidden = false; screenOff.hidden = true; },
});

// ---- Status -------------------------------------------------------------
async function refreshStatus() {
  const dot = $('dot'), text = $('status-text'), detail = $('status-detail');
  try {
    const r = await fetch('api/status');
    const s = await r.json();
    if (!s.ok) {
      lastStatus = null;
      dot.className = 'dot bad';
      if (/timed out|Could not resolve|Connection (refused|timed out)|No route|Network is unreachable/i.test(s.error)) {
        text.textContent = "Can't reach the box at grandma's.";
        detail.textContent = 'It may be unplugged or offline. Tailscale on the box must be connected.';
      } else if (/allow this device/i.test(s.error)) {
        text.textContent = 'The TV is asking to allow the box.';
        detail.textContent = 'Someone at the TV needs to press Allow (and tick Always).';
      } else {
        text.textContent = "The box can't reach the TV.";
        detail.textContent = `The TV may be off or unplugged. (${s.error})`;
      }
      return;
    }
    lastStatus = s.tv;
    const awake = s.tv.screen === 'Awake';
    dot.className = `dot ${awake ? 'ok' : 'warn'}`;
    text.textContent = awake
      ? (s.tv.onTop ? `The TV is on and showing ${friendlyApp(s.tv.onTop)}.` : 'The TV is on.')
      : 'The TV is asleep.';
    detail.textContent = `${s.tv.model}, Android ${s.tv.android}${s.tv.onTop ? ` (${s.tv.onTop})` : ''}`;
  } catch {
    dot.className = 'dot bad';
    text.textContent = "Can't reach the home server.";
    detail.textContent = '';
  }
}

// ---- WebSocket: keys, text, screen -------------------------------------
function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${location.pathname.replace(/[^/]*$/, '')}ws`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { if (watching) ws.send(JSON.stringify({ type: 'watch' })); };
  ws.onmessage = ev => {
    if (typeof ev.data !== 'string') { if (watching) player.onFrame(ev.data); return; }
    const msg = JSON.parse(ev.data);
    if (msg.type === 'size') player.onSize(msg.width, msg.height);
    else if (msg.type === 'error') say(msg.error);
    else if (msg.type === 'stopped' && watching) {
      setWatching(false, false);
      say(msg.reason === 'idle'
        ? 'The screen view stopped after 10 minutes without a press. Show screen to start it again.'
        : `The screen view stopped: ${msg.reason}`, msg.reason === 'idle' ? 'info' : 'error');
    }
  };
  ws.onclose = () => setTimeout(connect, 2000);
}

function send(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) { say('Not connected to the home server. Trying again…'); return false; }
  ws.send(JSON.stringify(obj));
  return true;
}

function press(key, button) {
  if (!send({ type: 'key', key })) return;
  const b = button || document.querySelector(`[data-key="${key}"]`);
  if (b) { b.classList.add('pressed'); setTimeout(() => b.classList.remove('pressed'), 150); }
}

function setWatching(on, tell = true) {
  if (on && !supported) {
    say("This browser can't play the TV picture. Use Chrome, Edge, Firefox, or Safari (iPhone needs iOS 17.1 or newer).");
    return;
  }
  watching = on;
  btnScreen.setAttribute('aria-pressed', String(on));
  btnScreen.textContent = on ? 'Hide screen' : 'Show screen';
  if (!on) {
    player.close();
    video.hidden = true;
    screenOff.hidden = false;
    screenOff.querySelector('p').textContent = 'The screen view is off.';
  } else {
    screenOff.querySelector('p').textContent = 'Starting the screen view…';
  }
  if (tell) send({ type: on ? 'watch' : 'unwatch' });
}

btnScreen.addEventListener('click', () => setWatching(!watching));

document.querySelectorAll('[data-key]').forEach(b => b.addEventListener('click', () => press(b.dataset.key, b)));

const shortcuts = { ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT', Enter: 'OK', Backspace: 'BACK', Escape: 'HOME' };
document.addEventListener('keydown', e => {
  if (e.target.closest('input, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.closest('button') && (e.key === 'Enter' || e.key === ' ')) return;  // let buttons click
  const key = shortcuts[e.key];
  if (!key) return;
  e.preventDefault();
  press(key);
});

$('type-form').addEventListener('submit', e => {
  e.preventDefault();
  const input = $('type-input');
  if (!input.value) return;
  if (send({ type: 'text', text: input.value })) { say('Sent to the TV.', 'info'); input.value = ''; }
});

// ---- Actions ------------------------------------------------------------
async function action(body, button, doneText) {
  button.disabled = true;
  say('Working on it…', 'info');
  try {
    const r = await fetch(body.app && !body.action ? 'api/open' : 'api/action', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const s = await r.json();
    if (s.ok) say(doneText, 'info'); else say(s.error || 'That did not work.');
  } catch {
    say("Can't reach the home server.");
  } finally {
    button.disabled = false;
    setTimeout(refreshStatus, 1500);
  }
}

document.querySelectorAll('[data-action]').forEach(b => b.addEventListener('click', () => {
  const a = b.dataset.action;
  if (a === 'reboot' && !confirm('Reboot the TV? It takes about a minute to come back.')) return;
  const done = { wake: 'Woke the TV.', sleep: 'Put the TV to sleep.', reboot: 'The TV is rebooting.' }[a];
  action({ action: a }, b, done);
}));

$('btn-restart').addEventListener('click', e => {
  const app = lastStatus?.onTop;
  if (!app) { say('No app to restart: the TV status is not known yet.'); return; }
  action({ action: 'restart', app }, e.currentTarget, `Restarted ${friendlyApp(app)}.`);
});

// ---- Apps ---------------------------------------------------------------
async function loadApps() {
  const list = $('apps');
  try {
    const s = await (await fetch('api/apps')).json();
    if (!s.ok) { list.innerHTML = ''; list.append(Object.assign(document.createElement('li'), { className: 'detail', textContent: `Could not load her apps: ${s.error}` })); return; }
    list.innerHTML = '';
    for (const pkg of s.apps.sort((a, b) => friendlyApp(a).localeCompare(friendlyApp(b)))) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.title = `Open ${pkg} fresh`;
      const name = document.createElement('span'); name.textContent = friendlyApp(pkg);
      const sub = document.createElement('span'); sub.className = 'pkg'; sub.textContent = pkg;
      b.append(name, sub);
      b.addEventListener('click', () => action({ app: pkg }, b, `Opened ${friendlyApp(pkg)}.`));
      li.append(b);
      list.append(li);
    }
  } catch {
    list.innerHTML = '<li class="detail">Could not load her apps.</li>';
  }
}

connect();
refreshStatus();
loadApps();
setInterval(refreshStatus, 10000);
