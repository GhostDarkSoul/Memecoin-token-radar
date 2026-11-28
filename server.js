// Token Radar v2: DexScreener (Solana + BNB) + анализ держателей + журнал сигналов + Telegram. Node 18+, без зависимостей.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const SFILE = path.join(dir, 'settings.json'), JFILE = path.join(dir, 'signals.json');
const DEFAULTS = {
  solana: true, bsc: true,
  minMcap: 5000, maxMcap: 100000, minLiquidity: 3000, maxAgeHours: 72,
  minH1Change: 10, minBuySell: 1.1, maxTop10: 45, minHolders: 50, minScore: 60,
  scanSeconds: 60, solanaRpc: 'https://api.mainnet-beta.solana.com', tgToken: '', tgChat: '',
};
let cfg = { ...DEFAULTS, ...(fs.existsSync(SFILE) ? JSON.parse(fs.readFileSync(SFILE, 'utf8')) : {}) };
let journal = fs.existsSync(JFILE) ? JSON.parse(fs.readFileSync(JFILE, 'utf8')) : [];
const saveJ = () => fs.writeFileSync(JFILE, JSON.stringify(journal));
const state = { tokens: new Map(), lastScan: null, scanning: false, error: null };
const holderCache = new Map();

const API = 'https://api.dexscreener.com';
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const jget = async (u) => { const r = await fetch(u, { headers: { accept: 'application/json' } }); if (!r.ok) throw new Error(`${r.status} ${u.split('?')[0]}`); return r.json(); };
const chains = () => ['solana', 'bsc'].filter((c) => cfg[c]);

async function candidates() {
  const out = { solana: new Set(), bsc: new Set() };
  for (const ep of ['token-profiles/latest/v1', 'token-boosts/latest/v1', 'token-boosts/top/v1']) {
    try { for (const t of await jget(`${API}/${ep}`)) out[t.chainId]?.add(t.tokenAddress); } catch (e) { state.error = e.message; }
  }
  for (const q of ['SOL', 'BNB']) {
    try { for (const p of (await jget(`${API}/latest/dex/search?q=${q}`)).pairs || []) out[p.chainId]?.add(p.baseToken.address); } catch {}
  }
  return out;
}
async function fetchPairs(chain, addrs) {
  const best = new Map();
  for (let i = 0; i < addrs.length; i += 30) {
    try {
      for (const p of await jget(`${API}/tokens/v1/${chain}/${addrs.slice(i, i + 30).join(',')}`)) {
        const a = p.baseToken.address;
        if (!best.has(a) || (p.liquidity?.usd || 0) > (best.get(a).liquidity?.usd || 0)) best.set(a, p);
      }
    } catch (e) { state.error = e.message; }
  }
  return [...best.values()];
}

// ---------- держатели ----------
async function rpc(method, params) {
  const r = await fetch(cfg.solanaRpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const d = await r.json(); if (d.error) throw new Error(d.error.message); return d.result;
}
const POOL_OWNERS = new Set(['5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1', 'GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL']);
const summarize = (list, count, flags) => ({
  list: list.slice(0, 20), top10: list.slice(0, 10).reduce((s, h) => s + h.pct, 0), top1: list[0]?.pct || 0,
  insiders: list.filter((h) => h.ins).length, count, flags,
});

async function holdersSol(addr, pair) {
  try { // RugCheck: держатели, инсайдеры, mint/freeze, блокировка LP
    const r = await jget(`https://api.rugcheck.xyz/v1/tokens/${addr}/report`);
    const list = (r.topHolders || []).filter((h) => h.owner !== pair && h.address !== pair && !POOL_OWNERS.has(h.owner))
      .map((h) => ({ a: h.owner || h.address, pct: +h.pct || 0, ins: !!h.insider }));
    const flags = [];
    if (r.mintAuthority) flags.push('mint не отозван');
    if (r.freezeAuthority) flags.push('freeze не отозван');
    const lock = Math.max(0, ...(r.markets || []).map((m) => m.lp?.lpLockedPct || 0));
    if (lock < 50) flags.push(`LP заперт ${lock.toFixed(0)}%`);
    for (const k of r.risks || []) if (k.level === 'danger' && !/mint|freeze|lp/i.test(k.name)) flags.push(k.name);
    const s = summarize(list, r.totalHolders ?? null, flags);
    if (s.insiders >= 3) flags.push(`инсайдеры: ${s.insiders}`);
    return { ...s, lock };
  } catch { /* fallback: публичный RPC */ }
  const [lg, sup] = await Promise.all([rpc('getTokenLargestAccounts', [addr]), rpc('getTokenSupply', [addr])]);
  const total = Number(sup.value.uiAmount) || 1;
  const info = await rpc('getMultipleAccounts', [lg.value.map((a) => a.address), { encoding: 'jsonParsed' }]);
  const list = lg.value.map((a, i) => ({ a: info.value[i]?.data?.parsed?.info?.owner, pct: (Number(a.uiAmount) / total) * 100 }))
    .filter((h) => h.a !== pair && !POOL_OWNERS.has(h.a));
  return summarize(list, null, []);
}

async function holdersBsc(addr, pair) {
  const d = await jget(`https://api.gopluslabs.io/api/v1/token_security/56?contract_addresses=${addr}`);
  const t = d.result?.[addr.toLowerCase()]; if (!t) throw new Error('no goplus data');
  const dead = /^0x0{30,}|dead$/i;
  const list = (t.holders || []).filter((h) => h.address.toLowerCase() !== pair.toLowerCase() && !dead.test(h.address))
    .map((h) => ({ a: h.address, pct: +h.percent * 100, ins: false, c: h.is_contract === 1 }));
  const flags = [];
  if (t.is_honeypot === '1') flags.push('honeypot');
  if (+t.sell_tax > 0.1 || +t.buy_tax > 0.1) flags.push('налог>10%');
  if (t.is_open_source === '0') flags.push('код закрыт');
  if (t.hidden_owner === '1') flags.push('скрытый owner');
  if (+t.creator_percent > 0.1) flags.push('dev>10%');
  return summarize(list, +t.holder_count || 0, flags);
}

async function holders(chain, addr, pair) {
  const key = `${chain}:${addr}`, c = holderCache.get(key);
  if (c && Date.now() - c.t < 5 * 60e3) return c.data;
  let data; try { data = chain === 'solana' ? await holdersSol(addr, pair) : await holdersBsc(addr, pair); } catch (e) { data = { error: e.message, flags: [], list: [] }; }
  holderCache.set(key, { t: Date.now(), data }); return data;
}

// ---------- скоринг: импульс 25, покупатели 15, оборот 15, ликвидность 15, держатели 30 ----------
function score(p, h, hist) {
  const mc = p.marketCap || p.fdv, tx = p.txns?.h1 || { buys: 0, sells: 0 };
  const parts = {
    momentum: clamp((p.priceChange?.h1 || 0) / 100) * 20 + ((p.priceChange?.m5 || 0) > 0 ? 5 : 0),
    buyers: clamp(tx.buys / Math.max(1, tx.sells) - 1) * 15,
    turnover: clamp((p.volume?.h1 || 0) / mc / 0.5) * 15,
    liquidity: clamp((p.liquidity?.usd || 0) / mc / 0.2) * 15,
    holders: 8,
  };
  if (h && !h.error) {
    const lim = cfg.maxTop10 * 1.4;
    parts.holders = clamp((lim - h.top10) / (lim - 15)) * 25 + (h.count == null ? 2.5 : clamp(h.count / 300) * 5);
  }
  let s = Object.values(parts).reduce((a, b) => a + b, 0);
  const flags = [...(h?.flags || [])], own = flags.length;
  if (h?.top10 > cfg.maxTop10) flags.push(`top10 ${h.top10.toFixed(0)}%`);
  if (h?.top1 > 15) flags.push(`1 кошелёк ${h.top1.toFixed(0)}%`);
  if (h?.count != null && h.count < cfg.minHolders) flags.push(`холдеров ${h.count}`);
  if ((p.liquidity?.usd || 0) / mc < 0.05) flags.push('тонкая ликвидность');
  if (hist.length > 3 && mc < hist[hist.length - 4] * 0.85) flags.push('падает');
  if (flags.slice(0, own).some((f) => /honeypot|закрыт|скрытый|mint|freeze/.test(f))) s -= 40;
  s -= (flags.length - own) * 5;
  return { score: Math.round(clamp(s, 0, 100)), parts, flags };
}

// ---------- журнал сигналов и бэктест ----------
function logSignal(t) {
  if (journal.some((j) => j.key === t.key)) return false;
  journal.push({ key: t.key, chain: t.chain, address: t.address, symbol: t.symbol, url: t.url, t: Date.now(), entry: t.mcap, max: t.mcap, min: t.mcap, last: t.mcap, score: t.score, signal: t.signal, t2: null, t4: null });
  saveJ(); return true;
}
async function trackJournal() {
  const open = journal.filter((j) => Date.now() - j.t < 24 * 36e5);
  for (const chain of ['solana', 'bsc']) {
    const js = open.filter((j) => j.chain === chain); if (!js.length) continue;
    for (const p of await fetchPairs(chain, js.map((j) => j.address))) {
      const j = js.find((x) => x.address === p.baseToken.address), mc = p.marketCap || p.fdv;
      if (!j || !mc) continue;
      j.last = mc; j.max = Math.max(j.max, mc); j.min = Math.min(j.min, mc);
      if (!j.t2 && mc >= j.entry * 2) j.t2 = Date.now();
      if (!j.t4 && mc >= j.entry * 4) j.t4 = Date.now();
    }
  }
  saveJ();
}
function stats() {
  const done = journal.filter((j) => Date.now() - j.t > 3 * 36e5), n = done.length, pc = (x) => (n ? Math.round((x / n) * 100) : 0);
  const mult = done.map((j) => j.max / j.entry).sort((a, b) => a - b);
  return { total: journal.length, evaluated: n, hit2: pc(done.filter((j) => j.t2).length), hit4: pc(done.filter((j) => j.t4).length),
    rug: pc(done.filter((j) => j.last < j.entry * 0.3).length), medianMax: mult.length ? +mult[Math.floor(n / 2)].toFixed(2) : 0 };
}

async function tg(t) {
  if (!cfg.tgToken || !cfg.tgChat) return;
  const text = `🚨 ${t.symbol} (${t.chain === 'bsc' ? 'BNB' : 'SOL'}) сигнал ${t.signal}\nСкор ${t.score} · MCap $${Math.round(t.mcap)} · 1ч ${t.h1}%\nTop10 ${t.top10?.toFixed(0) ?? '—'}% · риски: ${t.flags.join(', ') || 'нет'}\n${t.url}`;
  try { await fetch(`https://api.telegram.org/bot${cfg.tgToken}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: cfg.tgChat, text, disable_web_page_preview: true }) }); } catch {}
}

async function scan() {
  if (state.scanning) return; state.scanning = true; state.error = null;
  try {
    const cand = await candidates();
    for (const chain of chains()) {
      for (const p of await fetchPairs(chain, [...cand[chain]])) {
        const mc = p.marketCap || p.fdv || 0, age = (Date.now() - (p.pairCreatedAt || 0)) / 36e5, tx = p.txns?.h1 || { buys: 0, sells: 0 };
        if (mc < cfg.minMcap || mc > cfg.maxMcap || (p.liquidity?.usd || 0) < cfg.minLiquidity || age > cfg.maxAgeHours) continue;
        if ((p.priceChange?.h1 || 0) < cfg.minH1Change || tx.buys / Math.max(1, tx.sells) < cfg.minBuySell) continue;
        const key = `${chain}:${p.baseToken.address}`, prev = state.tokens.get(key), hist = [...(prev?.hist || []), mc].slice(-40);
        const h = await holders(chain, p.baseToken.address, p.pairAddress), sc = score(p, h, hist);
        const t = {
          key, chain, address: p.baseToken.address, pair: p.pairAddress, symbol: p.baseToken.symbol, name: p.baseToken.name, url: p.url,
          mcap: mc, liq: p.liquidity?.usd, m5: p.priceChange?.m5, h1: p.priceChange?.h1, h24: p.priceChange?.h24,
          buys: tx.buys, sells: tx.sells, vol1h: p.volume?.h1, ageH: +age.toFixed(1), hist,
          top10: h.top10, holderCount: h.count, insiders: h.insiders, holders: h.list || [], holderErr: h.error, ...sc,
          signal: sc.score >= Math.max(80, cfg.minScore) ? '2–4x' : sc.score >= cfg.minScore ? '2x' : '',
          firstSeen: prev?.firstSeen || Date.now(), updated: Date.now(),
        };
        state.tokens.set(key, t);
        if (t.signal && logSignal(t)) tg(t);
      }
    }
    for (const [k, t] of state.tokens) if (Date.now() - t.updated > 6 * 36e5) state.tokens.delete(k);
    await trackJournal();
  } catch (e) { state.error = e.message; }
  state.lastScan = Date.now(); state.scanning = false;
}
(function loop() { scan().finally(() => setTimeout(loop, Math.max(20, cfg.scanSeconds) * 1000)); })();

const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
http.createServer(async (req, res) => {
  if (req.url === '/api/tokens') return send(res, 200, { lastScan: state.lastScan, scanning: state.scanning, error: state.error, tokens: [...state.tokens.values()].sort((a, b) => b.score - a.score) });
  if (req.url === '/api/journal') return send(res, 200, { stats: stats(), entries: [...journal].reverse().slice(0, 200) });
  if (req.url === '/api/settings' && req.method === 'GET') return send(res, 200, cfg);
  if (req.url === '/api/settings' && req.method === 'POST') {
    let b = ''; for await (const c of req) b += c;
    try {
      const n = JSON.parse(b), next = { ...cfg };
      for (const k of Object.keys(DEFAULTS)) if (k in n && typeof n[k] === typeof DEFAULTS[k]) next[k] = n[k];
      cfg = next; fs.writeFileSync(SFILE, JSON.stringify(cfg, null, 2)); state.tokens.clear(); scan();
      return send(res, 200, cfg);
    } catch { return send(res, 400, { error: 'bad json' }); }
  }
  if (req.url === '/api/scan' && req.method === 'POST') { scan(); return send(res, 200, { ok: true }); }
  if (req.url === '/') return send(res, 200, fs.readFileSync(path.join(dir, 'public/index.html'), 'utf8'), 'text/html; charset=utf-8');
  send(res, 404, { error: 'not found' });
}).listen(process.env.PORT || 3000, () => console.log('Token Radar: http://localhost:' + (process.env.PORT || 3000)));
