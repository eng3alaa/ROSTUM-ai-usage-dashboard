import fs from 'node:fs';
import path from 'node:path';
import { openDashboard, OUT } from '../lib/harness.mjs';

export async function run({ browser, ok }) {
  const { page } = await openDashboard(browser);
  try {
    const sessText = fs.readFileSync(path.join(OUT, 'claude-logs', 'projects', '-D--proj1', 'sess-aaa.jsonl'), 'utf8');
    const r = await page.evaluate(async (text) => {
      const mk = () => ({ path: 'projects/-D--proj1/sess-aaa.jsonl', file: new File([text], 'sess-aaa.jsonl', { lastModified: 1754000000000 }) });
      const cache = new Map();                                  // injectable cache for tests
      const a = await parseClaudeLogsCached([mk()], null, cache);
      const b = await parseClaudeLogsCached([mk()], null, cache);
      const t = { in: 0, msgs: 0 };
      for (const row of b.rows) { t.in += row.in; t.msgs += row.msgs; }
      return { firstParsed: a.meta.parsedFiles, secondParsed: b.meta.parsedFiles, secondCached: b.meta.cachedFiles, ...t };
    }, sessText);
    ok('scan-cache: unchanged file parsed once, served from cache after',
      r.firstParsed === 1 && r.secondParsed === 0 && r.secondCached === 1, JSON.stringify(r));
    ok('scan-cache: cached result preserves exact totals', r.in === 110 && r.msgs === 2, JSON.stringify(r));

    const junk = await page.evaluate(async () => {
      const real = { path: 'projects/-D--p/sess-f.jsonl', file: new File(
        [JSON.stringify({ type: 'assistant', timestamp: '2026-08-10T09:00:00.000Z', cwd: 'D:\\p', requestId: 'r1',
          message: { id: 'm1', model: 'claude-sonnet-5', usage: { input_tokens: 10, output_tokens: 20 } } })],
        'sess-f.jsonl', { lastModified: 1754000000000 }) };
      const junkFile = { path: '.DS_Store', file: new File(['junk'], '.DS_Store', { lastModified: 1754000000000 }) };
      const todosFile = { path: 'todos/sess-x.jsonl', file: new File(
        [JSON.stringify({ type: 'assistant', timestamp: '2026-08-10T09:00:00.000Z', cwd: 'D:\\p', requestId: 'r9',
          message: { id: 'm9', model: 'claude-sonnet-5', usage: { input_tokens: 5, output_tokens: 5 } } })],
        'sess-x.jsonl', { lastModified: 1754000000000 }) };
      const cache = new Map();
      const res = await parseClaudeLogsCached([real, junkFile, todosFile], null, cache);
      return { files: res.meta.files, parsedFiles: res.meta.parsedFiles, cacheSize: cache.size };
    });
    ok('scan-cache: junk and excluded-dir files filtered before counting/caching',
      junk.files === 1 && junk.parsedFiles === 1 && junk.cacheSize === 1, JSON.stringify(junk));

    // Claude Code replays messages across forked session files — the SAME message
    // (id+requestId) can legitimately appear in two different .jsonl files. The
    // top-level parseClaudeLogs dedupes via a Set spanning ALL files; the cached
    // wrapper must preserve that cross-file span, not reset it per file.
    const dup = await page.evaluate(async () => {
      const mkFileA = () => ({ path: 'projects/-D--proj2/sess-a.jsonl', file: new File(
        [JSON.stringify({ type: 'assistant', timestamp: '2026-08-12T09:00:00.000Z', cwd: 'D:\\proj2', requestId: 'rX',
          message: { id: 'mX', model: 'claude-sonnet-5', usage: { input_tokens: 100, output_tokens: 200 } } })],
        'sess-a.jsonl', { lastModified: 1754000001000 }) });
      const mkFileB = () => ({ path: 'projects/-D--proj2/sess-b.jsonl', file: new File(
        [[
          JSON.stringify({ type: 'assistant', timestamp: '2026-08-12T09:00:05.000Z', cwd: 'D:\\proj2', requestId: 'rX',
            message: { id: 'mX', model: 'claude-sonnet-5', usage: { input_tokens: 100, output_tokens: 200 } } }),
          JSON.stringify({ type: 'assistant', timestamp: '2026-08-12T09:05:00.000Z', cwd: 'D:\\proj2', requestId: 'rY',
            message: { id: 'mY', model: 'claude-sonnet-5', usage: { input_tokens: 10, output_tokens: 20 } } }),
        ].join('\n')],
        'sess-b.jsonl', { lastModified: 1754000002000 }) });
      const sumOf = (rows) => rows.reduce((t, r) => ({ in: t.in + (r.in || 0), out: t.out + (r.out || 0), msgs: t.msgs + (r.msgs || 0) }),
        { in: 0, out: 0, msgs: 0 });

      const direct = await parseClaudeLogs([mkFileB(), mkFileA()], null);
      const directTotals = sumOf(direct.rows);

      const cache = new Map();
      const c1 = await parseClaudeLogsCached([mkFileB(), mkFileA()], null, cache);
      const c1Totals = sumOf(c1.rows);
      const c2 = await parseClaudeLogsCached([mkFileB(), mkFileA()], null, cache);   // same cache, second pass
      const c2Totals = sumOf(c2.rows);

      return { directTotals, c1Totals, c2Totals };
    });
    ok('scan-cache: cross-file duplicate messages deduped through the cache',
      dup.c1Totals.in === dup.directTotals.in && dup.c1Totals.out === dup.directTotals.out && dup.c1Totals.msgs === dup.directTotals.msgs &&
      dup.c2Totals.in === dup.c1Totals.in && dup.c2Totals.out === dup.c1Totals.out && dup.c2Totals.msgs === dup.c1Totals.msgs,
      JSON.stringify(dup));

    // I6: ScanCache moved to a 'scan:v3:' key prefix. A pre-existing 'scan:'-prefixed entry
    // from before the schema change (no per-hour cache-key granularity) must miss, not be
    // served stale, under the new prefix.
    const v3 = await page.evaluate(async () => {
      await IDB.set('scan:legacy-sig', { rows: [], projects: [], msgs: 0, ids: [] });
      const got = await ScanCache.get('legacy-sig');
      await IDB.del('scan:legacy-sig');
      return { got };
    });
    ok('scan-cache: v3 key prefix invalidates pre-hour entries', v3.got == null, JSON.stringify(v3));

    // v4: several parsers changed OUTPUT for unchanged bytes (Roo/Cline inclusive tokensIn + per-request model, local:1 flags,
    // Gemini CLI tool tokens) → the key prefix is bumped again. A 'scan:v3:' entry must (a) MISS under ScanCache.get, (b) be
    // re-parsed (not served) by parseFolderCached, and (c) be DELETED by prune so IDB keeps no dead entries — while an entry
    // under the CURRENT prefix with the same signature survives the prune.
    const usageLog = fs.readFileSync(path.join(OUT, 'usage-log', 'ollama-usage.jsonl'), 'utf8');
    const v4 = await page.evaluate(async (text) => {
      const tmp = { id: 'tmp-v4', platform: 'TmpV4', parser: 'parseUsageLoggerJsonl', patterns: [/\.jsonl$/i] };
      const file = new File([text], 'ollama-usage.jsonl', { lastModified: 1754000000000 });
      const files = () => [{ path: 'logs/ollama-usage.jsonl', file }];
      const sig = 'tmp-v4\u0001logs/ollama-usage.jsonl\u0001' + file.size + '\u00011754000000000';   // exactly what parseFolderCached computes
      const stale = { rows: [{ d: '2026-01-01', platform: 'TmpV4', model: 'stale', in: 1, cw: 0, cr: 0, out: 1, msgs: 1 }], projects: [], msgs: 1, ids: [] };
      await IDB.set('scan:v3:' + sig, stale);
      const getMiss = (await ScanCache.get(sig)) == null;                       // (a) v3 entry not served under the current prefix
      const res = await parseFolderCached(tmp, files(), null, ScanCache);      // (b) parser runs; (c) prune sweeps the v3 key
      const keys = await IDB.keys('scan:');
      const cur = keys.filter(k => k.endsWith(sig));
      const out = { getMiss, parsed: res.meta.parsedFiles, cached: res.meta.cachedFiles, msgs: res.meta.msgs, v3Gone: !keys.includes('scan:v3:' + sig),
        curKeys: cur, curKept: cur.length === 1 && !cur[0].startsWith('scan:v3:') };
      // and prune alone (the public sweep) with the current key in `keep`: v3 twin deleted, current twin kept
      await IDB.set('scan:v3:' + sig, stale);
      await ScanCache.prune(new Set([sig]), 'tmp-v4\u0001');
      const keys2 = await IDB.keys('scan:');
      out.pruneV3Gone = !keys2.includes('scan:v3:' + sig); out.pruneCurKept = cur.length === 1 && keys2.includes(cur[0]);
      for (const k of keys2) if (k.endsWith(sig)) await IDB.del(k);   // cleanup
      return out;
    }, usageLog);
    ok('scan-cache: v4 prefix — a v3 entry misses, is re-parsed (parsedFiles=1, cachedFiles=0) and swept from IDB; the current-prefix twin is kept',
      v4.getMiss && v4.parsed === 1 && v4.cached === 0 && v4.msgs === 3 && v4.v3Gone && v4.curKept && v4.pruneV3Gone && v4.pruneCurKept, JSON.stringify(v4));
    // v6 (Plan 5 review, item 1): T3 books Codex per-turn last_token_usage (output changed for unchanged bytes) and T2's dupIds / dupOnly
    // entries need a rewrite → the prefix is bumped to 'scan:v7:'. Mirror of the v3→v4 check: a 'scan:v5:' entry must (a) MISS under
    // ScanCache.get, (b) be re-parsed by parseFolderCached and (c) be DELETED by prune, while the current-prefix twin survives.
    const v6 = await page.evaluate(async (text) => {
      const tmp = { id: 'tmp-v6', platform: 'TmpV6', parser: 'parseUsageLoggerJsonl', patterns: [/\.jsonl$/i] };
      const file = new File([text], 'ollama-usage.jsonl', { lastModified: 1754000000000 });
      const files = () => [{ path: 'logs/ollama-usage.jsonl', file }];
      const sig = 'tmp-v6\u0001logs/ollama-usage.jsonl\u0001' + file.size + '\u00011754000000000';   // exactly what parseFolderCached computes
      const stale = { rows: [{ d: '2026-01-01', platform: 'TmpV6', model: 'stale', in: 1, cw: 0, cr: 0, out: 1, msgs: 1 }], projects: [], msgs: 1, ids: [] };
      await IDB.set('scan:v5:' + sig, stale);
      const getMiss = (await ScanCache.get(sig)) == null;                       // (a) v5 entry not served under the current prefix
      const res = await parseFolderCached(tmp, files(), null, ScanCache);      // (b) parser runs; (c) prune sweeps the v5 key
      const keys = await IDB.keys('scan:');
      const cur = keys.filter(k => k.endsWith(sig));
      const out = { ver: SCAN_CACHE_VER, getMiss, parsed: res.meta.parsedFiles, cached: res.meta.cachedFiles, msgs: res.meta.msgs, v5Gone: !keys.includes('scan:v5:' + sig),
        curKeys: cur, curKept: cur.length === 1 && cur[0].startsWith('scan:v7:') };
      // and prune alone (the public sweep) with the current key in `keep`: v5 twin deleted, current twin kept
      await IDB.set('scan:v5:' + sig, stale);
      await ScanCache.prune(new Set([sig]), 'tmp-v6\u0001');
      const keys2 = await IDB.keys('scan:');
      out.pruneV5Gone = !keys2.includes('scan:v5:' + sig); out.pruneCurKept = cur.length === 1 && keys2.includes(cur[0]);
      for (const k of keys2) if (k.endsWith(sig)) await IDB.del(k);   // cleanup
      return out;
    }, usageLog);
    ok('scan-cache: current prefix (v7 — Plan 9 B1; v6 was the Plan 5 review) — SCAN_CACHE_VER is scan:v7:, a v5 entry misses, is re-parsed (parsedFiles=1, cachedFiles=0) and swept from IDB; the current-prefix twin is kept',
      v6.ver === 'scan:v7:' && v6.getMiss && v6.parsed === 1 && v6.cached === 0 && v6.msgs === 3 && v6.v5Gone && v6.curKept && v6.pruneV5Gone && v6.pruneCurKept, JSON.stringify(v6));

    // Cline/Roo: the model comes from the SIBLING task_metadata.json, so a changed sibling must invalidate the
    // cached ui_messages.json rows (signature = main file + same-dir sibling size/lastModified), while an
    // unchanged pair is still a cache hit.
    const clA = fs.readFileSync(path.join(OUT, 'cline', 'tasks', '1786352400000', 'ui_messages.json'), 'utf8');
    const clM = fs.readFileSync(path.join(OUT, 'cline', 'tasks', '1786352400000', 'task_metadata.json'), 'utf8');
    const sib = await page.evaluate(async (a, m) => {
      const c = connectorById('cline');
      const ui = () => ({ path: 'tasks/1786352400000/ui_messages.json', file: new File([a], 'ui_messages.json', { lastModified: 1754000000000 }) });
      const meta = (txt, lm) => ({ path: 'tasks/1786352400000/task_metadata.json', file: new File([txt], 'task_metadata.json', { lastModified: lm }) });
      const m2 = m.replace('claude-sonnet-4.5', 'claude-opus-4.1-changed');   // different content → different size
      const cache = new Map();
      const r1 = await parseFolderCached(c, [ui(), meta(m, 1754000000000)], null, cache);
      const r2 = await parseFolderCached(c, [ui(), meta(m, 1754000000000)], null, cache);        // unchanged pair → hit
      const r3 = await parseFolderCached(c, [ui(), meta(m2, 1754000000001)], null, cache);       // sibling changed → miss, new model
      const r4 = await parseFolderCached(c, [ui(), meta(m2, 1754000000001)], null, cache);       // and cached again
      return { p1: r1.meta.parsedFiles, c2: r2.meta.cachedFiles, p2: r2.meta.parsedFiles, p3: r3.meta.parsedFiles, c4: r4.meta.cachedFiles,
        m1: r1.rows[0] && r1.rows[0].model, m3: r3.rows[0] && r3.rows[0].model, m4: r4.rows[0] && r4.rows[0].model, files: r3.meta.files };
    }, clA, clM);
    ok('scan-cache: cline sibling task_metadata.json change invalidates the cached ui_messages rows (miss → new model); unchanged pair still hits',
      sib.p1 === 1 && sib.c2 === 1 && sib.p2 === 0 && sib.p3 === 1 && sib.c4 === 1 && sib.m1 === 'claude-sonnet-4.5' && sib.m3 === 'claude-opus-4.1-changed' && sib.m4 === 'claude-opus-4.1-changed' && sib.files === 1,
      JSON.stringify(sib));

    // v5 Task 2 — duplicate-only files. B's ids are ALL claimed by A (the same session logged twice: a copy, a rotated log).
    // B must be cached as { dupOnly, dupIds } — NOT as a plain empty entry — so that when A later disappears the survivor
    // B is a MISS (re-parsed) and its usage appears. sess-aaa also carries an IN-FILE duplicate line (m1:r1 twice): a
    // file's own ids are never its dupIds, so A stays a normal entry and a plain hit on the next scan.
    const dupOnly = await page.evaluate(async (text) => {
      const mk = (name) => ({ path: 'projects/-D--proj3/' + name, file: new File([text], name, { lastModified: 1754000003000 }) });
      const sumOf = (rows) => rows.reduce((t, r) => ({ in: t.in + (r.in || 0), out: t.out + (r.out || 0), msgs: t.msgs + (r.msgs || 0) }), { in: 0, out: 0, msgs: 0 });
      const entryOf = (cache, name) => cache.get([...cache.keys()].find(k => k.includes(name))) || {};
      const cache = new Map();
      const r1 = await parseClaudeLogsCached([mk('sess-a.jsonl'), mk('sess-b.jsonl')], null, cache);
      const a = entryOf(cache, 'sess-a.jsonl'), b = entryOf(cache, 'sess-b.jsonl');
      const r1b = await parseClaudeLogsCached([mk('sess-a.jsonl'), mk('sess-b.jsonl')], null, cache);   // unchanged pair → two hits, same totals
      const r2 = await parseClaudeLogsCached([mk('sess-b.jsonl')], null, cache);                        // A gone → B is the survivor: MISS, rows present
      const r3 = await parseClaudeLogsCached([mk('sess-b.jsonl')], null, cache);                        // and a hit again, rows kept
      return { p1: r1.meta.parsedFiles, t1: sumOf(r1.rows),
        bDupOnly: b.dupOnly === true, bRows: (b.rows || []).length, bIds: (b.ids || []).length, bDupIds: Array.isArray(b.dupIds) ? b.dupIds.slice().sort() : null,
        aDupOnly: !!a.dupOnly, aIds: (a.ids || []).length, aDupIds: Array.isArray(a.dupIds) ? a.dupIds.length : 0,
        p1b: r1b.meta.parsedFiles, c1b: r1b.meta.cachedFiles, t1b: sumOf(r1b.rows),
        p2: r2.meta.parsedFiles, c2: r2.meta.cachedFiles, t2: sumOf(r2.rows), p3: r3.meta.parsedFiles, c3: r3.meta.cachedFiles, t3: sumOf(r3.rows) };
    }, sessText);
    const sameTotals = (x, y) => x.in === y.in && x.out === y.out && x.msgs === y.msgs;
    ok('scan-cache: a duplicate-only file is cached as { dupOnly, dupIds } with rows [] / ids []; its twin (in-file duplicate, own ids) stays a normal entry; the pair counts once and both hit on the next scan',
      dupOnly.p1 === 2 && dupOnly.t1.in === 110 && dupOnly.t1.out === 220 && dupOnly.t1.msgs === 2 &&
      dupOnly.bDupOnly && dupOnly.bRows === 0 && dupOnly.bIds === 0 && JSON.stringify(dupOnly.bDupIds) === JSON.stringify(['m1:r1', 'm2:r2']) &&
      !dupOnly.aDupOnly && dupOnly.aIds === 2 && dupOnly.aDupIds === 0 &&
      dupOnly.p1b === 0 && dupOnly.c1b === 2 && sameTotals(dupOnly.t1b, dupOnly.t1), JSON.stringify(dupOnly));
    ok('scan-cache: when the file that claimed the ids is gone, the dupOnly survivor is a MISS (parsedFiles=1, rows present = the earlier totals) and a hit with rows afterwards',
      dupOnly.p2 === 1 && dupOnly.c2 === 0 && sameTotals(dupOnly.t2, dupOnly.t1) && dupOnly.p3 === 0 && dupOnly.c3 === 1 && sameTotals(dupOnly.t3, dupOnly.t1), JSON.stringify(dupOnly));

    // Same rule for a PARTIALLY duplicated file (no dupOnly flag): B = { mX (claimed by A), mY (own) } → ids [mY:rY], dupIds [mX:rX];
    // A gone → B is a miss and mX's usage reappears under B; afterwards B hits with both rows.
    const partial = await page.evaluate(async () => {
      const line = (ts, rid, mid, tin, tout) => JSON.stringify({ type: 'assistant', timestamp: ts, cwd: 'D:\proj4', requestId: rid, message: { id: mid, model: 'claude-sonnet-5', usage: { input_tokens: tin, output_tokens: tout } } });
      const mkA = () => ({ path: 'projects/-D--proj4/sess-a.jsonl', file: new File([line('2026-08-12T09:00:00.000Z', 'rX', 'mX', 100, 200)], 'sess-a.jsonl', { lastModified: 1754000001000 }) });
      const mkB = () => ({ path: 'projects/-D--proj4/sess-b.jsonl', file: new File([[line('2026-08-12T09:00:05.000Z', 'rX', 'mX', 100, 200), line('2026-08-12T09:05:00.000Z', 'rY', 'mY', 10, 20)].join('\n')], 'sess-b.jsonl', { lastModified: 1754000002000 }) });
      const sumOf = (rows) => rows.reduce((t, r) => ({ in: t.in + (r.in || 0), out: t.out + (r.out || 0), msgs: t.msgs + (r.msgs || 0) }), { in: 0, out: 0, msgs: 0 });
      const cache = new Map();
      const r1 = await parseClaudeLogsCached([mkA(), mkB()], null, cache);
      const b = cache.get([...cache.keys()].find(k => k.includes('sess-b.jsonl'))) || {};
      const r2 = await parseClaudeLogsCached([mkB()], null, cache);
      const r3 = await parseClaudeLogsCached([mkB()], null, cache);
      return { t1: sumOf(r1.rows), bIds: b.ids, bDupIds: b.dupIds, bDupOnly: !!b.dupOnly, bRows: (b.rows || []).length,
        p2: r2.meta.parsedFiles, c2: r2.meta.cachedFiles, t2: sumOf(r2.rows), p3: r3.meta.parsedFiles, c3: r3.meta.cachedFiles, t3: sumOf(r3.rows) };
    });
    ok('scan-cache: a partially duplicated file records its skipped ids (ids [mY:rY], dupIds [mX:rX], not dupOnly, own rows kept) and is re-parsed once its claimant is gone',
      partial.t1.in === 110 && partial.t1.out === 220 && partial.t1.msgs === 2 && JSON.stringify(partial.bIds) === JSON.stringify(['mY:rY']) && JSON.stringify(partial.bDupIds) === JSON.stringify(['mX:rX']) &&
      !partial.bDupOnly && partial.bRows === 1 && partial.p2 === 1 && partial.c2 === 0 && sameTotals(partial.t2, partial.t1) && partial.p3 === 0 && partial.c3 === 1 && sameTotals(partial.t3, partial.t1), JSON.stringify(partial));
    // Plan 5 review m4: dupIds are capped at 5 000 per entry. A copy of a 5 001-message session is cached with 5 000 dupIds and
    // dupTruncated: true (still dupOnly) — and a truncated entry is an UNCONDITIONAL miss (the list cannot prove every skipped id is
    // still claimed), so it is re-parsed on every scan while its twin stays a normal hit; a hand-seeded dupTruncated entry misses too.
    const capped = await page.evaluate(async () => {
      const line = (i) => JSON.stringify({ type: 'assistant', timestamp: '2026-08-12T09:00:00.000Z', cwd: 'D:/proj5', requestId: 'r' + i, message: { id: 'm' + i, model: 'claude-sonnet-5', usage: { input_tokens: 1, output_tokens: 2 } } });
      const text = Array.from({ length: 5001 }, (_, i) => line(i)).join('\n');
      const mk = (name, lm) => ({ path: 'projects/-D--proj5/' + name, file: new File([text], name, { lastModified: lm }) });
      const sumOf = (rows) => rows.reduce((t, r) => ({ in: t.in + (r.in || 0), out: t.out + (r.out || 0), msgs: t.msgs + (r.msgs || 0) }), { in: 0, out: 0, msgs: 0 });
      const cache = new Map();
      const r1 = await parseClaudeLogsCached([mk('sess-a.jsonl', 1754000001000), mk('sess-b.jsonl', 1754000002000)], null, cache);
      const b = cache.get([...cache.keys()].find(k => k.includes('sess-b.jsonl'))) || {};
      const r2 = await parseClaudeLogsCached([mk('sess-a.jsonl', 1754000001000), mk('sess-b.jsonl', 1754000002000)], null, cache);   // A hits, B (truncated) misses again
      // a seeded entry flagged dupTruncated (no dupIds at all) is a miss on its own
      const cache2 = new Map();
      await parseClaudeLogsCached([mk('sess-a.jsonl', 1754000001000)], null, cache2);
      const k = [...cache2.keys()][0]; cache2.set(k, { ...cache2.get(k), dupTruncated: true });
      const r3 = await parseClaudeLogsCached([mk('sess-a.jsonl', 1754000001000)], null, cache2);
      return { t1: sumOf(r1.rows), p1: r1.meta.parsedFiles, bDupIds: Array.isArray(b.dupIds) ? b.dupIds.length : null, bTrunc: b.dupTruncated === true, bDupOnly: b.dupOnly === true, bIds: (b.ids || []).length,
        p2: r2.meta.parsedFiles, c2: r2.meta.cachedFiles, t2: sumOf(r2.rows), p3: r3.meta.parsedFiles, c3: r3.meta.cachedFiles, t3: sumOf(r3.rows) };
    });
    ok('scan-cache: dupIds are capped at 5 000 — a 5 001-message copy is cached { dupOnly, dupIds: 5000, dupTruncated: true } and re-parsed on the next scan (parsedFiles=1, cachedFiles=1, totals unchanged: in=5001 out=10002 msgs=5001)',
      capped.p1 === 2 && capped.t1.in === 5001 && capped.t1.out === 10002 && capped.t1.msgs === 5001 && capped.bDupIds === 5000 && capped.bTrunc && capped.bDupOnly && capped.bIds === 0
      && capped.p2 === 1 && capped.c2 === 1 && sameTotals(capped.t2, capped.t1), JSON.stringify(capped));
    ok('scan-cache: an entry flagged dupTruncated is an unconditional miss (parsedFiles=1, cachedFiles=0, rows re-derived)',
      capped.p3 === 1 && capped.c3 === 0 && sameTotals(capped.t3, capped.t1), JSON.stringify({ p3: capped.p3, c3: capped.c3, t3: capped.t3 }));

    // ---- A0 #14: parseClaudeLogs runs every count through finTok — string counts are numbers, never concatenated ----
    const strCounts = await page.evaluate(async () => {
      const mk = (lines) => ({ path: 'projects/-D--p/sess-s.jsonl', file: new File([lines.map(o => JSON.stringify(o)).join('\n')], 'sess-s.jsonl', { lastModified: 1754000000000 }) });
      const res = await parseClaudeLogs([mk([
        { type: 'assistant', timestamp: '2026-08-10T09:00:00.000Z', requestId: 'r1', message: { id: 'm1', model: 'claude-sonnet-5', usage: { input_tokens: '10', output_tokens: '20', cache_read_input_tokens: 'abc', cache_creation_input_tokens: -5 } } },
        { type: 'assistant', timestamp: '2026-08-10T09:01:00.000Z', requestId: 'r2', message: { id: 'm2', model: 'claude-sonnet-5', usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 7 } } },
      ])], null);
      const t = res.rows.reduce((a, r) => ({ in: a.in + r.in, out: a.out + r.out, cr: a.cr + r.cr, cw: a.cw + r.cw }), { in: 0, out: 0, cr: 0, cw: 0 });
      return { ...t, types: res.rows.map(r => typeof r.in + typeof r.out), proj: res.projects.map(p => [typeof p.in, p.in]) };
    });
    ok('parseClaudeLogs (A0 #14): string / garbage / negative counts go through finTok — in=15 out=21 cr=7 cw=0 as numbers (no "010" concatenation), project rows numeric too',
      strCounts.in === 15 && strCounts.out === 21 && strCounts.cr === 7 && strCounts.cw === 0 && strCounts.types.every(t => t === 'numbernumber') && strCounts.proj.every(([t, v]) => t === 'number' && v === 15), JSON.stringify(strCounts));

    // ---- A0 #13: a failed Claude Code scan is attention on the card (err on the entry); the walker counts files it could not open ----
    const scanErr = await page.evaluate(async () => {
      Store.sources = {}; Store.billed = {}; Store.projects = []; Store.connectors = {};
      const orig = window.parseClaudeLogsCached;
      window.parseClaudeLogsCached = async () => { throw new Error('IndexedDB gone'); };
      await App.scanLocalFiles([{ path: 'projects/-D--p/sess-x.jsonl', file: new File(['{}'], 'sess-x.jsonl', { lastModified: 1754000000000 }) }]);
      const viaFiles = { err: (Store.connectors.local || {}).err || null, status: Store.connectorStatus(connectorById('local')), text: document.getElementById('local-status').textContent };
      window.parseClaudeLogsCached = orig; Store.connectors = {};
      const handleOf = (entries) => ({ entries: async function* () { for (const e of entries) yield e; } });
      const fileHandle = (text) => ({ kind: 'file', getFile: async () => new File([text], 'f.jsonl', { lastModified: 1754000000000 }) });
      const broken = { kind: 'file', getFile: async () => { throw new DOMException('The requested file could not be read', 'NotReadableError'); } };
      const good = JSON.stringify({ type: 'assistant', timestamp: '2026-08-10T09:00:00.000Z', requestId: 'r1', message: { id: 'm1', model: 'claude-sonnet-5', usage: { input_tokens: 10, output_tokens: 20 } } });
      const dir = handleOf([['sess-a.jsonl', fileHandle(good)], ['sess-b.jsonl', broken], ['notes.txt', fileHandle('x')]]);
      const walked = await collectJsonlFromHandle(dir);
      const walk = { n: walked.length, unreadable: walked.unreadable || 0 };
      await App.scanHandle(dir);   // the same fake handle through the card's own scan
      const viaHandle = { text: document.getElementById('local-status').textContent, err: (Store.connectors.local || {}).err || null, status: Store.connectorStatus(connectorById('local')), msgs: ((Store.sources.local || {}).meta || {}).msgs };
      window.parseClaudeLogsCached = async () => { throw new Error('IndexedDB gone'); };
      await App.scanHandle(dir);
      const handleErr = { err: (Store.connectors.local || {}).err || null, status: Store.connectorStatus(connectorById('local')) };
      window.parseClaudeLogsCached = orig;
      Store.sources = {}; Store.billed = {}; Store.projects = []; Store.connectors = {}; Store.persist(); App._render();
      return { viaFiles, walk, viaHandle, handleErr };
    });
    ok('scan (A0 #13): a throwing Claude Code scan sets err on the local entry (warn) through scanLocalFiles AND scanHandle ("Scan failed: IndexedDB gone")',
      /IndexedDB gone/.test(scanErr.viaFiles.err || '') && scanErr.viaFiles.status === 'warn' && /Scan failed: IndexedDB gone/.test(scanErr.viaFiles.text) && /IndexedDB gone/.test(scanErr.handleErr.err || '') && scanErr.handleErr.status === 'warn', JSON.stringify(scanErr));
    ok('scan (A0 #13): collectJsonlFromHandle counts a file whose getFile() throws (1 read, unreadable 1) and scanHandle reports it ("1 file(s) unreadable") beside the 1 message that landed',
      scanErr.walk.n === 1 && scanErr.walk.unreadable === 1 && scanErr.viaHandle.msgs === 1 && /1 file\(s\) unreadable/.test(scanErr.viaHandle.text) && scanErr.viaHandle.err === null, JSON.stringify(scanErr));
    // ---- perf (startup load): ONE IndexedDB connection per tab (each IDB call used to open — and leak — its own), and a warm
    // folder scan reads its connector's cache entries in ONE range read (ScanCache.preload) instead of one IDB.get per file ----
    const conn = await page.evaluate(async () => {
      const realOpen = indexedDB.open;
      let opens = 0;
      indexedDB.open = function (...a) { opens++; return realOpen.apply(this, a); };
      try {
        IDB._db = null;   // start from a fresh connection so the count is deterministic
        for (let i = 0; i < 10; i++) { await ScanCache.set('tmp-conn\u0001f' + i + '\u00011\u00011', { rows: [], projects: [], msgs: i, ids: [] }); await ScanCache.get('tmp-conn\u0001f' + i + '\u00011\u00011'); }
        const after20 = opens;
        (await IDB.open()).onversionchange();   // another tab asks to upgrade: the connection closes and the next call reopens
        const got = await ScanCache.get('tmp-conn\u0001f3\u00011\u00011');
        const afterReset = opens;
        await IDB.keys('scan:');
        return { after20, afterReset, msgs: got && got.msgs, afterKeys: opens };
      } finally {
        indexedDB.open = realOpen;
        for (const k of await IDB.keys('scan:')) if (k.includes('tmp-conn\u0001')) await IDB.del(k);
      }
    });
    ok('scan-cache (perf): 20 sequential ScanCache set/get calls share ONE IndexedDB connection (1 open, not 20); after a versionchange closes it the next call reopens once and still reads the stored entry',
      conn.after20 === 1 && conn.afterReset === 2 && conn.msgs === 3 && conn.afterKeys === 2, JSON.stringify(conn));

    const pre = await page.evaluate(async () => {
      const tmp = { id: 'tmp-pre', platform: 'TmpPre', parser: 'parseUsageLoggerJsonl', patterns: [/\.jsonl$/i] };
      const files = () => Array.from({ length: 12 }, (_, i) => ({ path: 'logs/u' + String(i).padStart(2, '0') + '.jsonl', file: new File(
        [[0, 1, 2].map(j => JSON.stringify({ ts: '2026-08-' + String(10 + (i % 5)).padStart(2, '0') + 'T0' + j + ':00:00.000Z', model: 'm' + (i % 3), in: 10 * i + j, out: i + j + 1 })).join('\n')],
        'u' + i + '.jsonl', { lastModified: 1754000000000 + i }) }));
      const pick = (r) => JSON.stringify({ rows: r.rows, projects: r.projects, msgs: r.meta.msgs, lines: r.meta.lines, badLines: r.meta.badLines, files: r.meta.files });
      const cleanup = async () => { for (const k of await IDB.keys('scan:')) if (k.includes('tmp-pre\u0001') || k.includes('tmp-prx\u0001')) await IDB.del(k); };
      await cleanup();
      const direct = await parseUsageLoggerJsonl(files(), null, new Set(), tmp);
      const map = new Map();
      const m1 = await parseFolderCached(tmp, files(), null, map), m2 = await parseFolderCached(tmp, files(), null, map);
      const cold = await parseFolderCached(tmp, files(), null, ScanCache);
      const realGet = ScanCache.get; let gets = 0;
      ScanCache.get = function (...a) { gets++; return realGet.apply(this, a); };
      let warm;
      try { warm = await parseFolderCached(tmp, files(), null, ScanCache); } finally { ScanCache.get = realGet; }
      // scoping: another connector's entry and an older-version twin stay out of this connector's preload
      const sig0 = 'tmp-pre\u0001logs/u00.jsonl\u0001x\u0001y';
      await IDB.set('scan:v6:' + sig0, { rows: [], projects: [], msgs: 0, ids: [] });
      await IDB.set(SCAN_CACHE_VER + 'tmp-prx\u0001logs/u00.jsonl\u00011\u00011', { rows: [], projects: [], msgs: 0, ids: [] });
      const own = (await IDB.keys(SCAN_CACHE_VER + 'tmp-pre\u0001')).map(k => k.slice(SCAN_CACHE_VER.length));
      const map2 = await ScanCache.preload('tmp-pre\u0001');
      const scoped = { size: map2 && map2.size, own: own.length, same: !!map2 && own.every(k => map2.has(k)), foreign: !!map2 && [...map2.keys()].some(k => !k.startsWith('tmp-pre\u0001')) };
      // a failed open: preload answers null and the scan falls back to the per-file reads with the same result
      const realOpen = IDB.open; let failOnce = true;
      IDB.open = function () { if (failOnce) { failOnce = false; return Promise.reject(new Error('blocked')); } return realOpen.apply(this); };
      let failPre, fallback;
      try { failPre = await ScanCache.preload('tmp-pre\u0001'); failOnce = true; fallback = await parseFolderCached(tmp, files(), null, ScanCache); }
      finally { IDB.open = realOpen; }
      await cleanup();
      return { direct: pick(direct), m1: pick(m1), m2: pick(m2), cold: pick(cold), warm: pick(warm), fallback: pick(fallback),
        coldMeta: [cold.meta.parsedFiles, cold.meta.cachedFiles], warmMeta: [warm.meta.parsedFiles, warm.meta.cachedFiles], fallbackMeta: [fallback.meta.parsedFiles, fallback.meta.cachedFiles],
        m2Meta: [m2.meta.parsedFiles, m2.meta.cachedFiles], gets, scoped, failPre };
    });
    ok('scan-cache (perf): a warm ScanCache scan of 12 files reads its entries in one preload — 0 per-file ScanCache.get calls, cachedFiles 12, parsedFiles 0',
      pre.gets === 0 && pre.warmMeta[0] === 0 && pre.warmMeta[1] === 12 && pre.coldMeta[0] === 12 && pre.coldMeta[1] === 0, JSON.stringify({ gets: pre.gets, cold: pre.coldMeta, warm: pre.warmMeta }));
    const sum = (rows) => JSON.stringify(rows.reduce((t, r) => [t[0] + r.in, t[1] + r.out, t[2] + r.msgs], [0, 0, 0]));   // the uncached parse aggregates across files, so compare totals
    ok('scan-cache (perf): preloaded results equal the Map-cache passes and the uncached parse (rows, projects, msgs, lines) byte for byte; totals equal the uncached parse',
      pre.warm === pre.cold && pre.warm === pre.m2 && pre.warm === pre.m1 && pre.m2Meta[1] === 12 && JSON.parse(pre.warm).rows.length > 0
      && sum(JSON.parse(pre.warm).rows) === sum(JSON.parse(pre.direct).rows), JSON.stringify({ warm: pre.warm.slice(0, 300), direct: pre.direct.slice(0, 300) }));
    ok('scan-cache (perf): ScanCache.preload returns exactly the current-version entries of its own connector (no other connector, no older-version twin)',
      pre.scoped.size === 12 && pre.scoped.own === 12 && pre.scoped.same && !pre.scoped.foreign, JSON.stringify(pre.scoped));
    ok('scan-cache (perf): a failed IndexedDB open makes preload answer null and the scan falls back to per-file reads with the same result',
      pre.failPre === null && pre.fallback === pre.warm && pre.fallbackMeta[1] === 12, JSON.stringify({ failPre: pre.failPre, meta: pre.fallbackMeta }));
  } finally {
    await page.close();
  }
}
