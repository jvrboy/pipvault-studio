// api/fn.js — PipVault Studio backend (production)
// Personal forex bot repository & testing lab — single Vercel serverless function.
// Every /api/* request routes here (vercel.json rewrites /api/(.*) → /api/fn?_p=$1).
//
// Data model (Supabase Postgres, pipv_ prefix — see sql/001_schema.sql):
//   pipv_bots       one row per bot (current file + metadata + metrics)
//   pipv_versions   immutable version archive per bot
//   pipv_backtests  saved backtest runs (simulated or CSV-imported)
//   pipv_presets    .set parameter presets
//   pipv_activity   recent vault actions
//
// Identity: every browser gets a random device id (x-device-id header) — its vault
// is scoped to that id. The owner's control plane (Nexus Terminal) authenticates
// with the ADMIN_TOKEN env var (x-admin-token header) and has full cross-device
// control: read, create, update, delete, run backtests, export, wipe.
//
// Env vars:
//   SUPABASE_DB_URL  postgres pooler connection string (required)
//   APP_NAME         app slug (default: pipvault)
//   ADMIN_TOKEN      owner control-plane token (optional — enables admin scope)

import crypto from 'node:crypto';
import pg from 'pg';

const APP = process.env.APP_NAME || 'pipvault';
const VERSION = '1.0.0';
const DB_URL = process.env.SUPABASE_DB_URL || '';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';

// ---------------------------------------------------------------- HTTP plumbing
export default async function handler(req, res) {
  const method = (req.method || 'GET').toUpperCase();
  const url = new URL(req.url, 'https://api.local');
  let path = url.pathname.replace(/^\/api/, '').replace(/\/+$/, '') || '/';
  // Platform routing: vercel.json rewrites /api/* to /api/fn?_p=$1; recover the original path.
  if (path === '/fn' && url.searchParams.has('_p')) {
    path = ('/' + decodeURIComponent(url.searchParams.get('_p') || '')).replace(/\/+$/, '') || '/';
  }
  try {
    const route = ROUTES.find((r) => r.method === method && r.pattern.test(path));
    if (!route) return json(res, 404, { error: 'not_found', app: APP, path });
    const ctx = { req, res, url, path, method, params: (path.match(route.pattern) || []).slice(1) };
    if (method === 'POST' || method === 'PATCH' || method === 'PUT') ctx.body = await readJson(req);
    await route.handler(ctx);
  } catch (err) {
    const status = (err && err.status) || 500;
    json(res, status, { error: status === 500 ? 'internal' : (err && err.code) || 'error', message: String((err && err.message) || err).slice(0, 300) });
  }
}

function json(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': headers.cache || 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(headers.extra || {}),
  });
  res.end(body);
}

async function readJson(req, maxBytes = 4 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw httpError(413, 'payload_too_large', 'body exceeds 4MB limit');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  return JSON.parse(raw);
}

function httpError(status, code, message) {
  const e = new Error(message || code);
  e.status = status;
  e.code = code;
  return e;
}

function ok(ctx, data, cache) {
  json(ctx.res, 200, data, cache ? { cache: `public, s-maxage=${cache}, stale-while-revalidate=300` } : {});
}

// ---------------------------------------------------------------- pg (shared Supabase)
let _pool = null;
export function __setPoolForTests(fake) { _pool = fake; }
function pool() {
  if (!DB_URL) throw httpError(503, 'backend_not_configured', 'SUPABASE_DB_URL env var is not set');
  if (!_pool) {
    _pool = new pg.Pool({
      connectionString: DB_URL,
      ssl: { rejectUnauthorized: false },
      max: 2, idleTimeoutMillis: 10000, connectionTimeoutMillis: 8000,
    });
    _pool.on('error', () => { _pool = null; });
  }
  return _pool;
}
async function q(sql, params = []) {
  const { rows } = await pool().query(sql, params);
  return rows;
}
async function x(sql, params = []) {
  const { rows } = await pool().query(sql, params);
  return rows;
}

// ---------------------------------------------------------------- identity + validation
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEVID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function adminOk(ctx) {
  return !!ADMIN_TOKEN && String(ctx.req.headers['x-admin-token'] || '') === ADMIN_TOKEN;
}
/** Resolve the vault owner: admin may impersonate any device via ?device=; otherwise the caller's own device id. */
function deviceOf(ctx, { required = true } = {}) {
  if (adminOk(ctx)) {
    const d = String(ctx.url.searchParams.get('device') || ctx.body?.device || '');
    if (DEVID_RE.test(d)) return d;
    if (required) throw httpError(400, 'device_required', 'admin scope requires ?device= (the vault owner id)');
    return null;
  }
  const h = String(ctx.req.headers['x-device-id'] || ctx.body?.device || ctx.url.searchParams.get('device') || '');
  if (!DEVID_RE.test(h)) {
    if (required) throw httpError(401, 'device_required', 'send an x-device-id header (8-64 chars: A-Z a-z 0-9 _ -)');
    return null;
  }
  return h;
}
function assertDeviceOrAdmin(ctx) {
  if (!adminOk(ctx)) deviceOf(ctx); // must own a valid device scope
}

function vStr(v, name, { min = 1, max = 200, optional = false, def = '', pattern = null } = {}) {
  const raw = v === undefined || v === null ? '' : String(v).trim();
  if (!raw) {
    if (optional) return def;
    throw httpError(400, 'invalid_' + name, `${name} is required`);
  }
  if (raw.length < min || raw.length > max) throw httpError(400, 'invalid_' + name, `${name} must be ${min}-${max} characters`);
  if (pattern && !pattern.test(raw)) throw httpError(400, 'invalid_' + name, `${name} is invalid`);
  return raw;
}
function vEnum(v, name, values, { optional = false, def = values[0] } = {}) {
  if (v === undefined || v === null || v === '') {
    if (optional) return def;
    throw httpError(400, 'invalid_' + name, `${name} must be one of: ${values.join(', ')}`);
  }
  if (!values.includes(String(v))) throw httpError(400, 'invalid_' + name, `${name} must be one of: ${values.join(', ')}`);
  return String(v);
}
function vNum(v, name, { min, max, def, optional = false } = {}) {
  if (v === undefined || v === null || v === '') {
    if (optional) return def;
    throw httpError(400, 'invalid_' + name, `${name} is required`);
  }
  const n = Number(v);
  if (!Number.isFinite(n) || (min !== undefined && n < min) || (max !== undefined && n > max)) {
    throw httpError(400, 'invalid_' + name, `${name} must be a number${min !== undefined ? ` >= ${min}` : ''}${max !== undefined ? ` <= ${max}` : ''}`);
  }
  return n;
}
function vPairs(v, { optional = true } = {}) {
  if (v === undefined || v === null || (Array.isArray(v) && !v.length)) {
    if (optional) return ['EUR/USD'];
    throw httpError(400, 'invalid_pairs', 'pairs is required');
  }
  const list = (Array.isArray(v) ? v : String(v).split(',')).map((s) => String(s).trim().toUpperCase()).filter(Boolean);
  if (!list.length || list.length > 12) throw httpError(400, 'invalid_pairs', 'pairs must be 1-12 instruments');
  for (const p of list) if (!/^[A-Z0-9]{2,10}\/[A-Z0-9]{2,10}$|^[A-Z0-9]{2,12}$/.test(p)) throw httpError(400, 'invalid_pairs', `pair "${p}" is invalid (expected e.g. EUR/USD or XAUUSD)`);
  return list;
}
function vTags(v) {
  const list = (Array.isArray(v) ? v : String(v || '').split(',')).map((s) => String(s).trim()).filter(Boolean);
  if (list.length > 12) throw httpError(400, 'invalid_tags', 'max 12 tags');
  return list.map((t) => t.slice(0, 40));
}

const PLATFORMS = ['MT5', 'MT4', 'Python', 'cTrader', 'PineScript', 'Other'];
const STRATEGIES = ['Trend', 'Scalping', 'Breakout', 'Mean Reversion', 'Grid', 'News'];
const TIMEFRAMES = ['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1'];
const STATUSES = ['Active', 'Testing', 'Draft', 'Archived'];
const RISKS = ['Low', 'Medium', 'High'];

// File payload validation — content is text or a base64 data URL; stored verbatim.
const MAX_CONTENT = 3_000_000; // chars (~2.2MB binary after base64; Vercel body limit is 4.5MB)
function vFile(body, { required = true } = {}) {
  const content = body.content === undefined || body.content === null ? '' : String(body.content);
  if (!content) {
    if (required) throw httpError(400, 'file_required', 'content is required (source text or base64 data URL)');
    return null;
  }
  if (content.length > MAX_CONTENT) throw httpError(413, 'file_too_large', `file exceeds ${MAX_CONTENT} char storage limit`);
  const isBinary = content.startsWith('data:');
  let mime = 'text/plain';
  if (isBinary) {
    const m = content.match(/^data:([^;,]+)(;base64)?,/);
    mime = m ? m[1] : 'application/octet-stream';
    if (!m || !m[2]) throw httpError(400, 'invalid_content', 'binary content must be a base64 data URL');
  }
  return {
    filename: vStr(body.filename, 'filename', { min: 1, max: 200, pattern: /^[^\\/:*?"<>|]+[A-Za-z0-9._-]?$/ }),
    size: Number(body.size) > 0 ? Math.min(50_000_000, Math.round(Number(body.size))) : Buffer.byteLength(content, 'utf8'),
    mime: vStr(body.mime || mime, 'mime', { min: 3, max: 120 }),
    isBinary,
    content,
  };
}
function shaShort(buf) {
  const hex = crypto.createHash('sha256').update(buf).digest('hex');
  return `${hex.slice(0, 12)}...${hex.slice(-4)}`;
}
function botOut(row, { withContent = false } = {}) {
  const out = {
    id: row.id,
    device_id: row.device_id,
    name: row.name,
    version: row.version,
    platform: row.platform,
    strategy: row.strategy,
    pairs: row.pairs || [],
    timeframe: row.timeframe,
    status: row.status,
    risk: row.risk,
    starred: !!row.starred,
    tags: row.tags || [],
    notes: row.notes || '',
    filename: row.filename,
    size: row.size,
    mime: row.mime,
    isBinary: !!row.is_binary,
    hash: row.hash || '',
    metrics: row.metrics || { winRate: 0, profitFactor: 0, maxDrawdown: 0, netReturn: 0, trades: 0 },
    version_count: row.version_count != null ? Number(row.version_count) : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (withContent) out.content = row.content;
  return out;
}

async function logActivity(deviceId, icon, text, tag = 'Vault') {
  try {
    await x('INSERT INTO pipv_activity (device_id, icon, text, tag) VALUES ($1,$2,$3,$4)', [deviceId, String(icon).slice(0, 40), String(text).slice(0, 200), String(tag).slice(0, 40)]);
  } catch { /* non-fatal */ }
}

// ---------------------------------------------------------------- backtest engine
// Deterministic seeded RNG (mulberry32) — the same seed always reproduces the same run.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function simulateRun(p, rand) {
  const startBal = p.start_balance;
  let bal = startBal, peak = startBal, maxDd = 0, wins = 0, grossProfit = 0, grossLoss = 0;
  const equity = [Number(startBal.toFixed(2))];
  const drawdowns = [0];
  const returns = [];
  const trades = [];
  const startDate = Date.now() - p.trades * 1000 * 60 * 60 * 14;
  for (let i = 1; i <= p.trades; i++) {
    const isWin = rand() < p.win_rate;
    const riskAmt = bal * (p.risk_pct / 100);
    const slPips = 18 + Math.floor(rand() * 14);
    const lots = Math.max(0.01, Number((riskAmt / (slPips * 10)).toFixed(2)));
    const spreadCost = lots * p.spread_pips * 10;
    const pl = isWin ? riskAmt * p.rr - spreadCost : -riskAmt - spreadCost;
    const pips = isWin ? Number((slPips * p.rr - p.spread_pips).toFixed(1)) : Number((-slPips - p.spread_pips).toFixed(1));
    const prevBal = bal;
    bal = Math.max(0, bal + pl);
    returns.push(prevBal > 0 ? pl / prevBal : 0);
    if (pl >= 0) { wins++; grossProfit += pl; } else { grossLoss += Math.abs(pl); }
    if (bal > peak) peak = bal;
    const dd = peak > 0 ? ((peak - bal) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
    equity.push(Number(bal.toFixed(2)));
    drawdowns.push(Number((-dd).toFixed(2)));
    const d = new Date(startDate + i * 1000 * 60 * 60 * 14);
    trades.push({
      num: i,
      date: d.toISOString().slice(0, 10),
      type: rand() > 0.5 ? 'BUY' : 'SELL',
      pair: p.pair, lots, pips,
      pl: Number(pl.toFixed(2)),
      balance: Number(bal.toFixed(2)),
    });
  }
  const netProfit = bal - startBal;
  const meanR = returns.reduce((a, b) => a + b, 0) / (returns.length || 1);
  const stdR = Math.sqrt(returns.reduce((a, b) => a + (b - meanR) ** 2, 0) / (returns.length || 1)) || 0.0001;
  return {
    equity, drawdowns, trades,
    metrics: {
      netProfit: Number(netProfit.toFixed(2)),
      roi: Number(((netProfit / startBal) * 100).toFixed(2)),
      winRate: Number(((wins / p.trades) * 100).toFixed(1)),
      profitFactor: Number((grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 9.99 : 0).toFixed(2)),
      maxDrawdown: Number(maxDd.toFixed(1)),
      sharpe: Number(((meanR / stdR) * Math.sqrt(Math.min(252, p.trades))).toFixed(2)),
      trades: p.trades,
      finalBalance: Number(bal.toFixed(2)),
    },
  };
}

function normalizeBacktestParams(raw) {
  const pair = vStr(raw.pair, 'pair', { min: 3, max: 12, pattern: /^[A-Z0-9]{2,10}(\/[A-Z0-9]{2,10})?$/, optional: true, def: 'EUR/USD' });
  return {
    pair,
    timeframe: vEnum(raw.timeframe || raw.tf, 'timeframe', TIMEFRAMES, { optional: true, def: 'M15' }),
    start_balance: vNum(raw.start_balance ?? raw.startBal, 'start_balance', { min: 100, max: 10_000_000, optional: true, def: 10000 }),
    risk_pct: vNum(raw.risk_pct ?? raw.risk, 'risk_pct', { min: 0.1, max: 20, optional: true, def: 1.5 }),
    win_rate: vNum(raw.win_rate ?? raw.winRate, 'win_rate', { min: 10, max: 95, optional: true, def: 58 }) / 100,
    rr: vNum(raw.rr, 'rr', { min: 0.3, max: 10, optional: true, def: 1.8 }),
    spread_pips: vNum(raw.spread_pips ?? raw.spread, 'spread_pips', { min: 0, max: 20, optional: true, def: 0.8 }),
    trades: vNum(raw.trades, 'trades', { min: 20, max: 500, optional: true, def: 120 }),
    runs: vNum(raw.runs, 'runs', { min: 1, max: 50, optional: true, def: 1 }),
    seed: raw.seed === undefined || raw.seed === null || raw.seed === ''
      ? (Date.now() % 2147483647)
      : vNum(raw.seed, 'seed', { min: 0, max: 2147483647 }),
  };
}

export function monteCarlo(p) {
  const runs = [];
  for (let i = 0; i < p.runs; i++) {
    const rand = mulberry32((p.seed + i * 7919) >>> 0);
    runs.push(simulateRun(p, rand));
  }
  const primary = runs[0];
  const out = {
    params: { ...p, win_rate: Number((p.win_rate * 100).toFixed(1)) },
    source: 'Simulated',
    metrics: primary.metrics,
    equity: primary.equity,
    drawdowns: primary.drawdowns,
    trades: primary.trades,
  };
  if (p.runs > 1) {
    const finals = runs.map((r) => r.metrics.finalBalance).sort((a, b) => a - b);
    const at = (f) => Number(finals[Math.min(finals.length - 1, Math.floor(finals.length * f))].toFixed(2));
    const len = primary.equity.length;
    const bandOf = (f) => {
      const series = [];
      for (let i = 0; i < len; i++) {
        const vals = runs.map((r) => r.equity[i]).sort((a, b) => a - b);
        series.push(Number(vals[Math.min(vals.length - 1, Math.floor(vals.length * f))].toFixed(2)));
      }
      return series;
    };
    out.monte_carlo = {
      runs: p.runs,
      finals: { p5: at(0.05), p50: at(0.5), p95: at(0.95), median_roi: Number((((at(0.5) - p.start_balance) / p.start_balance) * 100).toFixed(2)) },
      bands: { p5: bandOf(0.05), p50: bandOf(0.5), p95: bandOf(0.95) },
      profitable_runs: runs.filter((r) => r.metrics.netProfit > 0).length,
    };
  }
  return out;
}

// CSV trade-log import (MT4/MT5/cTrader style rows) → real metrics.
export function parseTradeCsv(text, { startBalance = 10000, pair = 'EUR/USD', timeframe = 'M15' } = {}) {
  const lines = String(text || '').split(/\r?\n/).filter(Boolean).slice(0, 5000);
  let bal = startBalance, peak = startBalance, maxDd = 0, wins = 0, gp = 0, gl = 0;
  const equity = [Number(startBalance.toFixed(2))], drawdowns = [0], trades = [];
  for (const line of lines) {
    const cols = line.split(/[,;\t]/).map((c) => c.trim());
    const numericCols = cols.filter((c) => /^-?\d+(\.\d+)?$/.test(c.replace(/[$,\s]/g, '')));
    if (!numericCols.length) continue; // header or non-data row
    const pl = parseFloat(numericCols[numericCols.length - 1].replace(/[$,\s]/g, ''));
    if (!Number.isFinite(pl)) continue;
    bal += pl;
    if (pl >= 0) { wins++; gp += pl; } else { gl += Math.abs(pl); }
    if (bal > peak) peak = bal;
    const dd = peak > 0 ? ((peak - bal) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
    equity.push(Number(bal.toFixed(2)));
    drawdowns.push(Number((-dd).toFixed(2)));
    trades.push({
      num: trades.length + 1,
      date: cols[0] || `T${trades.length + 1}`,
      type: (cols.find((c) => /buy|sell/i.test(c)) || 'TRADE').toUpperCase(),
      pair, lots: 0.1, pips: 0,
      pl: Number(pl.toFixed(2)),
      balance: Number(bal.toFixed(2)),
    });
  }
  if (!trades.length) throw httpError(400, 'no_trades', 'no numeric trade P/L rows found in CSV');
  return {
    params: { pair, timeframe, start_balance: startBalance, trades: trades.length },
    source: 'CSV',
    metrics: {
      netProfit: Number((bal - startBalance).toFixed(2)),
      roi: Number((((bal - startBalance) / startBalance) * 100).toFixed(2)),
      winRate: Number(((wins / trades.length) * 100).toFixed(1)),
      profitFactor: Number((gl > 0 ? gp / gl : gp > 0 ? 9.99 : 0).toFixed(2)),
      maxDrawdown: Number(maxDd.toFixed(1)),
      sharpe: 0,
      trades: trades.length,
      finalBalance: Number(bal.toFixed(2)),
    },
    equity, drawdowns, trades,
  };
}

function backtestOut(row) {
  return {
    id: row.id,
    device_id: row.device_id,
    bot_id: row.bot_id,
    bot_name: row.bot_name,
    pair: row.pair,
    timeframe: row.timeframe,
    source: row.source,
    params: row.params || {},
    metrics: row.metrics || {},
    equity: row.equity || [],
    drawdowns: row.drawdowns || [],
    trades: row.trades || [],
    created_at: row.created_at,
  };
}

// ---------------------------------------------------------------- risk calculator (server-side, Nexus-callable)
export function calcRisk({ balance, risk_pct, stop_pips, pip_value }) {
  const bal = vNum(balance, 'balance', { min: 1, max: 1_000_000_000 });
  const pct = vNum(risk_pct, 'risk_pct', { min: 0.01, max: 100 });
  const sl = vNum(stop_pips, 'stop_pips', { min: 0.1, max: 5000 });
  const pv = vNum(pip_value, 'pip_value', { min: 0.01, max: 1000, optional: true, def: 10 });
  const riskAmt = bal * (pct / 100);
  const lots = riskAmt / (sl * pv);
  const units = Math.round(lots * 100000);
  const rrTable = [1.5, 2, 3, 5].map((r) => ({
    rr: r,
    target_pips: Number((sl * r).toFixed(1)),
    profit: Number((riskAmt * r).toFixed(2)),
    balance_if_win: Number((bal + riskAmt * r).toFixed(2)),
  }));
  return {
    inputs: { balance: bal, risk_pct: pct, stop_pips: sl, pip_value: pv },
    risk_amount: Number(riskAmt.toFixed(2)),
    lots: Number(lots.toFixed(2)),
    units,
    rr_table: rrTable,
  };
}

// ---------------------------------------------------------------- routes
const BOT_LIST_SELECT = `SELECT b.*, (SELECT count(*) FROM pipv_versions v WHERE v.bot_id = b.id) AS version_count
FROM pipv_bots b WHERE b.device_id = $1`;

const ROUTES = [
  // ---- health & discovery
  { method: 'GET', pattern: /^\/health$/, handler: async (ctx) => {
    let db = false, bots = null;
    try { const r = await q('SELECT count(*)::int AS n FROM pipv_bots'); db = true; bots = r[0].n; } catch { }
    ok(ctx, { ok: db, app: APP, version: VERSION, db, bots, admin: !!ADMIN_TOKEN, time: new Date().toISOString() });
  } },
  { method: 'GET', pattern: /^\/$/, handler: async (ctx) => {
    ok(ctx, {
      app: APP, version: VERSION, service: 'PipVault Studio — personal forex bot repository & testing lab',
      endpoints: ['/health', '/v1/stats', '/v1/bots', '/v1/bots/:id', '/v1/backtest', '/v1/backtests', '/v1/backtests/import', '/v1/risk', '/v1/activity', '/v1/presets', '/v1/export', '/v1/openapi.json', '/v1/llms.txt'],
      docs: '/v1/openapi.json',
      guide: '/v1/llms.txt',
    });
  } },
  { method: 'GET', pattern: /^\/v1\/openapi\.json$/, handler: async (ctx) => ok(ctx, openapiSpec()) },
  { method: 'GET', pattern: /^\/v1\/llms\.txt$/, handler: async (ctx) => llmsTxt(ctx) },

  // ---- stats (KPIs for overview)
  { method: 'GET', pattern: /^\/v1\/stats$/, handler: async (ctx) => {
    const d = deviceOf(ctx, { required: false });
    if (!d) return ok(ctx, { zero: true, totals: zeroTotals() });
    const totals = await statsFor(d);
    ok(ctx, totals, 15);
  } },

  // ---- admin: list every known vault (device discovery for the control plane)
  { method: 'GET', pattern: /^\/v1\/devices$/, handler: async (ctx) => {
    if (!adminOk(ctx)) throw httpError(401, 'admin_required', 'this endpoint requires the x-admin-token control-plane header');
    const rows = await q(`
      SELECT d.device_id,
             (SELECT count(*)::int FROM pipv_bots b WHERE b.device_id = d.device_id) AS bots,
             (SELECT count(*)::int FROM pipv_backtests t WHERE t.device_id = d.device_id) AS backtests,
             (SELECT count(*)::int FROM pipv_presets p WHERE p.device_id = d.device_id) AS presets,
             max(d.created_at) AS last_active
      FROM (SELECT device_id, created_at FROM pipv_activity
            UNION ALL SELECT device_id, created_at FROM pipv_bots
            UNION ALL SELECT device_id, created_at FROM pipv_backtests
            UNION ALL SELECT device_id, created_at FROM pipv_presets) d
      GROUP BY d.device_id ORDER BY last_active DESC LIMIT 200`);
    ok(ctx, { count: rows.length, devices: rows });
  } },

  // ---- bots
  { method: 'GET', pattern: /^\/v1\/bots$/, handler: async (ctx) => {
    const d = deviceOf(ctx);
    const rows = await q(`${BOT_LIST_SELECT} ORDER BY b.updated_at DESC`, [d]);
    ok(ctx, { count: rows.length, items: rows.map((r) => botOut(r)) });
  } },
  { method: 'GET', pattern: /^\/v1\/bots\/([0-9a-f-]{36})$/, handler: async (ctx) => {
    const d = deviceOf(ctx);
    const [bot] = await q(`${BOT_LIST_SELECT} AND b.id = $2 LIMIT 1`, [d, ctx.params[0]]);
    if (!bot) throw httpError(404, 'bot_not_found', 'no bot with that id in this vault');
    const versions = await q('SELECT id, version, filename, size, notes, is_binary, mime, created_at FROM pipv_versions WHERE bot_id = $1 ORDER BY created_at DESC', [bot.id]);
    const tests = await q('SELECT id, pair, timeframe, source, metrics, params, created_at FROM pipv_backtests WHERE bot_id = $1 ORDER BY created_at DESC LIMIT 20', [bot.id]);
    ok(ctx, { ...botOut(bot), versions: versions.map(vOut), testHistory: tests.map(tOut) });
  } },
  { method: 'POST', pattern: /^\/v1\/bots$/, handler: async (ctx) => {
    assertDeviceOrAdmin(ctx);
    const d = deviceOf(ctx);
    const b = ctx.body || {};
    const file = vFile(b);
    const [row] = await x(
      `INSERT INTO pipv_bots (device_id, name, version, platform, strategy, pairs, timeframe, status, risk, starred, tags, notes, filename, size, mime, is_binary, hash, content)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
      [d,
       vStr(b.name, 'name', { min: 2, max: 120 }),
       vStr(b.version || 'v1.0.0', 'version', { min: 1, max: 32, pattern: /^[A-Za-z0-9v.\- +#]{1,32}$/ }),
       vEnum(b.platform, 'platform', PLATFORMS, { optional: true, def: 'Other' }),
       vEnum(b.strategy, 'strategy', STRATEGIES, { optional: true, def: 'Trend' }),
       vPairs(b.pairs),
       vEnum(b.timeframe, 'timeframe', TIMEFRAMES, { optional: true, def: 'M15' }),
       vEnum(b.status, 'status', STATUSES, { optional: true, def: 'Testing' }),
       vEnum(b.risk, 'risk', RISKS, { optional: true, def: 'Medium' }),
       b.starred === true,
       vTags(b.tags),
       vStr(b.notes || '', 'notes', { min: 0, max: 4000, optional: true }),
       file.filename, file.size, file.mime, file.isBinary,
       shaShort(Buffer.from(file.content, 'utf8')),
       file.content]);
    const [vRow] = await x('INSERT INTO pipv_versions (bot_id, version, filename, size, notes, is_binary, mime, content) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
      [row.id, row.version, file.filename, file.size, vStr(b.notes || 'Initial upload', 'notes', { min: 0, max: 2000 }), file.isBinary, file.mime, file.content]);
    await logActivity(d, 'upload-cloud', `Uploaded ${row.name} (${row.version})`, 'Upload');
    json(ctx.res, 201, { ...botOut(row, { withContent: false }), versions: [vOut(vRow)] });
  } },
  { method: 'PATCH', pattern: /^\/v1\/bots\/([0-9a-f-]{36})$/, handler: async (ctx) => {
    assertDeviceOrAdmin(ctx);
    const d = deviceOf(ctx);
    const b = ctx.body || {};
    const [existing] = await q('SELECT * FROM pipv_bots WHERE id = $1 AND device_id = $2 LIMIT 1', [ctx.params[0], d]);
    if (!existing) throw httpError(404, 'bot_not_found', 'no bot with that id in this vault');
    const sets = [];
    const vals = [];
    const add = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };
    if (b.name !== undefined) add('name', vStr(b.name, 'name', { min: 2, max: 120 }));
    if (b.version !== undefined) add('version', vStr(b.version, 'version', { min: 1, max: 32, pattern: /^[A-Za-z0-9v.\- +#]{1,32}$/ }));
    if (b.platform !== undefined) add('platform', vEnum(b.platform, 'platform', PLATFORMS));
    if (b.strategy !== undefined) add('strategy', vEnum(b.strategy, 'strategy', STRATEGIES));
    if (b.pairs !== undefined) add('pairs', vPairs(b.pairs));
    if (b.timeframe !== undefined) add('timeframe', vEnum(b.timeframe, 'timeframe', TIMEFRAMES));
    if (b.status !== undefined) add('status', vEnum(b.status, 'status', STATUSES));
    if (b.risk !== undefined) add('risk', vEnum(b.risk, 'risk', RISKS));
    if (b.starred !== undefined) add('starred', b.starred === true);
    if (b.tags !== undefined) add('tags', vTags(b.tags));
    if (b.notes !== undefined) add('notes', vStr(b.notes, 'notes', { min: 0, max: 4000 }));
    if (b.metrics !== undefined) {
      const m = b.metrics || {};
      add('metrics', JSON.stringify({
        winRate: vNum(m.winRate, 'metrics.winRate', { min: 0, max: 100, optional: true, def: 0 }),
        profitFactor: vNum(m.profitFactor, 'metrics.profitFactor', { min: 0, max: 100, optional: true, def: 0 }),
        maxDrawdown: vNum(m.maxDrawdown, 'metrics.maxDrawdown', { min: 0, max: 100, optional: true, def: 0 }),
        netReturn: vNum(m.netReturn, 'metrics.netReturn', { min: -1000, max: 10000, optional: true, def: 0 }),
        trades: vNum(m.trades, 'metrics.trades', { min: 0, max: 100000, optional: true, def: 0 }),
      }));
    }
    if (!sets.length) throw httpError(400, 'nothing_to_update', 'provide at least one field to update');
    add('updated_at', new Date());
    const [row] = await x(`UPDATE pipv_bots SET ${sets.join(', ')} WHERE id = $${vals.length + 1} RETURNING *`, [...vals, existing.id]);
    await logActivity(d, 'pen-line', `Updated ${row.name} (${row.version})`, 'Update');
    ok(ctx, botOut(row));
  } },
  { method: 'DELETE', pattern: /^\/v1\/bots\/([0-9a-f-]{36})$/, handler: async (ctx) => {
    assertDeviceOrAdmin(ctx);
    const d = deviceOf(ctx);
    const [row] = await x('DELETE FROM pipv_bots WHERE id = $1 AND device_id = $2 RETURNING name, version', [ctx.params[0], d]);
    if (!row) throw httpError(404, 'bot_not_found', 'no bot with that id in this vault');
    await logActivity(d, 'trash-2', `Deleted ${row.name} (${row.version})`, 'Delete');
    ok(ctx, { ok: true, deleted: row.name });
  } },

  // ---- versions
  { method: 'POST', pattern: /^\/v1\/bots\/([0-9a-f-]{36})\/versions$/, handler: async (ctx) => {
    assertDeviceOrAdmin(ctx);
    const d = deviceOf(ctx);
    const b = ctx.body || {};
    const [bot] = await q('SELECT * FROM pipv_bots WHERE id = $1 AND device_id = $2 LIMIT 1', [ctx.params[0], d]);
    if (!bot) throw httpError(404, 'bot_not_found', 'no bot with that id in this vault');
    const file = vFile(b);
    const [vRow] = await x('INSERT INTO pipv_versions (bot_id, version, filename, size, notes, is_binary, mime, content) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
      [bot.id,
       vStr(b.version || bot.version, 'version', { min: 1, max: 32, pattern: /^[A-Za-z0-9v.\- +#]{1,32}$/ }),
       file.filename, file.size, vStr(b.notes || 'Version update', 'notes', { min: 0, max: 2000 }), file.isBinary, file.mime, file.content]);
    const [row] = await x(`UPDATE pipv_bots SET version=$1, filename=$2, size=$3, mime=$4, is_binary=$5, hash=$6, content=$7, notes=COALESCE(NULLIF($8,''), notes), updated_at=now() WHERE id=$9 RETURNING *`,
      [vRow.version, file.filename, file.size, file.mime, file.isBinary, shaShort(Buffer.from(file.content, 'utf8')), file.content, String(b.notes || '').slice(0, 4000), bot.id]);
    await logActivity(d, 'git-commit', `Updated ${bot.name} to ${vRow.version}`, 'Version');
    json(ctx.res, 201, { ...botOut(row), new_version: vOut(vRow) });
  } },
  { method: 'GET', pattern: /^\/v1\/bots\/([0-9a-f-]{36})\/download$/, handler: async (ctx) => downloadBotFile(ctx, ctx.params[0], null) },
  { method: 'GET', pattern: /^\/v1\/bots\/([0-9a-f-]{36})\/versions\/([0-9a-f-]{36})\/download$/, handler: async (ctx) => downloadBotFile(ctx, ctx.params[0], ctx.params[1]) },

  // ---- backtests
  { method: 'POST', pattern: /^\/v1\/backtest$/, handler: async (ctx) => {
    assertDeviceOrAdmin(ctx);
    const isAdmin = adminOk(ctx);
    // ad-hoc run: admin with no ?device= → compute but do not persist
    const d = isAdmin ? deviceOf(ctx, { required: false }) : deviceOf(ctx);
    const b = ctx.body || {};
    const p = normalizeBacktestParams(b);
    let botId = null, botName = 'Custom';
    if (b.bot_id) {
      if (!UUID_RE.test(String(b.bot_id))) throw httpError(400, 'invalid_bot_id', 'bot_id must be a uuid');
      const [bot] = isAdmin
        ? await q('SELECT id, name, version FROM pipv_bots WHERE id = $1 LIMIT 1', [b.bot_id])
        : await q('SELECT id, name, version FROM pipv_bots WHERE id = $1 AND device_id = $2 LIMIT 1', [b.bot_id, d]);
      if (!bot) throw httpError(404, 'bot_not_found', 'no bot with that id in this vault');
      botId = bot.id; botName = `${bot.name}`;
    }
    const result = monteCarlo(p);
    const attach = b.attach_to_bot === true && botId;
    let saved = null;
    if (b.save !== false && d) {
      const [row] = await x(
        `INSERT INTO pipv_backtests (device_id, bot_id, bot_name, pair, timeframe, source, start_balance, params, metrics, equity, drawdowns, trades)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [d, botId, botName, p.pair, p.timeframe, result.source, p.start_balance,
         JSON.stringify(result.params), JSON.stringify(result.metrics),
         JSON.stringify(result.equity), JSON.stringify(result.drawdowns), JSON.stringify(result.trades.slice(0, 500))]);
      saved = backtestOut(row);
    }
    if (attach) {
      await x('UPDATE pipv_bots SET metrics=$1, updated_at=now() WHERE id=$2', [JSON.stringify({
        winRate: result.metrics.winRate, profitFactor: result.metrics.profitFactor,
        maxDrawdown: result.metrics.maxDrawdown, netReturn: result.metrics.roi, trades: result.metrics.trades,
      }), botId]);
    }
    if (d) await logActivity(d, 'flask-conical', `Ran ${result.source === 'CSV' ? 'CSV' : 'simulated'} backtest — ${p.pair} ${p.timeframe} (${result.metrics.trades} trades, PF ${result.metrics.profitFactor})`, 'Test');
    ok(ctx, { ...result, bot_id: botId, bot_name: botName, saved });
  } },
  { method: 'POST', pattern: /^\/v1\/backtests\/import$/, handler: async (ctx) => {
    assertDeviceOrAdmin(ctx);
    const isAdmin = adminOk(ctx);
    const d = isAdmin ? deviceOf(ctx, { required: false }) : deviceOf(ctx);
    const b = ctx.body || {};
    const csv = vStr(b.csv, 'csv', { min: 10, max: 1_000_000 });
    const result = parseTradeCsv(csv, {
      startBalance: vNum(b.start_balance ?? b.startBal, 'start_balance', { min: 100, max: 10_000_000, optional: true, def: 10000 }),
      pair: vStr(b.pair, 'pair', { min: 3, max: 12, pattern: /^[A-Z0-9]{2,10}(\/[A-Z0-9]{2,10})?$/, optional: true, def: 'EUR/USD' }),
      timeframe: vEnum(b.timeframe || b.tf, 'timeframe', TIMEFRAMES, { optional: true, def: 'M15' }),
    });
    result.source = b.filename ? `CSV: ${String(b.filename).slice(0, 80)}` : 'CSV';
    let botId = null, botName = String(b.filename || 'Imported CSV').slice(0, 120);
    if (b.bot_id && UUID_RE.test(String(b.bot_id))) {
      const [bot] = isAdmin
        ? await q('SELECT id, name FROM pipv_bots WHERE id = $1 LIMIT 1', [b.bot_id])
        : await q('SELECT id, name FROM pipv_bots WHERE id = $1 AND device_id = $2 LIMIT 1', [b.bot_id, d]);
      if (bot) { botId = bot.id; botName = bot.name; }
    }
    let saved = null;
    if (b.save !== false && d) {
      const [row] = await x(
        `INSERT INTO pipv_backtests (device_id, bot_id, bot_name, pair, timeframe, source, start_balance, params, metrics, equity, drawdowns, trades)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [d, botId, botName, result.params.pair, result.params.timeframe, result.source, result.params.start_balance,
         JSON.stringify(result.params), JSON.stringify(result.metrics),
         JSON.stringify(result.equity), JSON.stringify(result.drawdowns), JSON.stringify(result.trades.slice(0, 500))]);
      saved = backtestOut(row);
    }
    if (b.attach_to_bot === true && botId) {
      await x('UPDATE pipv_bots SET metrics=$1, updated_at=now() WHERE id=$2', [JSON.stringify({
        winRate: result.metrics.winRate, profitFactor: result.metrics.profitFactor,
        maxDrawdown: result.metrics.maxDrawdown, netReturn: result.metrics.roi, trades: result.metrics.trades,
      }), botId]);
    }
    if (d) await logActivity(d, 'file-spreadsheet', `Imported ${result.metrics.trades} real trades from CSV`, 'Import');
    ok(ctx, { ...result, bot_id: botId, bot_name: botName, saved });
  } },
  { method: 'GET', pattern: /^\/v1\/backtests$/, handler: async (ctx) => {
    const d = deviceOf(ctx);
    const limit = Math.min(100, Math.max(1, parseInt(ctx.url.searchParams.get('limit') || '20', 10) || 20));
    const botId = ctx.url.searchParams.get('bot');
    if (botId) {
      if (!UUID_RE.test(botId)) throw httpError(400, 'invalid_bot', 'bot must be a uuid');
      const rows = await q('SELECT * FROM pipv_backtests WHERE device_id=$1 AND bot_id=$2 ORDER BY created_at DESC LIMIT $3', [d, botId, limit]);
      return ok(ctx, { count: rows.length, items: rows.map(backtestOut) });
    }
    const rows = await q('SELECT * FROM pipv_backtests WHERE device_id=$1 ORDER BY created_at DESC LIMIT $2', [d, limit]);
    ok(ctx, { count: rows.length, items: rows.map(backtestOut) });
  } },
  { method: 'GET', pattern: /^\/v1\/backtests\/latest$/, handler: async (ctx) => {
    const d = deviceOf(ctx);
    const bots = String(ctx.url.searchParams.get('bots') || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!bots.length) throw httpError(400, 'bots_required', 'pass ?bots=id1,id2 (up to 4)');
    if (bots.length > 4) throw httpError(400, 'too_many_bots', 'max 4 bots per comparison');
    for (const id of bots) if (!UUID_RE.test(id)) throw httpError(400, 'invalid_bot', `bot id "${id}" is not a uuid`);
    const rows = await q(
      `SELECT DISTINCT ON (bot_id) * FROM pipv_backtests
       WHERE device_id=$1 AND bot_id = ANY($2::uuid[]) ORDER BY bot_id, created_at DESC`, [d, bots]);
    ok(ctx, { count: rows.length, items: rows.map(backtestOut) });
  } },
  { method: 'GET', pattern: /^\/v1\/backtests\/([0-9a-f-]{36})$/, handler: async (ctx) => {
    const d = deviceOf(ctx);
    const [row] = await q('SELECT * FROM pipv_backtests WHERE device_id=$1 AND id=$2 LIMIT 1', [d, ctx.params[0]]);
    if (!row) throw httpError(404, 'backtest_not_found', 'no backtest with that id in this vault');
    ok(ctx, backtestOut(row));
  } },
  { method: 'DELETE', pattern: /^\/v1\/backtests\/([0-9a-f-]{36})$/, handler: async (ctx) => {
    assertDeviceOrAdmin(ctx);
    const d = deviceOf(ctx);
    const [row] = await x('DELETE FROM pipv_backtests WHERE device_id=$1 AND id=$2 RETURNING id', [d, ctx.params[0]]);
    if (!row) throw httpError(404, 'backtest_not_found', 'no backtest with that id in this vault');
    ok(ctx, { ok: true });
  } },

  // ---- risk calculator
  { method: 'POST', pattern: /^\/v1\/risk$/, handler: async (ctx) => ok(ctx, calcRisk(ctx.body || {})) },

  // ---- activity
  { method: 'GET', pattern: /^\/v1\/activity$/, handler: async (ctx) => {
    const d = deviceOf(ctx, { required: false });
    if (!d) return ok(ctx, { count: 0, items: [] });
    const limit = Math.min(100, Math.max(1, parseInt(ctx.url.searchParams.get('limit') || '25', 10) || 25));
    const rows = await q('SELECT id, icon, text, tag, created_at FROM pipv_activity WHERE device_id=$1 ORDER BY id DESC LIMIT $2', [d, limit]);
    ok(ctx, { count: rows.length, items: rows.map((r) => ({ id: r.id, icon: r.icon, text: r.text, tag: r.tag, time: r.created_at })) });
  } },

  // ---- presets
  { method: 'GET', pattern: /^\/v1\/presets$/, handler: async (ctx) => {
    const d = deviceOf(ctx);
    const rows = await q('SELECT p.*, b.name AS bot_name_live FROM pipv_presets p LEFT JOIN pipv_bots b ON b.id = p.bot_id WHERE p.device_id=$1 ORDER BY p.created_at DESC', [d]);
    ok(ctx, { count: rows.length, items: rows.map((r) => ({
      id: r.id, name: r.name, bot_id: r.bot_id, bot_name: r.bot_name || r.bot_name_live || 'General', content: r.content, created_at: r.created_at,
    })) });
  } },
  { method: 'POST', pattern: /^\/v1\/presets$/, handler: async (ctx) => {
    assertDeviceOrAdmin(ctx);
    const d = deviceOf(ctx);
    const b = ctx.body || {};
    let botId = null, botName = 'General';
    if (b.bot_id) {
      if (!UUID_RE.test(String(b.bot_id))) throw httpError(400, 'invalid_bot_id', 'bot_id must be a uuid');
      const [bot] = await q('SELECT id, name FROM pipv_bots WHERE id=$1 AND device_id=$2 LIMIT 1', [b.bot_id, d]);
      if (!bot) throw httpError(404, 'bot_not_found', 'no bot with that id in this vault');
      botId = bot.id; botName = bot.name;
    }
    const [row] = await x('INSERT INTO pipv_presets (device_id, name, bot_id, bot_name, content) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [d, vStr(b.name, 'name', { min: 2, max: 120 }), botId, botName, vStr(b.content || '', 'content', { min: 0, max: 20000 })]);
    await logActivity(d, 'sliders-horizontal', `Saved preset "${row.name}"`, 'Preset');
    json(ctx.res, 201, { id: row.id, name: row.name, bot_id: row.bot_id, bot_name: row.bot_name, content: row.content, created_at: row.created_at });
  } },
  { method: 'DELETE', pattern: /^\/v1\/presets\/([0-9a-f-]{36})$/, handler: async (ctx) => {
    assertDeviceOrAdmin(ctx);
    const d = deviceOf(ctx);
    const [row] = await x('DELETE FROM pipv_presets WHERE device_id=$1 AND id=$2 RETURNING name', [d, ctx.params[0]]);
    if (!row) throw httpError(404, 'preset_not_found', 'no preset with that id in this vault');
    ok(ctx, { ok: true, deleted: row.name });
  } },

  // ---- backup / restore / wipe
  { method: 'GET', pattern: /^\/v1\/export$/, handler: async (ctx) => {
    const d = deviceOf(ctx);
    const bots = await q('SELECT * FROM pipv_bots WHERE device_id=$1 ORDER BY created_at', [d]);
    const versions = bots.length ? await q('SELECT v.* FROM pipv_versions v JOIN pipv_bots b ON b.id=v.bot_id WHERE b.device_id=$1 ORDER BY v.created_at', [d]) : [];
    const presets = await q('SELECT * FROM pipv_presets WHERE device_id=$1 ORDER BY created_at', [d]);
    const backtests = await q('SELECT * FROM pipv_backtests WHERE device_id=$1 ORDER BY created_at', [d]);
    const activity = await q('SELECT icon, text, tag, created_at FROM pipv_activity WHERE device_id=$1 ORDER BY id DESC LIMIT 200', [d]);
    ok(ctx, {
      format: 'pipvault-backup', version: 1, app: APP, exported_at: new Date().toISOString(), device_id: d,
      bots: bots.map((b) => botOut(b, { withContent: true })),
      versions: versions.map(vOut),
      presets: presets.map((p) => ({ name: p.name, bot_name: p.bot_name, content: p.content, created_at: p.created_at })),
      backtests: backtests.map(backtestOut),
      activity: activity.map((a) => ({ icon: a.icon, text: a.text, tag: a.tag, time: a.created_at })),
    });
  } },
  { method: 'POST', pattern: /^\/v1\/restore$/, handler: async (ctx) => {
    assertDeviceOrAdmin(ctx);
    const d = deviceOf(ctx);
    const b = ctx.body || {};
    const backup = b.backup || b;
    if (!Array.isArray(backup.bots)) throw httpError(400, 'invalid_backup', 'backup must contain a bots array (export format)');
    let restored = 0, versionRows = 0;
    for (const bot of backup.bots.slice(0, 500)) {
      const file = vFile(bot, { required: false });
      const [row] = await x(
        `INSERT INTO pipv_bots (device_id, name, version, platform, strategy, pairs, timeframe, status, risk, starred, tags, notes, filename, size, mime, is_binary, hash, content, metrics)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
        [d,
         vStr(bot.name, 'name', { min: 2, max: 120 }),
         vStr(bot.version || 'v1.0.0', 'version', { min: 1, max: 32, pattern: /^[A-Za-z0-9v.\- +#]{1,32}$/ }),
         vEnum(bot.platform, 'platform', PLATFORMS, { optional: true, def: 'Other' }),
         vEnum(bot.strategy, 'strategy', STRATEGIES, { optional: true, def: 'Trend' }),
         vPairs(bot.pairs),
         vEnum(bot.timeframe, 'timeframe', TIMEFRAMES, { optional: true, def: 'M15' }),
         vEnum(bot.status, 'status', STATUSES, { optional: true, def: 'Draft' }),
         vEnum(bot.risk, 'risk', RISKS, { optional: true, def: 'Medium' }),
         bot.starred === true, vTags(bot.tags),
         vStr(bot.notes || '', 'notes', { min: 0, max: 4000, optional: true }),
         file.filename, file.size, file.mime, file.isBinary,
         shaShort(Buffer.from(file.content, 'utf8')), file.content,
         JSON.stringify(bot.metrics || { winRate: 0, profitFactor: 0, maxDrawdown: 0, netReturn: 0, trades: 0 })]);
      restored++;
      if (file) {
        await x('INSERT INTO pipv_versions (bot_id, version, filename, size, notes, is_binary, mime, content) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
          [row.id, row.version, file.filename, file.size, 'Restored from backup', file.isBinary, file.mime, file.content]);
        versionRows++;
      }
    }
    for (const p of (Array.isArray(backup.presets) ? backup.presets : []).slice(0, 500)) {
      if (!p || !p.name) continue;
      await x('INSERT INTO pipv_presets (device_id, name, bot_id, bot_name, content) VALUES ($1,$2,NULL,$3,$4)',
        [d, vStr(p.name, 'name', { min: 2, max: 120 }), vStr(p.bot_name || 'General', 'bot_name', { min: 1, max: 120 }), vStr(p.content || '', 'content', { min: 0, max: 20000 })]);
    }
    if (restored) await logActivity(d, 'archive-restore', `Restored ${restored} bots from backup`, 'Backup');
    json(ctx.res, 200, { ok: true, bots_restored: restored, versions_restored: versionRows });
  } },
  { method: 'DELETE', pattern: /^\/v1\/vault$/, handler: async (ctx) => {
    assertDeviceOrAdmin(ctx);
    const d = deviceOf(ctx);
    const [row] = await q('SELECT count(*)::int AS n FROM pipv_bots WHERE device_id=$1', [d]);
    await x('DELETE FROM pipv_bots WHERE device_id=$1', [d]);
    await x('DELETE FROM pipv_presets WHERE device_id=$1', [d]);
    await x('DELETE FROM pipv_backtests WHERE device_id=$1', [d]);
    await x('DELETE FROM pipv_activity WHERE device_id=$1', [d]);
    await logActivity(d, 'alert-triangle', 'Vault wiped (all bots, presets, tests deleted)', 'Danger');
    ok(ctx, { ok: true, deleted_bots: row ? row.n : 0 });
  } },

  // ---- contact form (shared pattern with the rest of the fleet)
  { method: 'POST', pattern: /^\/contact$/, handler: async (ctx) => {
    const b = ctx.body || {};
    if (b.company) return ok(ctx, { ok: true }); // honeypot
    const name = String(b.name || '').trim().slice(0, 120);
    const email = String(b.email || '').trim().slice(0, 200);
    const subject = String(b.subject || '').trim().slice(0, 200);
    const message = String(b.message || '').trim().slice(0, 4000);
    if (name.length < 2) return json(ctx.res, 400, { ok: false, error: 'Please tell us your name.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(ctx.res, 400, { ok: false, error: 'Enter a valid email address.' });
    if (message.length < 10) return json(ctx.res, 400, { ok: false, error: 'Please write a short message (10+ characters).' });
    try {
      await x('INSERT INTO contact_messages (app, name, email, subject, message) VALUES ($1,$2,$3,$4,$5)', [APP, name, email, subject, message]);
      ok(ctx, { ok: true });
    } catch {
      json(ctx.res, 500, { ok: false, error: 'Could not send your message right now — please email us directly.' });
    }
  } },
];

// ---------------------------------------------------------------- download helper
async function downloadBotFile(ctx, botId, versionId) {
  const d = deviceOf(ctx);
  let row;
  if (versionId) {
    const [bot] = await q('SELECT id FROM pipv_bots WHERE id=$1 AND device_id=$2 LIMIT 1', [botId, d]);
    if (!bot) throw httpError(404, 'bot_not_found', 'no bot with that id in this vault');
    [row] = await q('SELECT * FROM pipv_versions WHERE id=$1 AND bot_id=$2 LIMIT 1', [versionId, botId]);
    if (!row) throw httpError(404, 'version_not_found', 'no version with that id');
  } else {
    [row] = await q('SELECT * FROM pipv_bots WHERE id=$1 AND device_id=$2 LIMIT 1', [botId, d]);
    if (!row) throw httpError(404, 'bot_not_found', 'no bot with that id in this vault');
    row.version = row.version;
  }
  const content = row.content || '';
  const isBinary = !!row.is_binary;
  const safeName = String(row.filename || 'bot.txt').replace(/[\r\n"\\]/g, '_');
  let buf, mime = row.mime || 'text/plain';
  if (isBinary) {
    const parts = content.split(',');
    buf = Buffer.from(parts[1] || '', 'base64');
  } else {
    buf = Buffer.from(content, 'utf8');
  }
  await logActivity(d, 'download', `Downloaded ${row.filename}${versionId ? ` (${row.version})` : ''}`, 'Download');
  ctx.res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': buf.length,
    'Content-Disposition': `attachment; filename="${safeName}"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  ctx.res.end(buf);
}

// ---------------------------------------------------------------- stats aggregation
function zeroTotals() {
  return {
    total_bots: 0, total_versions: 0, active_bots: 0, testing_bots: 0,
    avg_win_rate: 0, best_profit_factor: 0, best_bot: null,
    platform_counts: {}, tested_bots: 0, storage_bytes: 0, saved_backtests: 0,
  };
}
async function statsFor(d) {
  const [bots, versions, tests, storage] = await Promise.all([
    q('SELECT id, name, version, status, platform, metrics, starred, size FROM pipv_bots WHERE device_id=$1', [d]),
    q('SELECT count(*)::int AS n FROM pipv_versions v JOIN pipv_bots b ON b.id=v.bot_id WHERE b.device_id=$1', [d]),
    q('SELECT count(*)::int AS n FROM pipv_backtests WHERE device_id=$1', [d]),
    q('SELECT COALESCE(sum(size),0)::bigint AS n FROM pipv_bots WHERE device_id=$1', [d]),
  ]);
  const platform_counts = {};
  let active = 0, testing = 0, tested = 0, wrSum = 0, best = null;
  for (const b of bots) {
    platform_counts[b.platform] = (platform_counts[b.platform] || 0) + 1;
    if (b.status === 'Active') active++;
    if (b.status === 'Testing') testing++;
    const m = b.metrics || {};
    if (m.winRate > 0) { tested++; wrSum += Number(m.winRate); }
    if (m.profitFactor > 0 && (!best || Number(m.profitFactor) > Number(best.pf))) best = { id: b.id, name: b.name, version: b.version, pf: m.profitFactor };
  }
  return {
    total_bots: bots.length,
    total_versions: versions[0] ? Number(versions[0].n) : 0,
    active_bots: active,
    testing_bots: testing,
    tested_bots: tested,
    avg_win_rate: tested ? Number((wrSum / tested).toFixed(1)) : 0,
    best_profit_factor: best ? Number(best.pf) : 0,
    best_bot: best ? { id: best.id, name: best.name, version: best.version } : null,
    platform_counts,
    saved_backtests: tests[0] ? Number(tests[0].n) : 0,
    storage_bytes: storage[0] ? Number(storage[0].n) : 0,
  };
}

function vOut(v) {
  return { id: v.id, version: v.version, filename: v.filename, size: v.size, notes: v.notes || '', is_binary: !!v.is_binary, mime: v.mime, date: v.created_at };
}
function tOut(t) {
  return {
    id: t.id, pair: t.pair, tf: t.timeframe, source: t.source,
    date: t.created_at, metrics: t.metrics || {},
    roi: Number((t.metrics || {}).roi ?? (t.metrics || {}).netReturn ?? 0),
    winRate: Number((t.metrics || {}).winRate ?? 0),
    pf: Number((t.metrics || {}).profitFactor ?? 0),
    dd: Number((t.metrics || {}).maxDrawdown ?? 0),
    profit: Number((t.metrics || {}).netProfit ?? 0),
    trades: Number((t.metrics || {}).trades ?? 0),
    params: t.params || {},
  };
}

// ---------------------------------------------------------------- discovery docs
function openapiSpec() {
  const P = (props, required) => ({ type: 'object', properties: props, ...(required ? { required } : {}) });
  return {
    openapi: '3.1.0',
    info: { title: 'PipVault Studio API', version: VERSION, description: 'Personal forex bot repository & testing lab. Vault data is scoped to the x-device-id header; the owner control plane (Nexus) authenticates with x-admin-token and can act on any device via ?device=.' },
    servers: [{ url: '/api' }],
    components: {
      securitySchemes: {
        deviceId: { type: 'apiKey', in: 'header', name: 'x-device-id', description: 'browser-generated vault owner id (8-64 chars)' },
        adminToken: { type: 'apiKey', in: 'header', name: 'x-admin-token', description: 'owner control-plane token (full access)' },
      },
    },
    paths: {
      '/health': { get: { summary: 'Backend health + bot count', responses: { 200: { description: 'ok' } } } },
      '/v1/stats': { get: { summary: 'Vault KPIs (totals, platform mix, best PF)', responses: { 200: { description: 'ok' } } } },
      '/v1/bots': {
        get: { summary: 'List bots in the vault (metadata only, no file content)', responses: { 200: { description: 'ok' } } },
        post: {
          summary: 'Create a bot (uploads the file: source text or base64 data URL)',
          requestBody: { required: true, content: { 'application/json': { schema: P({
            name: { type: 'string' }, version: { type: 'string' }, platform: { type: 'string', enum: PLATFORMS },
            strategy: { type: 'string', enum: STRATEGIES }, pairs: { type: 'array', items: { type: 'string' } },
            timeframe: { type: 'string', enum: TIMEFRAMES }, status: { type: 'string', enum: STATUSES }, risk: { type: 'string', enum: RISKS },
            tags: { type: 'array', items: { type: 'string' } }, notes: { type: 'string' },
            filename: { type: 'string' }, content: { type: 'string', description: 'source code text, or data:…;base64,… for binaries' }, size: { type: 'number' }, mime: { type: 'string' },
          }, ['name', 'filename', 'content']) } } },
          responses: { 201: { description: 'created' }, 400: { description: 'validation error' } },
        } },
      '/v1/bots/{id}': {
        get: { summary: 'Bot detail + version archive + test history', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { 200: { description: 'ok' } } },
        patch: { summary: 'Update bot metadata (name, status, star, metrics, …)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { 200: { description: 'ok' } } },
        delete: { summary: 'Delete bot + its versions', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { 200: { description: 'ok' } } },
      },
      '/v1/bots/{id}/versions': { post: { summary: 'Add a new version of the bot (updates current file)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { 201: { description: 'ok' } } } },
      '/v1/bots/{id}/download': { get: { summary: 'Download the bot current file', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { 200: { description: 'file bytes' } } } },
      '/v1/bots/{id}/versions/{vid}/download': { get: { summary: 'Download an archived version file', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }, { name: 'vid', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { 200: { description: 'file bytes' } } } },
      '/v1/backtest': { post: { summary: 'Run a deterministic Monte-Carlo backtest simulation (seeded, optional multi-run bands) and save it', responses: { 200: { description: 'ok' } } } },
      '/v1/backtests': { get: { summary: 'Saved backtest history (optionally per bot)', responses: { 200: { description: 'ok' } } } },
      '/v1/backtests/latest': { get: { summary: 'Latest saved backtest per bot (for comparisons)', parameters: [{ name: 'bots', in: 'query', required: true, schema: { type: 'string', description: 'comma-separated bot ids (max 4)' } }], responses: { 200: { description: 'ok' } } } },
      '/v1/backtests/import': { post: { summary: 'Import a real MT4/MT5/cTrader CSV trade log and compute metrics', responses: { 200: { description: 'ok' } } } },
      '/v1/risk': { post: { summary: 'Position size calculator (lots, risk amount, R:R table)', responses: { 200: { description: 'ok' } } } },
      '/v1/activity': { get: { summary: 'Recent vault actions', responses: { 200: { description: 'ok' } } } },
      '/v1/presets': {
        get: { summary: 'List .set presets', responses: { 200: { description: 'ok' } } },
        post: { summary: 'Create a preset', responses: { 201: { description: 'ok' } } },
      },
      '/v1/presets/{id}': { delete: { summary: 'Delete a preset', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { 200: { description: 'ok' } } } },
      '/v1/export': { get: { summary: 'Full vault backup JSON', responses: { 200: { description: 'backup document' } } } },
      '/v1/restore': { post: { summary: 'Restore bots/presets from a backup JSON', responses: { 200: { description: 'ok' } } } },
      '/v1/vault': { delete: { summary: 'Wipe the whole vault (danger zone)', responses: { 200: { description: 'ok' } } } },
    },
  };
}
function llmsTxt(ctx) {
  const base = `https://${ctx.req.headers.host || 'pipvault-studio.vercel.app'}`;
  const body = `# PipVault Studio API

Personal forex bot repository & testing lab. Vault data is scoped per device id (x-device-id header, 8-64 chars A-Za-z0-9_-). The owner control plane (Nexus Terminal) sends x-admin-token instead and targets any vault via ?device=.

## Endpoints
- GET  ${base}/api/health — backend health
- GET  ${base}/api/v1/stats — vault KPIs
- GET  ${base}/api/v1/bots — list bots (metadata only)
- POST ${base}/api/v1/bots — create bot {name, version, platform, strategy, pairs[], timeframe, status, risk, tags[], notes, filename, content}
- GET  ${base}/api/v1/bots/{id} — bot detail + versions + test history
- PATCH ${base}/api/v1/bots/{id} — update metadata / star / metrics
- DELETE ${base}/api/v1/bots/{id} — delete bot
- POST ${base}/api/v1/bots/{id}/versions — add version {version, filename, content, notes}
- GET  ${base}/api/v1/bots/{id}/download — current file
- GET  ${base}/api/v1/bots/{id}/versions/{vid}/download — archived version file
- POST ${base}/api/v1/backtest — run simulation {bot_id?, pair, timeframe, start_balance, risk_pct, win_rate, rr, spread_pips, trades, runs, seed, save?, attach_to_bot?}
- POST ${base}/api/v1/backtests/import — {csv, start_balance?, pair?, timeframe?, bot_id?, save?, attach_to_bot?}
- GET  ${base}/api/v1/backtests?limit=20&bot={id} — history
- GET  ${base}/api/v1/backtests/latest?bots=id1,id2 — latest run per bot (max 4)
- GET  ${base}/api/v1/backtests/{id} — one saved run
- POST ${base}/api/v1/risk — {balance, risk_pct, stop_pips, pip_value?} → lots + R:R table
- GET  ${base}/api/v1/activity?limit=25
- GET/POST ${base}/api/v1/presets, DELETE ${base}/api/v1/presets/{id}
- GET  ${base}/api/v1/export — full backup JSON
- POST ${base}/api/v1/restore — {backup:{bots:[…],presets:[…]}}
- DELETE ${base}/api/v1/vault — wipe vault
- GET  ${base}/api/v1/openapi.json — OpenAPI 3.1

## Notes
- Simulations are deterministic per (seed): the same seed always reproduces the same run.
- File content: source text, or data:…;base64,… for compiled binaries. Max ~3MB.
- All writes require the vault device scope or the admin token.
`;
  ctx.res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, s-maxage=3600' });
  ctx.res.end(body);
}
