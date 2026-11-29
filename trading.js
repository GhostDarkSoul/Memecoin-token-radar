// Paper trading engine для Token Radar. НЕ отправляет реальные ордера и не работает с приватными ключами.
// Вход — сигнал сканера, цена — mcap из DexScreener (прокси цены при постоянном supply).
import fs from 'node:fs';

const num = (v, def) => (Number.isFinite(+v) ? +v : def);
const pct = (v, def) => Math.max(0, Math.min(100, num(v, def)));

export function createTrading({ file, getCfg, save, notify }) {
  const mode = 'paper';
  let rows = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  if (!Array.isArray(rows)) rows = [];

  const persist = () => save(rows);
  const config = () => ({
    enabled: getCfg().tradeEnabled === true,
    capital: Math.max(1, num(getCfg().tradeCapital, 10)),
    positionPct: pct(getCfg().tradePositionPct, 100),
    maxPositions: Math.max(1, Math.trunc(num(getCfg().tradeMaxPositions, 1))),
    takeProfit: Math.max(0.1, num(getCfg().tradeTakeProfit, 10)),
    stopLoss: Math.max(0.1, num(getCfg().tradeStopLoss, 8)),
    feePct: Math.max(0, num(getCfg().tradeFeePct, 0.5)),
    minScore: Math.max(0, num(getCfg().tradeMinScore, 80)),
    cooldownMin: Math.max(0, num(getCfg().tradeCooldownMin, 30)),
    maxHoldHours: Math.max(0.1, num(getCfg().tradeMaxHoldHours, 6)),
    notify: getCfg().tradeNotify !== false,
  });

  // Периодически сохраняем «плавающие» значения открытых позиций, но не на каждом скане.
  const timer = setInterval(() => { if (rows.some((r) => !r.exit)) persist(); }, 5 * 60e3);
  timer.unref?.();

  function close(r, price, reason) {
    const c = config();
    const fee = (num(r.feePct, c.feePct) / 100);
    const proceeds = r.qty * (price / r.entry) * (1 - fee);
    const pnl = proceeds - r.budget;
    r.exit = {
      at: Date.now(), price, reason,
      proceeds: +proceeds.toFixed(4), pnl: +pnl.toFixed(4),
      pnlPct: +((pnl / r.budget) * 100).toFixed(2),
    };
    if (c.notify) notify(`🔴 PAPER SELL ${r.symbol} (${r.chain === 'bsc' ? 'BNB' : 'SOL'}) · ${reason} · ${r.exit.pnlPct >= 0 ? '+' : ''}${r.exit.pnlPct}% · $${r.exit.pnl.toFixed(2)}`);
  }

  function onSignal(t) {
    const c = config();
    if (!c.enabled || !t?.signal || !t.address || !(t.mcap > 0)) return;
    if (getCfg()[t.chain] === false) return;
    if ((t.score || 0) < c.minScore) return;
    const open = rows.filter((r) => !r.exit);
    if (open.length >= c.maxPositions) return;
    if (open.some((r) => r.key === t.key)) return;
    const cd = c.cooldownMin * 60e3;
    if (rows.some((r) => r.key === t.key && r.exit && Date.now() - r.exit.at < cd)) return;

    const budget = (c.capital * c.positionPct / 100) / c.maxPositions;
    if (!(budget > 0)) return;
    const row = {
      id: `${Date.now()}-${t.address.slice(0, 6)}`,
      key: t.key, chain: t.chain, address: t.address, symbol: t.symbol, url: t.url,
      signal: t.signal, score: t.score, openedAt: Date.now(),
      entry: t.mcap, last: t.mcap, peak: t.mcap, budget,
      qty: budget * (1 - c.feePct / 100), feePct: c.feePct, exit: null,
    };
    rows.push(row);
    if (rows.length > 300) rows.splice(0, rows.length - 300);
    persist();
    if (c.notify) notify(`🟢 PAPER BUY ${t.symbol} (${t.chain === 'bsc' ? 'BNB' : 'SOL'}) · скор ${t.score} · $${budget.toFixed(2)} · вход $${Math.round(t.mcap)} · TP +${c.takeProfit}% / SL -${c.stopLoss}%`);
  }

  function onPrice(chain, address, price) {
    const p = +price;
    if (!(p > 0)) return;
    const c = config();
    const targets = rows.filter((r) => !r.exit && r.chain === chain && r.address === address);
    if (!targets.length) return;
    let changed = false;
    for (const r of targets) {
      r.last = p; r.peak = Math.max(r.peak || r.entry, p); r.updated = Date.now();
      let reason = null;
      if (p >= r.entry * (1 + c.takeProfit / 100)) reason = 'take_profit';
      else if (p <= r.entry * (1 - c.stopLoss / 100)) reason = 'stop_loss';
      else if (Date.now() - r.openedAt > c.maxHoldHours * 36e5) reason = 'timeout';
      if (reason) { close(r, p, reason); changed = true; }
    }
    if (changed) persist();
  }

  function snapshot() {
    const c = config(), open = rows.filter((r) => !r.exit), closed = rows.filter((r) => r.exit);
    const openPnl = (r) => r.qty * (r.last / r.entry) * (1 - num(r.feePct, c.feePct) / 100) - r.budget;
    const realized = closed.reduce((s, r) => s + num(r.exit.pnl, 0), 0);
    const unrealized = open.reduce((s, r) => s + openPnl(r), 0);
    const wins = closed.filter((r) => num(r.exit.pnl, 0) > 0).length;
    return {
      mode, enabled: c.enabled,
      capital: c.capital,
      equity: +(c.capital + realized + unrealized).toFixed(4),
      realizedPnl: +realized.toFixed(4), unrealizedPnl: +unrealized.toFixed(4),
      trades: closed.length, wins, winRate: closed.length ? Math.round((wins / closed.length) * 100) : 0,
      openPositions: open.length,
      open: open.map((r) => ({ ...r, pnlPct: +((openPnl(r) / r.budget) * 100).toFixed(2) })),
      history: [...closed].reverse().slice(0, 50),
      rules: {
        takeProfitPct: c.takeProfit, stopLossPct: c.stopLoss, feePerSidePct: c.feePct,
        maxPositions: c.maxPositions, minScore: c.minScore, cooldownMin: c.cooldownMin, maxHoldHours: c.maxHoldHours,
      },
    };
  }

  function reset() { rows = []; persist(); }

  return { mode, onSignal, onPrice, snapshot, reset };
}
