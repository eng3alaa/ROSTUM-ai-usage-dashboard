// Perf (startup load) - Store.load validates stored rows in place: same kept/dropped rows, values and key order as the
// old copy-per-row validator, and every kept row IS the parsed object (no second copy of the dataset). No browser or network.
// Relayed by checks/89j-store-load.mjs; alone: node tests/tools/store-load.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

// Reference: the validators as they were before the in-place change (verbatim), run in the same vm context.
const REFERENCE = `
function refValidUsageRow(r) {
  if (!isRecord(r) || !RE_DATEONLY.test(String(r.d)) || typeof r.platform !== 'string' || typeof r.model !== 'string') return null;
  const out = { ...r };
  for (const k of ['in', 'cw', 'cr', 'out', 'msgs']) { const v = r[k] == null ? 0 : +r[k]; if (!Number.isFinite(v) || v < 0) return null; out[k] = v; }
  return out;
}
function refLoadSources(src, dropped) {
  const out = {};
  for (const [id, s] of Object.entries(isRecord(src) ? src : {})) {
    if (!isRecord(s) || !Array.isArray(s.rows)) { dropped.other++; continue; }
    const rows = []; for (const r of s.rows) { const v = refValidUsageRow(r); if (v) rows.push(v); else dropped.rows++; }
    out[id] = { rows, meta: isRecord(s.meta) ? s.meta : {} };
  }
  return out;
}
function refLoadBilled(b, dropped) {
  const out = {};
  for (const [id, v] of Object.entries(isRecord(b) ? b : {})) {
    const env = Array.isArray(v) ? { rows: v, at: null, stale: false } : v;
    if (!isRecord(env) || !Array.isArray(env.rows)) { dropped.other++; continue; }
    const rows = []; for (const r of env.rows) { if (isRecord(r) && RE_DATEONLY.test(String(r.d)) && Number.isFinite(+r.amount)) rows.push({ ...r, amount: +r.amount }); else dropped.billed++; }
    out[id] = { rows, at: Number.isFinite(+env.at) ? +env.at : null, stale: env.stale === true };
  }
  return out;
}
({ refLoadSources, refLoadBilled, loadSources, loadBilled })`;

// Hand-written blob: every rejection rule, coercion and key-order case the stored format can carry.
const BLOB = `{
 "sources": {
  "a": { "meta": { "label": "A" }, "rows": [
   { "d": "2026-01-01", "platform": "Claude", "model": "m1", "in": 1, "cw": 2, "cr": 3, "out": 4, "msgs": 5 },
   { "d": "2026-01-02", "platform": "Claude", "model": "m1", "in": "10", "cw": "0", "cr": "2.5", "out": "7", "msgs": "1" },
   { "d": "2026-01-03", "platform": "Claude", "model": "m1", "in": 3, "out": 1 },
   { "d": "2026-01-04", "platform": "Claude", "model": "m1", "in": null, "cw": null, "cr": 1, "out": null, "msgs": null },
   { "msgs": 2, "out": 9, "model": "m2", "cr": 1, "platform": "OpenAI", "in": 4, "d": "2026-01-05", "cw": 0 },
   { "d": "2026-01-06", "platform": "Claude", "model": "m1", "hour": 13, "local": 1, "est": 1, "sid": "s1", "sids": ["s1", "s2"], "in": 1, "cw": 0, "cr": 0, "out": 1, "msgs": 1 },
   { "d": "2026-01-07", "platform": "Claude", "model": "m1", "__proto__": { "polluted": 1 }, "in": 2, "cw": 0, "cr": 0, "out": 2, "msgs": 1 },
   { "d": "2026-01-08", "platform": "Claude", "model": "m1", "in": true, "cw": false, "cr": 0, "out": 1, "msgs": 1 },
   { "d": "2026-01-09", "platform": "Claude", "model": "m1", "in": -1, "cw": 0, "cr": 0, "out": 1, "msgs": 1 },
   { "d": "2026-01-10", "platform": "Claude", "model": "m1", "in": 1, "cw": 0, "cr": 0, "out": "abc", "msgs": 1 },
   { "d": "2026-01-11", "platform": "Claude", "model": "m1", "in": 1, "cw": 0, "cr": 0, "out": 1, "msgs": 1e999 },
   { "d": "2026-01-12", "platform": "Claude", "model": "m1", "in": 1, "cw": 0, "cr": 0, "out": 1, "msgs": "1e999" },
   { "d": "2026-01-13", "platform": "Claude", "model": "m1", "in": "5", "cw": "NaN", "cr": 0, "out": 1, "msgs": 1 },
   { "d": "2026-1-14", "platform": "Claude", "model": "m1", "in": 1, "out": 1 },
   { "d": "2026-01-15", "platform": "Claude", "model": 7, "in": 1, "out": 1 },
   { "d": "2026-01-16", "platform": null, "model": "m1", "in": 1, "out": 1 },
   7, null, [1, 2], "row",
   { "d": "2026-01-17", "platform": "Claude", "model": "m1", "in": "3", "cw": 1, "cr": 1, "out": -0.5, "msgs": 1 },
   { "d": "2026-01-18", "platform": "", "model": "", "in": 0, "cw": 0, "cr": 0, "out": 0, "msgs": 0 }
  ] },
  "b": { "rows": [ { "d": "2026-02-01", "platform": "Gemini", "model": "g", "in": [], "out": "  4 " } ] },
  "c": { "meta": [1], "rows": "nope" },
  "d": 5
 },
 "billed": {
  "x": [ { "d": "2026-01-01", "amount": "1.25" }, { "d": "bad", "amount": 1 }, { "d": "2026-01-02" }, { "amount": 2, "d": "2026-01-03", "note": "n" }, { "d": "2026-01-04", "amount": null } ],
  "y": { "rows": [ { "d": "2026-01-05", "amount": 3 }, { "d": "2026-01-06", "amount": "x" }, 4 ], "at": "17", "stale": true },
  "z": { "rows": 3 }
 }
}`;

export async function run() {
  const results = [];
  const check = (name, pass, detail = '') => results.push({ name, pass: !!pass, detail: String(detail) });
  const context = vm.createContext({ localStorage: { getItem() { return null; } }, document: { getElementById() { return null; } } });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/js/01-helpers.js'), 'utf8'), context, { filename: '01-helpers.js' });
  const { refLoadSources, refLoadBilled, loadSources, loadBilled } = vm.runInContext(REFERENCE, context);

  const refParsed = JSON.parse(BLOB), parsed = JSON.parse(BLOB);
  const refDropped = { rows: 0, billed: 0, other: 0 }, dropped = { rows: 0, billed: 0, other: 0 };
  const refSources = refLoadSources(refParsed.sources, refDropped), refBilled = refLoadBilled(refParsed.billed, refDropped);
  // snapshot every input row before the call, so a rejected row that got partly coerced shows up
  const srcRows = Object.values(parsed.sources).filter(s => s && Array.isArray(s.rows)).flatMap(s => s.rows);
  const billedRows = Object.values(parsed.billed).flatMap(v => Array.isArray(v) ? v : (v && Array.isArray(v.rows) ? v.rows : []));
  const before = new Map([...srcRows, ...billedRows].map(r => [r, JSON.stringify(r)]));
  const sources = loadSources(parsed.sources, dropped), billed = loadBilled(parsed.billed, dropped);

  check('store load: sources equal the copy-per-row reference (values, key order, kept rows)',
    JSON.stringify(sources) === JSON.stringify(refSources), JSON.stringify(sources) + ' vs ' + JSON.stringify(refSources));
  check('store load: billed equal the copy-per-row reference', JSON.stringify(billed) === JSON.stringify(refBilled),
    JSON.stringify(billed) + ' vs ' + JSON.stringify(refBilled));
  check('store load: dropped counters equal the reference', JSON.stringify(dropped) === JSON.stringify(refDropped),
    JSON.stringify(dropped) + ' vs ' + JSON.stringify(refDropped));
  check('store load: the blob exercises kept and dropped rows', refSources.a.rows.length === 9 && refSources.b.rows.length === 1 && refDropped.rows === 13 && refDropped.billed === 4 && refDropped.other === 3,
    JSON.stringify({ kept: refSources.a.rows.length, ...refDropped }));
  const keyOrder = (o) => Object.values(o).flatMap(s => s.rows.map(r => Object.keys(r).join(','))).join('|');
  check('store load: own-key order of every kept row equals the reference', keyOrder(sources) === keyOrder(refSources) && keyOrder(billed) === keyOrder(refBilled));
  const ownProto = sources.a.rows.find(r => r.d === '2026-01-07');
  check('store load: an own "__proto__" key stays an own data property', ownProto && Object.hasOwn(ownProto, '__proto__') && ownProto.polluted === undefined
    && Object.hasOwn(refSources.a.rows.find(r => r.d === '2026-01-07'), '__proto__'));
  // the performance property: a kept row is the parsed object itself, not a copy
  const keptSrc = Object.values(sources).flatMap(s => s.rows), keptBilled = Object.values(billed).flatMap(s => s.rows);
  check('store load: every kept usage row is the parsed object (validated in place, no copy)', keptSrc.length > 0 && keptSrc.every(r => before.has(r)),
    keptSrc.filter(r => !before.has(r)).length + ' of ' + keptSrc.length + ' rows are copies');
  check('store load: every kept billed row is the parsed object (validated in place, no copy)', keptBilled.length > 0 && keptBilled.every(r => before.has(r)),
    keptBilled.filter(r => !before.has(r)).length + ' of ' + keptBilled.length + ' rows are copies');
  const kept = new Set([...keptSrc, ...keptBilled]);
  const touched = [...before].filter(([r, snap]) => !kept.has(r) && JSON.stringify(r) !== snap);
  check('store load: rejected rows are left unmodified', touched.length === 0, touched.map(([r]) => JSON.stringify(r)).join('; '));
  return { pass: results.every(r => r.pass), detail: JSON.stringify({ checks: results.length }), results };
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const r = await run();
  for (const x of r.results) console.log((x.pass ? 'PASS' : 'FAIL') + '  ' + x.name + (x.pass ? '' : '  - ' + x.detail));
  console.log('\n' + r.results.filter(x => x.pass).length + '/' + r.results.length + ' checks passed');
  process.exitCode = r.pass ? 0 : 1;
}
