// tests/api.test.mjs — PipVault Studio backend tests (mocked pg, no network)
process.env.SUPABASE_DB_URL = 'postgresql://test:test@test.db:5432/postgres';
process.env.APP_NAME = 'pipvault-test';
process.env.ADMIN_TOKEN = 'adm-test-token';

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

// ---- fake pg pool ----
function makeFakePool() {
  const pool = new EventEmitter();
  pool.calls = [];
  pool.rows = [];
  pool.next = null; // (index, {sql, params}) => {rows}
  pool.query = async (sql, params = []) => {
    pool.calls.push({ sql, params });
    if (typeof pool.next === 'function') return pool.next(pool.calls.length - 1, { sql, params });
    return { rows: typeof pool.rows === 'function' ? pool.rows(sql, params) : pool.rows };
  };
  return pool;
}

const fakes = [];
function usePool(fake) { fakes.push(fake); fn.__setPoolForTests(fake); }

// ---- request/response harness ----
function mockReq(method, url, { headers = {}, body } = {}) {
  return {
    method, url, headers,
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined && body !== null) yield Buffer.from(JSON.stringify(body));
    },
  };
}
function mockRes() {
  return {
    status: 0, headers: {}, body: '',
    writeHead(code, headers) { this.status = code; this.headers = headers || {}; },
    end(data) { this.body = data === undefined ? '' : String(data); this.finished = true; },
  };
}
async function call(method, url, opts = {}) {
  const req = mockReq(method, url, opts);
  const res = mockRes();
  await fn.handler(req, res);
  let json = null;
  try { json = res.body ? JSON.parse(res.body) : null; } catch (e) {}
  return { res, json };
}

const mod = await import('../api/fn.js');
const fn = { handler: mod.default, __setPoolForTests: mod.__setPoolForTests, monteCarlo: mod.monteCarlo, parseTradeCsv: mod.parseTradeCsv, mulberry32: mod.mulberry32, simulateRun: mod.simulateRun };
const DEV = { 'x-device-id': 'testdevice12345678' };
const ADMIN = { 'x-admin-token': 'adm-test-token' };

// ---- helpers ----
function botRow(over = {}) {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    device_id: 'testdevice12345678',
    name: 'Gold Scalper', version: 'v1.0.0', platform: 'MT5', strategy: 'Scalping',
    pairs: ['XAU/USD'], timeframe: 'M5', status: 'Testing', risk: 'Medium',
    starred: false, tags: ['gold'], notes: 'n', filename: 'gold.mq5', size: 100,
    mime: 'text/plain', is_binary: false, hash: 'abc', content: '// code',
    metrics: { winRate: 60, profitFactor: 1.9, maxDrawdown: 8, netReturn: 15, trades: 120 },
    version_count: 2,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    ...over,
  };
}

test('health: db reachable reports ok + counts', async () => {
  const pool = makeFakePool();
  pool.next = (i, { sql }) => ({ rows: sql.includes('count(*)') ? [{ n: 3 }] : [] });
  usePool(pool);
  const { res, json: data } = await call('GET', '/health');
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.app, 'pipvault-test');
  assert.equal(data.bots, 3);
});

test('health: db down reports ok:false, not a crash', async () => {
  const pool = makeFakePool();
  pool.query = async () => { throw new Error('db down'); };
  usePool(pool);
  const { res, json: data } = await call('GET', '/health');
  assert.equal(res.status, 200);
  assert.equal(data.ok, false);
});

test('bots list requires a device scope', async () => {
  usePool(makeFakePool());
  const { res, json: data } = await call('GET', '/v1/bots');
  assert.equal(res.status, 401);
  assert.equal(data.error, 'device_required');
});

test('bots list with device returns items (content excluded)', async () => {
  const pool = makeFakePool();
  pool.next = () => ({ rows: [botRow()] });
  usePool(pool);
  const { res, json: data } = await call('GET', '/v1/bots', { headers: DEV });
  assert.equal(res.status, 200);
  assert.equal(data.count, 1);
  assert.equal(data.items[0].name, 'Gold Scalper');
  assert.equal(data.items[0].content, undefined);
  assert.equal(data.items[0].isBinary, false);
});

test('create bot validates and inserts bot + version + activity', async () => {
  const pool = makeFakePool();
  const inserted = [];
  pool.next = (i, { sql, params }) => {
    if (/INSERT INTO pipv_bots\b/.test(sql)) {
      inserted.push({ kind: 'bot', params });
      return { rows: [botRow({ id: '22222222-2222-2222-2222-222222222222', name: 'Test EA' })] };
    }
    if (/INSERT INTO pipv_versions/.test(sql)) { inserted.push({ kind: 'version', params }); return { rows: [{ id: 'v1', version: 'v1.0.0' }] }; }
    if (/pipv_activity/.test(sql)) { inserted.push({ kind: 'activity', params }); return { rows: [] }; }
    return { rows: [] };
  };
  usePool(pool);
  const { res, json: data } = await call('POST', '/v1/bots', {
    headers: DEV,
    body: { name: 'Test EA', version: 'v1.2.0', platform: 'MT5', strategy: 'Trend', pairs: ['EUR/USD'], timeframe: 'M15', filename: 'ea.mq5', content: 'void OnTick(){}' },
  });
  assert.equal(res.status, 201);
  assert.equal(data.name, 'Test EA');
  const kinds = inserted.map((i) => i.kind);
  assert.ok(kinds.includes('bot'), 'bot insert');
  assert.ok(kinds.includes('version'), 'version insert');
  assert.ok(kinds.includes('activity'), 'activity insert');
  // hash computed server-side (sha256 preview)
  const botInsert = inserted.find((i) => i.kind === 'bot');
  assert.match(botInsert.params[16], /^[0-9a-f]{12}\.\.\.[0-9a-f]{4}$/);
});

test('create bot rejects missing name', async () => {
  usePool(makeFakePool());
  const { res } = await call('POST', '/v1/bots', { headers: DEV, body: { filename: 'x.mq5', content: 'x' } });
  assert.equal(res.status, 400);
});

test('create bot rejects invalid enum platform', async () => {
  usePool(makeFakePool());
  const { res } = await call('POST', '/v1/bots', { headers: DEV, body: { name: 'X', platform: 'MetaTrader99', filename: 'x.mq5', content: 'x' } });
  assert.equal(res.status, 400);
});

test('create bot marks binary data URLs and keeps content intact', async () => {
  const pool = makeFakePool();
  pool.next = (i, { sql }) => {
    if (/INSERT INTO pipv_bots\b/.test(sql)) return { rows: [botRow({ is_binary: true })] };
    if (/INSERT INTO pipv_versions/.test(sql)) return { rows: [{ id: 'v9', version: 'v1.0.0', filename: 'ea.ex5', created_at: new Date().toISOString() }] };
    return { rows: [] };
  };
  usePool(pool);
  const { res, json: data } = await call('POST', '/v1/bots', {
    headers: DEV,
    body: { name: 'Bin', filename: 'ea.ex5', content: 'data:application/octet-stream;base64,AAECAw==', mime: 'application/octet-stream' },
  });
  assert.equal(res.status, 201);
  assert.equal(data.isBinary, true);
});

test('backtest engine: deterministic per seed', async () => {
  const p1 = { pair: 'EUR/USD', timeframe: 'M15', start_balance: 10000, risk_pct: 1.5, win_rate: 0.58, rr: 1.8, spread_pips: 0.8, trades: 120, runs: 1, seed: 42 };
  const a = fn.monteCarlo(p1);
  const b = fn.monteCarlo({ ...p1 });
  assert.deepEqual(a.equity, b.equity);
  assert.equal(a.metrics.trades, 120);
  assert.equal(a.source, 'Simulated');
  assert.equal(a.params.seed, 42);
  assert.ok(a.equity.length === 121);
  assert.ok(a.trades.length === 120);
  // different seed → different curve (with overwhelming probability)
  const c = fn.monteCarlo({ ...p1, seed: 43 });
  assert.notDeepEqual(a.equity, c.equity);
});

test('backtest engine: multi-run produces monte carlo bands', async () => {
  const out = fn.monteCarlo({ pair: 'EUR/USD', timeframe: 'M15', start_balance: 10000, risk_pct: 1.5, win_rate: 0.58, rr: 1.8, spread_pips: 0.8, trades: 60, runs: 25, seed: 7 });
  assert.equal(out.monte_carlo.runs, 25);
  assert.ok(out.monte_carlo.finals.p5 <= out.monte_carlo.finals.p50);
  assert.ok(out.monte_carlo.finals.p50 <= out.monte_carlo.finals.p95);
  assert.equal(out.monte_carlo.bands.p5.length, out.equity.length);
  assert.ok(out.monte_carlo.profitable_runs >= 0 && out.monte_carlo.profitable_runs <= 25);
});

test('POST /v1/backtest: validates params and saves when save !== false', async () => {
  const pool = makeFakePool();
  const inserts = [];
  pool.next = (i, { sql }) => {
    if (/INSERT INTO pipv_backtests/.test(sql)) { inserts.push(sql); return { rows: [{ id: 'bt1', metrics: {}, params: {}, equity: [], drawdowns: [], trades: [] }] }; }
    if (/pipv_activity/.test(sql)) return { rows: [] };
    return { rows: [] };
  };
  usePool(pool);
  const { res, json: data } = await call('POST', '/v1/backtest', {
    headers: DEV,
    body: { pair: 'XAU/USD', timeframe: 'M5', start_balance: 5000, risk_pct: 1, win_rate: 62, rr: 2, spread_pips: 1.5, trades: 80, runs: 5, seed: 99 },
  });
  assert.equal(res.status, 200);
  assert.equal(data.params.pair, 'XAU/USD');
  assert.equal(data.params.seed, 99);
  assert.ok(data.monte_carlo, 'bands present');
  assert.equal(inserts.length, 1, 'saved once');
  assert.equal(data.saved.id, 'bt1');
});

test('POST /v1/backtest: save=false skips persistence', async () => {
  const pool = makeFakePool();
  let insertCount = 0;
  pool.next = (i, { sql }) => {
    if (/INSERT INTO pipv_backtests/.test(sql)) { insertCount++; return { rows: [{}] }; }
    return { rows: [] };
  };
  usePool(pool);
  const { res } = await call('POST', '/v1/backtest', { headers: DEV, body: { save: false, trades: 30, seed: 5 } });
  assert.equal(res.status, 200);
  assert.equal(insertCount, 0);
});

test('POST /v1/backtest: rejects out-of-range trades', async () => {
  usePool(makeFakePool());
  const { res } = await call('POST', '/v1/backtest', { headers: DEV, body: { trades: 9999 } });
  assert.equal(res.status, 400);
});

test('CSV import: computes real metrics from trade rows', async () => {
  const csv = [
    'Ticket,Open Time,Type,Size,Symbol,Close Price,Profit',
    '1,2026-01-02,buy,0.10,EURUSD,1.1023,120.50',
    '2,2026-01-03,sell,0.10,EURUSD,1.0980,-45.00',
    '3,2026-01-06,buy,0.20,GBPUSD,1.2610,230.00',
  ].join('\n');
  const out = fn.parseTradeCsv(csv, { startBalance: 1000, pair: 'EUR/USD' });
  assert.equal(out.metrics.trades, 3);
  assert.equal(out.metrics.winRate, 66.7);
  assert.equal(out.metrics.netProfit, 305.5);
  assert.equal(out.metrics.finalBalance, 1305.5);
  assert.equal(out.metrics.profitFactor, 7.79); // (120.50+230)/45
  assert.equal(out.metrics.maxDrawdown > 0, true);
  assert.equal(out.trades[0].type, 'BUY');
});

test('CSV import: rejects text with no numeric rows', async () => {
  assert.throws(() => fn.parseTradeCsv('hello,world\nfoo,bar', {}), /no_trades|numeric/);
});

test('risk calculator: exact lot math + rr table', async () => {
  const { res, json: data } = await call('POST', '/v1/risk', {
    body: { balance: 10000, risk_pct: 1, stop_pips: 25, pip_value: 10 },
  });
  assert.equal(res.status, 200);
  assert.equal(data.risk_amount, 100);
  assert.equal(data.lots, 0.4);
  assert.equal(data.units, 40000);
  assert.equal(data.rr_table.length, 4);
  assert.equal(data.rr_table[0].rr, 1.5);
  assert.equal(data.rr_table[0].target_pips, 37.5);
});

test('admin scope: can target any device via ?device=', async () => {
  const pool = makeFakePool();
  let seenDevice = null;
  pool.next = (i, { sql, params }) => {
    if (/pipv_bots/.test(sql)) seenDevice = params[0];
    return { rows: [botRow({ device_id: 'otherdevice-0001' })] };
  };
  usePool(pool);
  const { res } = await call('GET', '/v1/bots?device=otherdevice-0001', { headers: ADMIN });
  assert.equal(res.status, 200);
  assert.equal(seenDevice, 'otherdevice-0001');
});

test('admin scope without ?device= is rejected for device-scoped reads', async () => {
  usePool(makeFakePool());
  const { res } = await call('GET', '/v1/bots', { headers: ADMIN });
  assert.equal(res.status, 400);
  const r2 = await call('GET', '/v1/bots?device=short', { headers: ADMIN });
  assert.equal(r2.res.status, 400);
});

test('non-admin ?device= spoof is ignored — own header device used', async () => {
  const pool = makeFakePool();
  let seenDevice = null;
  pool.next = (i, { params }) => { seenDevice = params[0]; return { rows: [] }; };
  usePool(pool);
  const { res } = await call('GET', '/v1/bots?device=victim-device-123', { headers: DEV });
  assert.equal(res.status, 200);
  assert.equal(seenDevice, 'testdevice12345678');
});

test('PATCH bot updates metrics and returns the row', async () => {
  const pool = makeFakePool();
  let updateSql = null, updateParams = null;
  pool.next = (i, { sql, params }) => {
    if (/SELECT \* FROM pipv_bots/.test(sql)) return { rows: [botRow()] };
    if (/UPDATE pipv_bots/.test(sql)) { updateSql = sql; updateParams = params; return { rows: [botRow({ starred: true, metrics: { winRate: 61, profitFactor: 2.1, maxDrawdown: 7, netReturn: 18, trades: 130 } })] }; }
    if (/pipv_activity/.test(sql)) return { rows: [] };
    return { rows: [] };
  };
  usePool(pool);
  const { res, json: data } = await call('PATCH', '/v1/bots/11111111-1111-1111-1111-111111111111', {
    headers: DEV,
    body: { metrics: { winRate: 61, profitFactor: 2.1, maxDrawdown: 7, netReturn: 18, trades: 130 }, starred: true },
  });
  assert.equal(res.status, 200);
  assert.equal(data.starred, true);
  assert.ok(/starred = /.test(updateSql) && /metrics = /.test(updateSql));
  assert.equal(updateParams[0], true);
});

test('PATCH bot for another vault id → 404', async () => {
  const pool = makeFakePool();
  pool.next = () => ({ rows: [] });
  usePool(pool);
  const { res } = await call('PATCH', '/v1/bots/99999999-9999-9999-9999-999999999999', { headers: DEV, body: { name: 'X2' } });
  assert.equal(res.status, 404);
});

test('delete bot removes and logs', async () => {
  const pool = makeFakePool();
  const sqls = [];
  pool.next = (i, { sql }) => {
    sqls.push(sql);
    if (/DELETE FROM pipv_bots/.test(sql)) return { rows: [{ name: 'Gold Scalper', version: 'v1.0.0' }] };
    if (/pipv_activity/.test(sql)) return { rows: [] };
    return { rows: [] };
  };
  usePool(pool);
  const { res, json: data } = await call('DELETE', '/v1/bots/11111111-1111-1111-1111-111111111111', { headers: DEV });
  assert.equal(res.status, 200);
  assert.equal(data.deleted, 'Gold Scalper');
  assert.ok(sqls.some((s) => /pipv_activity/.test(s)), 'activity logged');
});

test('download returns file bytes with content-disposition', async () => {
  const pool = makeFakePool();
  pool.next = (i, { sql }) => {
    if (/SELECT \* FROM pipv_bots WHERE id/.test(sql)) return { rows: [botRow()] };
    if (/pipv_activity/.test(sql)) return { rows: [] };
    return { rows: [] };
  };
  usePool(pool);
  const { res } = await call('GET', '/v1/bots/11111111-1111-1111-1111-111111111111/download', { headers: DEV });
  assert.equal(res.status, 200);
  assert.equal(res.headers['Content-Disposition'], 'attachment; filename="gold.mq5"');
  assert.equal(res.body, '// code');
});

test('download binary decodes base64 data URL', async () => {
  const pool = makeFakePool();
  pool.next = () => ({ rows: [botRow({ filename: 'ea.ex5', is_binary: true, mime: 'application/octet-stream', content: 'data:application/octet-stream;base64,AAECAw==' })] });
  usePool(pool);
  const { res } = await call('GET', '/v1/bots/11111111-1111-1111-1111-111111111111/download', { headers: DEV });
  assert.equal(res.status, 200);
  // AAECAw== → bytes 0,1,2,3
  assert.equal(res.body, String.fromCharCode(0, 1, 2, 3));
});

test('stats endpoint aggregates vault KPIs', async () => {
  const pool = makeFakePool();
  pool.next = (i, { sql }) => {
    if (/SELECT id, name, version, status, platform, metrics, starred, size FROM pipv_bots/.test(sql)) {
      return {
        rows: [
          botRow({ platform: 'MT5', status: 'Active', metrics: { winRate: 60, profitFactor: 1.9 } }),
          botRow({ id: '33333333-3333-3333-3333-333333333333', platform: 'Python', status: 'Testing', metrics: { winRate: 55, profitFactor: 1.4 } }),
        ],
      };
    }
    if (/count\(\*\)::int/.test(sql)) return { rows: [{ n: 3 }] };
    if (/sum\(size\)/.test(sql)) return { rows: [{ n: 1234 }] };
    return { rows: [] };
  };
  usePool(pool);
  const { res, json: data } = await call('GET', '/v1/stats', { headers: DEV });
  assert.equal(res.status, 200);
  assert.equal(data.total_bots, 2);
  assert.equal(data.active_bots, 1);
  assert.equal(data.testing_bots, 1);
  assert.equal(data.avg_win_rate, 57.5);
  assert.equal(data.best_profit_factor, 1.9);
  assert.equal(data.platform_counts.MT5, 1);
  assert.equal(data.platform_counts.Python, 1);
  assert.equal(data.saved_backtests, 3);
});

test('presets create + delete round-trip', async () => {
  const pool = makeFakePool();
  pool.next = (i, { sql }) => {
    if (/INSERT INTO pipv_presets/.test(sql)) return { rows: [{ id: 'p1', name: 'FTMO Safe', bot_id: null, bot_name: 'General', content: 'A=1', created_at: new Date().toISOString() }] };
    if (/DELETE FROM pipv_presets/.test(sql)) return { rows: [{ name: 'FTMO Safe' }] };
    if (/pipv_activity/.test(sql)) return { rows: [] };
    return { rows: [] };
  };
  usePool(pool);
  const { res: cRes, json: created } = await call('POST', '/v1/presets', { headers: DEV, body: { name: 'FTMO Safe', content: 'A=1' } });
  assert.equal(cRes.status, 201);
  assert.equal(created.name, 'FTMO Safe');
  const { res: dRes, json: deleted } = await call('DELETE', '/v1/presets/11111111-1111-1111-1111-111111111111', { headers: DEV });
  assert.equal(dRes.status, 200);
  assert.equal(deleted.ok, true);
});

test('backtests/latest validates bot ids and max 4', async () => {
  usePool(makeFakePool());
  const { res } = await call('GET', '/v1/backtests/latest?bots=notauuid', { headers: DEV });
  assert.equal(res.status, 400);
  const many = ['a', 'b', 'c', 'd', 'e'].map(() => '11111111-1111-1111-1111-111111111111').join(',');
  const r2 = await call('GET', `/v1/backtests/latest?bots=${many}`, { headers: DEV });
  assert.equal(r2.res.status, 400);
});

test('restore validates backup shape and re-inserts', async () => {
  const pool = makeFakePool();
  const sqls = [];
  pool.next = (i, { sql }) => {
    sqls.push(sql);
    if (/INSERT INTO pipv_bots\b/.test(sql)) return { rows: [{ id: '44444444-4444-4444-4444-444444444444' }] };
    return { rows: [] };
  };
  usePool(pool);
  const { res, json: data } = await call('POST', '/v1/restore', {
    headers: DEV,
    body: { backup: { bots: [{ name: 'Restored', version: 'v1.0.0', platform: 'MT5', strategy: 'Trend', pairs: ['EUR/USD'], timeframe: 'M15', filename: 'r.mq5', content: 'x' }], presets: [{ name: 'Restored preset', content: 'A=1' }] } },
  });
  assert.equal(res.status, 200);
  assert.equal(data.bots_restored, 1);
  assert.ok(sqls.some((s) => /INSERT INTO pipv_presets/.test(s)));
  const bad = await call('POST', '/v1/restore', { headers: DEV, body: { backup: { nope: true } } });
  assert.equal(bad.res.status, 400);
});

test('vault wipe deletes every table for the device', async () => {
  const pool = makeFakePool();
  const sqls = [];
  pool.next = (i, { sql }) => { sqls.push(sql); return { rows: [] }; };
  usePool(pool);
  const { res } = await call('DELETE', '/v1/vault', { headers: DEV });
  assert.equal(res.status, 200);
  for (const t of ['pipv_bots', 'pipv_presets', 'pipv_backtests', 'pipv_activity']) {
    assert.ok(sqls.some((s) => s.includes(`DELETE FROM ${t}`)), `${t} wipe`);
  }
});

test('platform routing: /fn?_p=... recovers the original path', async () => {
  const pool = makeFakePool();
  pool.next = () => ({ rows: [] });
  usePool(pool);
  const { res, json: data } = await call('GET', '/fn?_p=v1%2Fstats', { headers: DEV });
  assert.equal(res.status, 200);
  assert.equal(data.total_bots, 0);
});

test('openapi + llms.txt discovery endpoints', async () => {
  usePool(makeFakePool());
  const { res, json: data } = await call('GET', '/v1/openapi.json');
  assert.equal(res.status, 200);
  assert.equal(data.openapi, '3.1.0');
  assert.ok(data.paths['/v1/bots']);
  const r2 = await call('GET', '/v1/llms.txt');
  assert.equal(r2.res.status, 200);
  assert.match(r2.res.body, /# PipVault Studio API/);
  assert.match(r2.res.headers['Content-Type'], /text\/plain/);
});

test('contact form: honeypot short-circuits, valid rows insert, invalid rows 400', async () => {
  const pool = makeFakePool();
  const sqls = [];
  pool.next = (i, { sql }) => { sqls.push(sql); return { rows: [] }; };
  usePool(pool);
  const hp = await call('POST', '/contact', { body: { name: 'Bot', email: 'a@b.co', message: 'spammy message here', company: 'bot inc' } });
  assert.equal(hp.res.status, 200);
  assert.equal(sqls.length, 0, 'honeypot never inserts');
  const bad = await call('POST', '/contact', { body: { name: 'A', email: 'bad', message: 'short' } });
  assert.equal(bad.res.status, 400);
  const okRes = await call('POST', '/contact', { body: { name: 'Justin', email: 'justin@example.com', subject: 'Hi', message: 'A message long enough.' } });
  assert.equal(okRes.res.status, 200);
  assert.equal(okRes.json.ok, true);
  assert.ok(sqls.some((s) => /contact_messages/.test(s)));
});

test('unknown route → 404 with app name', async () => {
  usePool(makeFakePool());
  const { res, json: data } = await call('GET', '/v1/does-not-exist');
  assert.equal(res.status, 404);
  assert.equal(data.error, 'not_found');
  assert.equal(data.app, 'pipvault-test');
});

test('bot version add updates current file + archives', async () => {
  const pool = makeFakePool();
  const sqls = [];
  pool.next = (i, { sql }) => {
    sqls.push(sql);
    if (/SELECT \* FROM pipv_bots WHERE id/.test(sql)) return { rows: [botRow()] };
    if (/INSERT INTO pipv_versions/.test(sql)) return { rows: [{ id: 'vid1', version: 'v1.1.0' }] };
    if (/UPDATE pipv_bots SET version/.test(sql)) return { rows: [botRow({ version: 'v1.1.0' })] };
    if (/pipv_activity/.test(sql)) return { rows: [] };
    return { rows: [] };
  };
  usePool(pool);
  const { res, json: data } = await call('POST', '/v1/bots/11111111-1111-1111-1111-111111111111/versions', {
    headers: DEV,
    body: { version: 'v1.1.0', filename: 'gold_v2.mq5', content: '// v2', notes: 'bump' },
  });
  assert.equal(res.status, 201);
  assert.equal(data.version, 'v1.1.0');
  assert.ok(sqls.some((s) => /INSERT INTO pipv_versions/.test(s)));
  assert.ok(sqls.some((s) => /UPDATE pipv_bots SET version/.test(s)));
});

test('admin devices endpoint: enumerates vaults; non-admin rejected', async () => {
  const pool = makeFakePool();
  pool.next = (i, { sql }) => {
    if (/GROUP BY d\.device_id/.test(sql)) {
      return { rows: [{ device_id: 'dev-aaaa-1111', bots: 2, backtests: 5, presets: 1, last_active: new Date().toISOString() }] };
    }
    return { rows: [] };
  };
  usePool(pool);
  const denied = await call('GET', '/v1/devices', { headers: DEV });
  assert.equal(denied.res.status, 401);
  const r = await call('GET', '/v1/devices', { headers: ADMIN });
  assert.equal(r.res.status, 200);
  assert.equal(r.json.count, 1);
  assert.equal(r.json.devices[0].bots, 2);
});

test('admin can run an ad-hoc backtest without a device (computed, not persisted)', async () => {
  const pool = makeFakePool();
  let inserts = 0;
  pool.next = (i, { sql }) => {
    if (/INSERT INTO pipv_backtests/.test(sql)) { inserts++; return { rows: [{}] }; }
    return { rows: [] };
  };
  usePool(pool);
  const { res, json: data } = await call('POST', '/v1/backtest', { headers: ADMIN, body: { pair: 'EUR/USD', trades: 30, seed: 5 } });
  assert.equal(res.status, 200);
  assert.equal(data.saved, null);
  assert.equal(data.metrics.trades, 30);
  assert.equal(inserts, 0);
});
