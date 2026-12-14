// Settings for the TV web remote. Each can be overridden with an environment variable,
// or in web/.env (KEY=value lines, kept out of git) for this machine's own values.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile) && !process.env.TVR_NO_ENV_FILE) process.loadEnvFile(envFile);
const env = process.env;
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  piHost: env.TVR_PI_HOST || 'tvbox',                   // the Pi: its Tailscale name or IP
  port: num(env.TVR_PORT, 8099),                         // web page
  adbPort: num(env.TVR_ADB_PORT, 5038),                  // local end of the tunnel to the Pi's adb server
  scrcpyPort: num(env.TVR_SCRCPY_PORT, 27185),           // local end of the scrcpy tunnel
  idleMs: num(env.TVR_IDLE_MS, 10 * 60 * 1000),          // stop the session after 10 minutes without a press
  scrcpyJar: env.TVR_SCRCPY_JAR || '/opt/homebrew/share/scrcpy/scrcpy-server',
  adbBin: env.TVR_ADB_BIN || '/opt/homebrew/bin/adb',
  sshBin: env.TVR_SSH_BIN || '/usr/bin/ssh',
};

// Options shared by every SSH call to the Pi.
export const sshOptions = [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=10',
  '-o', 'StrictHostKeyChecking=accept-new',
];
