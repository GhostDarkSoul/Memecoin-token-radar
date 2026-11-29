// Управление watchdog'ом Token Radar: status | start | start-if-down | restart | stop | pause | resume | heal
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const logs = path.join(dir, 'logs');
fs.mkdirSync(logs, { recursive: true });
const STATUS = path.join(logs, 'watchdog.json');
const LOCK = path.join(logs, 'watchdog.lock');
const CMD = path.join(logs, 'watchdog.command.json');
const DISABLED = path.join(logs, 'watchdog.disabled');
const HEALTHLOG = path.join(logs, 'automation-health.json');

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
const command = (cmd) => { write(CMD, { cmd, t: Date.now() }); };

function startWatchdog() {
  if (fs.existsSync(DISABLED)) return { started: false, reason: 'paused' };
  const lock = read(LOCK), s = read(STATUS);
  if (alive(lock?.pid)) return { started: false, reason: 'already running', pid: lock.pid };
  if (alive(s?.pid)) return { started: false, reason: 'already running', pid: s.pid };
  spawn(process.execPath, [path.join(dir, 'watchdog.js')], { cwd: dir, detached: true, stdio: 'ignore' }).unref();
  return { started: true, reason: 'spawned' };
}
function waitHealthy(ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = read(STATUS);
    if (s?.ok && alive(s.pid) && alive(s.childPid)) return s;
    // синхронная пауза без внешних зависимостей
    const until = Date.now() + 250; while (Date.now() < until) {}
  }
  return read(STATUS);
}
function snapshot() {
  const s = read(STATUS) || {}, lock = read(LOCK);
  const watchdogPid = s.pid || lock?.pid;
  const watchdogAlive = alive(watchdogPid), serverAlive = alive(s.childPid), disabled = fs.existsSync(DISABLED);
  return {
    ...s, pid: s.pid || watchdogPid, watchdogAlive, serverAlive, disabled,
    healthy: !disabled && watchdogAlive && serverAlive && s.ok === true,
    updatedAgeSec: s.updated ? Math.round((Date.now() - Date.parse(s.updated)) / 1000) : null,
  };
}
function heal() {
  const s = snapshot(), prev = (read(HEALTHLOG) || []).slice(-1)[0] || {};
  let action = 'none', reason = 'ok';
  if (s.disabled) { action = 'skipped'; reason = 'paused'; }
  else if (!s.watchdogAlive) { const r = startWatchdog(); action = r.started ? 'start' : 'skipped'; reason = `watchdog down (${r.reason})`; waitHealthy(); }
  else if (!s.serverAlive) { command('restart'); action = 'restart'; reason = 'server process down'; }
  else if (s.ok === false || (s.healthFails || 0) >= 2) { command('restart'); action = 'restart'; reason = `unhealthy (healthFails=${s.healthFails || 0})`; }
  else if ((s.crashes || 0) > (prev.crashes ?? s.crashes ?? 0)) { action = 'alert'; reason = 'server crash detected, watchdog restarted it'; }

  const log = read(HEALTHLOG) || [];
  log.push({ ts: new Date().toISOString(), ok: action === 'none' || action === 'alert', crashes: s.crashes || 0, action, reason });
  write(HEALTHLOG, log.slice(-100));
  const result = { ts: new Date().toISOString(), ok: action === 'none' || action === 'alert' || action === 'skipped', action, reason, healthy: s.healthy, crashes: s.crashes || 0 };
  console.log(JSON.stringify(result));
}

const cmd = process.argv[2] || 'status';
switch (cmd) {
  case 'status': {
    const s = snapshot(); console.log(JSON.stringify(s, null, 2));
    process.exitCode = s.healthy ? 0 : 1;
    break;
  }
  case 'start': console.log(JSON.stringify(startWatchdog())); waitHealthy(); break;
  case 'start-if-down': {
    const s = snapshot();
    if (s.disabled || s.watchdogAlive) { console.log(JSON.stringify({ ok: true, action: 'none', reason: s.disabled ? 'paused' : 'already running' })); break; }
    console.log(JSON.stringify(startWatchdog())); waitHealthy(); break;
  }
  case 'restart': command('restart'); console.log(JSON.stringify({ ok: true, command: 'restart' })); break;
  case 'stop': command('stop'); console.log(JSON.stringify({ ok: true, command: 'stop' })); break;
  case 'pause': fs.writeFileSync(DISABLED, JSON.stringify({ t: Date.now() })); command('stop'); console.log(JSON.stringify({ ok: true, paused: true })); break;
  case 'resume': try { fs.unlinkSync(DISABLED); } catch {} console.log(JSON.stringify(startWatchdog())); waitHealthy(); break;
  case 'heal': heal(); break;
  default: console.error('Usage: node tools/watchctl.js status|start|start-if-down|restart|stop|pause|resume|heal'); process.exitCode = 2;
}
