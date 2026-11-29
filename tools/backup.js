// Резервные копии настроек, журнала и статуса с ротацией. Переменная BACKUP_DAYS — срок хранения (по умолчанию 14).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const bdir = path.join(dir, 'backups');
const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const dest = path.join(bdir, stamp);
fs.mkdirSync(dest, { recursive: true });

const copied = [];
for (const rel of ['settings.json', 'signals.json', 'trades.json', 'logs/watchdog.json', 'logs/automation-health.json']) {
  const src = path.join(dir, rel);
  if (!fs.existsSync(src)) continue;
  const name = path.basename(rel);
  if (name === 'settings.json') {
    const cfg = JSON.parse(fs.readFileSync(src, 'utf8'));
    if (cfg.tgToken) cfg.tgToken = cfg.tgToken.slice(0, 4) + '…'; // не копируем токен в бэкапы
    fs.writeFileSync(path.join(dest, name), JSON.stringify(cfg, null, 2));
  } else fs.copyFileSync(src, path.join(dest, name));
  copied.push(rel);
}
const days = Math.max(1, +(process.env.BACKUP_DAYS || 14));
const cut = Date.now() - days * 864e5;
let removed = 0;
for (const e of fs.readdirSync(bdir)) {
  const p = path.join(bdir, e);
  try {
    if (fs.statSync(p).isDirectory() && fs.statSync(p).mtimeMs < cut) { fs.rmSync(p, { recursive: true, force: true }); removed++; }
  } catch {}
}
console.log(JSON.stringify({ ok: true, dir: path.relative(dir, dest).replaceAll('\\', '/'), copied, removed, retentionDays: days }));
