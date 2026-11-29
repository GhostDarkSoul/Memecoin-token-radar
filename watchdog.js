// Token Radar watchdog: следит за server.js, перезапускает при падении/зависании, пишет логи и статус.
// Запуск: node watchdog.js  (остановка: node tools/watchctl.js stop)
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const logs = path.join(dir, 'logs');
fs.mkdirSync(logs, { recursive: true });
const STATUS = path.join(logs, 'watchdog.json');
const LOCK = path.join(logs, 'watchdog.lock');
const CMD = path.join(logs, 'watchdog.command.json');
const DISABLED = path.join(logs, 'watchdog.disabled');
const PORT = process.env.PORT || '3000';
const HEALTH_MS = Math.max(5000, +(process.env.WATCHDOG_HEALTH_MS || 30000));
const HEALTH_FAILS = Math.max(2, +(process.env.WATCHDOG_HEALTH_FAILS || 3));

const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const write = (f, v) => fs.writeFileSync(f, JSON.stringify(v));
const alive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) {
    if (e.code === 'EPERM') return true;
    if (process.platform !== 'win32') return false;
    try { return execSync(`tasklist /FI "PID eq ${pid}" /NH`, { encoding: 'utf8' }).includes(String(pid)); }
    catch { return false; }
  }
};

if (fs.existsSync(DISABLED)) { console.log('Watchdog paused (logs/watchdog.disabled). Удалите файл или выполните: node tools/watchctl.js resume'); process.exit(0); }
const old = read(LOCK);
if (old?.pid && alive(old.pid)) { console.log(`Watchdog уже запущен (pid ${old.pid}).`); process.exit(0); }
write(LOCK, { pid: process.pid, started: new Date().toISOString() });

let child = null, stopping = false, starts = 0, crashes = 0;
let lastStart = null, lastExit = null, lastError = null, lastHealth = null, healthFails = 0;
let restartTimer = null, healthTimer = null, cmdTimer = null, statusTimer = null;
let quickRestart = false, logStream = null, currentLog = null;

function openLog() {
  const f = path.join(logs, `server-${new Date().toISOString().slice(0, 10)}.log`);
  if (currentLog !== f) { logStream?.end(); logStream = fs.createWriteStream(f, { flags: 'a' }); currentLog = f; }
}
function line(kind, text) {
  const s = `[${new Date().toISOString()}] [${kind}] ${text}`;
  console.log(s);
  logStream?.write(s + '\n');
}
function pipe(stream, kind) {
  let buf = '';
  stream.on('data', (d) => {
    buf += d.toString();
    const parts = buf.split(/\r?\n/); buf = parts.pop();
    for (const p of parts) if (p.trim()) line(kind, p);
  });
  stream.on('end', () => { if (buf.trim()) line(kind, buf); });
}
function status() {
  write(STATUS, {
    ok: !stopping && !!child && healthFails === 0,
    state: stopping ? 'stopping' : child ? 'running' : 'restarting',
    pid: process.pid, childPid: child?.pid || null,
    starts, crashes, uptimeSec: Math.round((Date.now() - Date.parse(lastStart || new Date().toISOString())) / 1000),
    lastStart, lastExit, lastError, lastHealth, healthFails,
    log: currentLog ? path.relative(dir, currentLog).replaceAll('\\', '/') : null,
    port: PORT, updated: new Date().toISOString(),
  });
}
function scheduleRestart(delay) {
  clearTimeout(restartTimer);
  const d = delay ?? Math.min(60000, 2000 * 2 ** Math.min(Math.max(crashes - 1, 0), 5));
  line('watchdog', `restart through ${Math.round(d / 1000)}s`);
  restartTimer = setTimeout(() => { if (!stopping) startChild('auto-restart'); }, d);
}
function killChild(signal = 'SIGTERM') {
  if (!child) return;
  try { child.kill(signal); } catch (e) { lastError = e.message; }
}
function startChild(reason = 'start') {
  if (stopping || child) return;
  openLog();
  child = spawn(process.execPath, [path.join(dir, 'server.js')], {
    cwd: dir, env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  starts++; lastStart = new Date().toISOString(); healthFails = 0;
  pipe(child.stdout, 'out'); pipe(child.stderr, 'err');
  line('watchdog', `server started pid ${child.pid} (${reason})`);
  child.on('exit', (code, sig) => {
    child = null; lastExit = new Date().toISOString();
    if (!stopping) {
      const intentional = quickRestart;
      if (!intentional) crashes++;
      line('watchdog', `server exited code=${code} signal=${sig ?? 'none'}${intentional ? ' (requested restart)' : ''}`);
      scheduleRestart(intentional ? 1500 : undefined);
      quickRestart = false;
    } else line('watchdog', 'server stopped');
    status();
  });
  child.on('error', (e) => { lastError = e.message; line('watchdog', `spawn error: ${e.message}`); });
  status();
}
async function healthCheck() {
  if (stopping || !child) return;
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(5000) });
    const d = await r.json();
    lastHealth = d;
    if (!r.ok || d.ok === false) throw new Error(`unhealthy: ${JSON.stringify(d)}`);
    healthFails = 0;
  } catch (e) {
    healthFails++; lastError = e.message;
    line('watchdog', `health check failed (${healthFails}/${HEALTH_FAILS}): ${e.message}`);
    if (healthFails >= HEALTH_FAILS) {
      line('watchdog', 'server is unresponsive — forcing restart');
      quickRestart = true; healthFails = 0; killChild();
    }
  }
  status();
}
function finish() {
  try { child?.kill('SIGKILL'); } catch {}
  try { if (read(LOCK)?.pid === process.pid) fs.unlinkSync(LOCK); } catch {}
  status(); logStream?.end(); process.exit(0);
}
function shutdown(reason) {
  if (stopping) return;
  stopping = true;
  clearTimeout(restartTimer); clearInterval(healthTimer); clearInterval(cmdTimer); clearInterval(statusTimer);
  line('watchdog', `stopping (${reason})`);
  killChild();
  setTimeout(finish, 1500);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

cmdTimer = setInterval(() => {
  const c = read(CMD); if (!c) return;
  try { fs.unlinkSync(CMD); } catch {}
  if (c.cmd === 'restart') { line('watchdog', 'restart requested'); clearTimeout(restartTimer); quickRestart = true; killChild(); scheduleRestart(1000); }
  if (c.cmd === 'stop') shutdown('command');
}, 1000);
statusTimer = setInterval(status, 5000);
healthTimer = setInterval(healthCheck, HEALTH_MS);
startChild('boot');
setTimeout(healthCheck, 8000);
