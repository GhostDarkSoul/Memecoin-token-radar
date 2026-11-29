// Сводка по сигналам и здоровью сервиса. Флаги: --json (машиночитаемый вид), --telegram (отправить в бот).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (rel) => { try { return JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8')); } catch { return null; } };
const cfg = read('settings.json') || {};
const journal = read('signals.json') || [];
const health = read('logs/watchdog.json');
const now = Date.now(), done = journal.filter((j) => now - j.t > 3 * 36e5), n = done.length;
const pc = (x) => (n ? Math.round((x / n) * 100) : 0);
const mult = done.map((j) => j.max / (j.entry || 1)).sort((a, b) => a - b);
const stats = {
  total: journal.length, evaluated: n,
  hit2: pc(done.filter((j) => j.t2).length), hit4: pc(done.filter((j) => j.t4).length),
  rug: pc(done.filter((j) => j.last < j.entry * 0.3).length),
  medianMax: mult.length ? +mult[Math.floor(mult.length / 2)].toFixed(2) : 0,
};
const recent = journal.filter((j) => now - j.t < 24 * 36e5).sort((a, b) => b.t - a.t).slice(0, 5);

if (process.argv.includes('--json')) console.log(JSON.stringify({ stats, recent, health }, null, 2));
else {
  const lines = [
    `📊 Token Radar — ${new Date().toLocaleString('ru-RU')}`,
    `Сигналов: ${stats.total} · оценено: ${stats.evaluated}`,
    `2x: ${stats.hit2}% · 4x: ${stats.hit4}% · rug: ${stats.rug}% · медиана max: ${stats.medianMax}x`,
  ];
  if (recent.length) lines.push('', 'Последние 24ч:', ...recent.map((j) => `${j.symbol} (${j.chain === 'bsc' ? 'BNB' : 'SOL'}) · скор ${j.score} · вход $${Math.round(j.entry)} · сейчас $${Math.round(j.last)} · max ${(j.max / (j.entry || 1)).toFixed(2)}x`));
  if (health) lines.push('', `Watchdog: ${health.ok ? 'OK' : 'проблема'} · перезапусков: ${health.crashes ?? 0} · сервер pid ${health.childPid ?? '—'}`);
  console.log(lines.join('\n'));
}

if (process.argv.includes('--telegram')) {
  if (!cfg.tgToken || !cfg.tgChat) console.log('telegram: не настроен (tgToken/tgChat пустые)');
  else {
    try {
      const text = process.argv.includes('--json') ? JSON.stringify(stats) :
        `📊 Token Radar\nСигналов: ${stats.total} · оценено: ${stats.evaluated}\n2x: ${stats.hit2}% · 4x: ${stats.hit4}% · rug: ${stats.rug}% · медиана max: ${stats.medianMax}x`;
      const r = await fetch(`https://api.telegram.org/bot${cfg.tgToken}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: cfg.tgChat, text, disable_web_page_preview: true }),
      });
      console.log(`telegram: ${r.ok ? 'отправлено' : 'ошибка ' + r.status}`);
    } catch (e) { console.log(`telegram: ошибка ${e.message}`); }
  }
}
