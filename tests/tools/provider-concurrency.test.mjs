// Plan 11 perf - provider fetchers overlap independent request chains with a fixed cap and an order-preserving merge.
// No browser, network or dependencies: src/js parts run in node:vm against a scripted fetch whose answers depend only on the URL.
// Relayed by checks/89j-provider-concurrency.mjs; alone: node tests/tools/provider-concurrency.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const NOW = Date.parse('2026-12-01T12:34:56Z');
const DAY = 864e5;
class FixedDate extends Date {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
}
// sha256 of JSON.stringify({ rows, billed, detail, meta, label }) - computed from the serial fetchers (main 3bdafe0) on these payloads.
const EXPECTED = {
  anthropic: 'cd3240b0103a61089baec402e993fdb8b04b90d6d3fe1c8a5846d1a6c2386cf5',
  openai: '61d5a0c9fa068e4a919f604fa983d5f065883ca3d4bde2a0e1bbdb2eaef4499f',
  enterprise: 'b269df6e3016501b1e9f8e2f623a85c9fc0d20ea0acb2f37534363caa3dc7917',
  fireworks: 'eb6c1b7f104b8cc3fcd8a2bd6bf2367efa282d619b13222af8456d6e51eabb9c',
};

const iso = (ms) => new Date(ms).toISOString();
// ---- scripted servers: every answer is a function of the URL alone, so any completion order sees the same data ----
function answer(u) {
  const url = new URL(u);
  const q = (k) => url.searchParams.get(k);
  const pageIdx = q('page') ? parseInt(q('page').slice(1), 10) : 0;
  const paged = (n, data) => ({ data, has_more: pageIdx < n - 1, next_page: pageIdx < n - 1 ? 'p' + (pageIdx + 1) : null });
  if (url.pathname === '/v1/organizations/usage_report/messages') {
    const base = Date.parse(q('starting_at'));
    return paged(12, [0, 1].map(k => ({ starting_at: iso(base + (pageIdx * 31 + k) * DAY),
      results: [{ model: 'claude-a', uncached_input_tokens: 100 + pageIdx, output_tokens: 7 + k, cache_read_input_tokens: 3, num_requests: 2 },
        { model: 'claude-b', input_tokens: 50, cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 1 }, output_tokens: 9 }] })));
  }
  if (url.pathname === '/v1/organizations/cost_report') {
    const base = Date.parse(q('starting_at'));
    // the same day on every page: the per-day sums depend on the order the pages are merged in
    return paged(12, [{ starting_at: iso(base + DAY), results: [{ amount: String(0.1 + pageIdx / 7) }, { amount: '12.345' }] },
      { starting_at: iso(base + (pageIdx * 31 + 2) * DAY), results: [{ amount: { value: 0.3, currency: 'usd' } }] }]);
  }
  if (url.pathname === '/v1/organization/usage/completions') {
    const base = +q('start_time');
    return paged(12, [0, 1].map(k => ({ start_time: base + (pageIdx * 31 + k) * 86400,
      results: [{ model: 'gpt-x', input_tokens: 500 + pageIdx, input_cached_tokens: 20, output_tokens: 40 + k, num_model_requests: 3 }] })));
  }
  if (url.pathname === '/v1/organization/costs') {
    const base = +q('start_time');
    return paged(3, [{ start_time: base + 86400, results: [{ amount: { value: 0.1 + pageIdx / 3 } }, { amount: { value: 0.7 } }] }]);
  }
  const ce = /^\/v1\/organizations\/analytics\/(usage_report|cost_report)$/.exec(url.pathname);
  if (ce) {
    const s = Date.parse(q('starting_at'));
    const first = s === Date.parse('2026-09-02T00:00:00Z');   // the first window of a 90-day pull pages twice
    const n = first ? 2 : 1;
    if (ce[1] === 'usage_report') return paged(n, [{ starting_at: iso(s + pageIdx * DAY), results: [{ model: 'claude-e', uncached_input_tokens: 10 + pageIdx, output_tokens: 5, requests: 1 }] }]);
    return paged(n, [{ starting_at: iso(Date.parse('2026-11-01T00:00:00Z')), results: [{ amount: String(1.1 + s / 1e12 + pageIdx / 9) }] }]);
  }
  const fw = /^\/v1\/accounts\/acct-1\/(billingUsage|billing\/summary)$/.exec(url.pathname);
  if (fw) {
    const s = Date.parse(q('startTime'));
    const days = [0, 1, 2].map(k => iso(s + k * DAY));
    if (fw[1] === 'billingUsage' && q('usageType') === 'SERVERLESS')
      return { serverlessCosts: days.map((t, k) => ({ startTime: t, group: { model_name: 'accounts/fireworks/models/m' + (k % 2) }, promptTokens: String(100 + k), completionTokens: '7', requests: 2 })) };
    if (fw[1] === 'billingUsage')
      return { dedicatedCosts: days.map((t, k) => ({ startTime: t, group: { deployment_name: 'accounts/acct-1/deployments/d1' }, acceleratorSeconds: 0.1 * (k + 1) + s / 1e15 })) };
    // every window reports the same day too: the billed sum for that day depends on the window order
    return { usageBuckets: [...days, iso(Date.parse('2026-11-15T00:00:00Z'))].map((t, k) => ({ startTime: t, lineItems: [{ totalCost: { units: String(k), nanos: 100000000 * (k + 1) + (s % 997) } }, { totalCost: 0.07 }] })) };
  }
  throw new Error('unscripted URL ' + u);
}

/** A held-response fetch: every request waits in `pending` until the driver releases it (FIFO or LIFO). */
function makeServer({ failWhen } = {}) {
  const srv = { pending: [], calls: [], inFlight: 0, maxInFlight: 0 };
  srv.fetch = (u) => new Promise((resolve) => {
    const href = String(u);
    srv.calls.push(href);
    srv.inFlight++; srv.maxInFlight = Math.max(srv.maxInFlight, srv.inFlight);
    srv.pending.push(() => {
      srv.inFlight--;
      const status = failWhen ? failWhen(href, srv.calls.indexOf(href)) : 0;
      if (status) resolve({ ok: false, status, json: async () => { throw new Error('no body'); } });
      else { const body = answer(href); resolve({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(body)) }); }
    });
  });
  return srv;
}
const macrotask = () => new Promise((r) => setImmediate(r));
async function drive(srv, promise, order) {
  let settled = false;
  const p = promise.then((v) => { settled = true; return { v }; }, (e) => { settled = true; return { e }; });
  while (!settled) {
    await macrotask();   // every continuation runs first: the fetcher has issued everything it can before one answer is released
    if (settled) break;
    if (!srv.pending.length) { await macrotask(); if (!srv.pending.length && !settled) throw new Error('fetcher stalled with nothing in flight'); continue; }
    (order === 'lifo' ? srv.pending.pop() : srv.pending.shift())();
  }
  while (srv.pending.length) srv.pending.shift()();   // let stragglers finish so nothing leaks into the next run
  for (let i = 0; i < 5; i++) await macrotask();
  return p;
}

function load(srv, warns) {
  const ctx = vm.createContext({
    console: { log() {}, info() {}, warn: (...a) => warns.push(a.map(String).join(' ')), error() {} },
    URL, URLSearchParams, AbortSignal, Date: FixedDate, fetch: (u, init) => srv.fetch(u, init),
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    document: { getElementById() { return null; } },
  });
  for (const file of ['01-helpers.js', '07-parse-claude.js', '20-parse-api-payloads.js', '21-fetch-servers-keys.js', '22-fetch-providers.js'])
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/js', file), 'utf8'), ctx, { filename: file });
  return ctx;
}

const CASES = [
  { id: 'anthropic', fn: 'fetchAnthropicAll', key: 'sk-ant-admin-test', fields: {}, days: 365, cap: 2, calls: 24, usage: /usage_report\/messages/, cost: /cost_report/, costText: 'cost report unavailable' },
  { id: 'openai', fn: 'fetchOpenAIAll', key: 'sk-admin-test', fields: {}, days: 365, cap: 2, calls: 15, usage: /usage\/completions/, cost: /organization\/costs/, costText: 'cost report unavailable' },
  { id: 'enterprise', fn: 'fetchClaudeEnterprise', key: 'sk-ant-api03-test', fields: {}, days: 90, cap: 3, calls: 8, usage: /analytics\/usage_report/, cost: /analytics\/cost_report/, costText: 'cost report unavailable' },
  { id: 'fireworks', fn: 'fetchFireworks', key: 'fw_test', fields: { account: 'acct-1' }, days: 90, cap: 3, calls: 9, usage: /billingUsage/, cost: /billing\/summary/, costText: 'billing summary unavailable' },
];

async function runOnce(c, order, failWhen) {
  const srv = makeServer({ failWhen });
  const warns = [];
  const ctx = load(srv, warns);
  const r = await drive(srv, ctx[c.fn](c.key, c.fields, { days: c.days }), order);
  return { srv, warns, r, json: r.v ? JSON.stringify({ rows: r.v.rows, billed: r.v.billed, detail: r.v.detail, meta: r.v.meta, label: r.v.label }) : null };
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

export async function run() {
  const results = [];
  const check = (name, pass, detail = '') => results.push({ name, pass: !!pass, detail: String(detail) });
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(String(e && e.message || e));
  process.on('unhandledRejection', onUnhandled);
  try {
    for (const c of CASES) {
      const fifo = await runOnce(c, 'fifo');
      const lifo = await runOnce(c, 'lifo');
      const h = fifo.json && sha(fifo.json);
      check(`provider concurrency (${c.id}): rows, billed, detail and meta are byte-identical to the serial fetcher, whatever order the answers arrive in`,
        fifo.json && fifo.json === lifo.json && h === EXPECTED[c.id] && fifo.srv.calls.length === c.calls && lifo.srv.calls.length === c.calls
          && fifo.r.v.rows.length > 1 && fifo.r.v.billed.length > 0,
        JSON.stringify({ sha: h, rows: fifo.r.v && fifo.r.v.rows.length, billed: fifo.r.v && fifo.r.v.billed && fifo.r.v.billed.length, sameAcrossOrders: fifo.json === lifo.json, calls: [fifo.srv.calls.length, lifo.srv.calls.length], err: fifo.r.e && fifo.r.e.message }));
      check(`provider concurrency (${c.id}): independent chains overlap with at most ${c.cap} requests in flight`,
        fifo.srv.maxInFlight === c.cap && lifo.srv.maxInFlight === c.cap, JSON.stringify({ fifo: fifo.srv.maxInFlight, lifo: lifo.srv.maxInFlight }));

      // the first usage request is refused: the card error is unchanged and no new request starts once it is known
      const firstUsage = (href, i) => (c.usage.test(href) && i === 0 ? 401 : 0);
      const bad = await runOnce(c, 'fifo', firstUsage);
      check(`provider concurrency (${c.id}): a refused usage request is the card error and stops the queue (at most ${c.cap} requests)`,
        bad.r.e && /^HTTP 401$/.test(bad.r.e.message) && bad.srv.calls.length <= c.cap, JSON.stringify({ err: bad.r.e && bad.r.e.message, calls: bad.srv.calls.length }));

      // one cost / summary request fails: the usage rows are unchanged, billed is null and the status line says so
      const good = JSON.parse(fifo.json);
      const costFail = (href) => (c.cost.test(href) && (/page=p1|startTime=2026-09/.test(href) || (c.id === 'enterprise' && /starting_at=2026-10/.test(href))) ? 500 : 0);
      for (const order of ['fifo', 'lifo']) {
        const soft = await runOnce(c, order, costFail);
        const v = soft.r.v;
        check(`provider concurrency (${c.id}, ${order}): a failed cost request leaves the usage rows identical and billed null`,
          v && JSON.stringify(v.rows) === JSON.stringify(good.rows) && v.billed === null && v.detail.includes(c.costText) && soft.warns.length === 1,
          JSON.stringify({ err: soft.r.e && soft.r.e.message, billed: v && v.billed, detail: v && v.detail, warns: soft.warns.length }));
      }
    }
    for (let i = 0; i < 5; i++) await macrotask();
    check('provider concurrency: no unhandled promise rejection in any scenario', unhandled.length === 0, unhandled.join(' | '));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  return { results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { results } = await run();
  let fails = 0;
  for (const r of results) { console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.pass ? '' : '  - ' + r.detail}`); if (!r.pass) fails++; }
  console.log(`\n${results.length - fails}/${results.length} passed`);
  process.exit(fails ? 1 : 0);
}
