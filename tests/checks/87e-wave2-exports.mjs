import fs from 'node:fs';
import path from 'node:path';
import { openDashboard, OUT } from '../lib/harness.mjs';

const read = (...p) => fs.readFileSync(path.join(OUT, ...p), 'utf8');
const b64 = (...p) => fs.readFileSync(path.join(OUT, ...p)).toString('base64');   // binary fixtures cross into the page as base64 → Uint8Array → File
const near = (a, b) => Math.abs(a - b) < 1e-9;

export async function run({ browser, ok }) {
  const { page } = await openDashboard(browser);
  try {
    // ---- T8a: readZipEntries round-trip (stored + deflate-raw + unsupported method + not-a-zip) ----
    const zr = await page.evaluate(async (b) => {
      const file = new File([Uint8Array.from(atob(b), ch => ch.charCodeAt(0))], 'mini.zip', { type: 'application/zip' });
      const entries = await readZipEntries(file);
      const out = { names: entries.map(e => e.name), sizes: entries.map(e => e.size), t0: await entries[0].text(), t1len: (await entries[1].text()).length, b1len: (await entries[1].bytes()).length, b1first: (await entries[1].bytes())[0] };
      try { await entries[2].bytes(); out.err = null; } catch (e) { out.err = e.message; }
      try { await readZipEntries(new File(['this is not a zip archive at all, just forty-odd bytes of text'], 'x.zip')); out.notZip = null; } catch (e) { out.notZip = e.message; }
      return out;
    }, b64('wave2', 'zip', 'mini.zip'));
    // A0 #22: the declared (central-directory) size bounds the inflate — a lying header cannot make a tiny archive allocate without limit
    const zb = await page.evaluate(async (b) => {
      const bytes = Uint8Array.from(atob(b), ch => ch.charCodeAt(0));
      const dv = new DataView(bytes.buffer);
      let patched = 0;
      for (let p = 0; p + 46 <= bytes.length; p++) {   // every central-directory record whose name is data/long.txt (deflated, 3000 bytes) now claims 100 bytes
        if (dv.getUint32(p, true) !== 0x02014b50) continue;
        const n = dv.getUint16(p + 28, true), name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + n));
        if (name === 'data/long.txt') { dv.setUint32(p + 24, 100, true); patched++; }
      }
      const entries = await readZipEntries(new File([bytes], 'lying.zip', { type: 'application/zip' }));
      const e = entries.find(x => x.name === 'data/long.txt');
      let err = null, got = null; try { got = (await e.bytes()).length; } catch (x) { err = x.message; }
      const stillOk = await entries.find(x => x.name === 'hello.txt').text();
      return { patched, size: e.size, got, err, stillOk };
    }, b64('wave2', 'zip', 'mini.zip'));
    ok('zip (A0 #22): an entry whose central directory claims 100 bytes but inflates to 3000 is refused while inflating ("inflates past its declared size"), nothing returned; the other entries still read',
      zb.patched === 1 && zb.size === 100 && zb.got === null && /inflates past its declared size/.test(zb.err || '') && zb.stillOk === 'hello zip', JSON.stringify(zb));
    ok('zip: central-directory reader lists entries, inflates deflate-raw (3000 chars, first byte "a"=97) and reads stored text; unsupported method throws the documented error; non-ZIP throws',
      JSON.stringify(zr.names) === JSON.stringify(['hello.txt', 'data/long.txt', 'weird.bin']) && JSON.stringify(zr.sizes) === JSON.stringify([9, 3000, 1]) && zr.t0 === 'hello zip'
      && zr.t1len === 3000 && zr.b1len === 3000 && zr.b1first === 97 && /unsupported method/.test(zr.err || '') && /Not a ZIP/.test(zr.notZip || ''), JSON.stringify(zr));

    // ---- T8b: DeepSeek API — balance validate (direct fetcher + key driver), monthly usage ZIP (exact), month merge, loose CSVs, header sniffs, ZIP fallbacks ----
    const ds = await page.evaluate(async (zJul, zAug, amountAugCsv, costAugCsv, zMini, zGpt) => {
      Store.sources = {}; Store.billed = {}; Store.projects = []; Store.connectors = {};
      App._drill = null; App.filters.hiddenPlatforms = new Set(); LS.del('view'); View.load();
      const c = connectorById('deepseek');
      const toFile = (b, name) => new File([Uint8Array.from(atob(b), ch => ch.charCodeAt(0))], name, { type: 'application/zip' });
      const sum = (rows) => rows.reduce((a, r) => ({ in: a.in + r.in, cr: a.cr + r.cr, out: a.out + r.out, msgs: a.msgs + r.msgs }), { in: 0, cr: 0, out: 0, msgs: 0 });
      const src = () => Store.sources['deepseek-usage-zip'];
      const billedSum = () => Store.billedRows('deepseek-usage-zip').reduce((a, b) => a + b.amount, 0);
      const note = () => document.getElementById('import-status').textContent;
      // (1) balance fetcher, direct: Bearer header, string numbers + currency kept in the label; is_available:false is said
      const origFetch = fetchJSON;
      let seen = null;
      window.fetchJSON = async (url, headers) => { seen = { url: String(url), auth: headers && headers.Authorization }; return { is_available: true, balance_infos: [{ currency: 'USD', total_balance: '12.30', granted_balance: '0.00', topped_up_balance: '12.30' }] }; };
      try {
        const bal = await fetchDeepSeekBalance('sk-test', {}, { days: 90 });
        // (2) through the key driver (Task 2): key input → connectKey → connector label + ok status
        App.ensureSourceCard(c);
        document.getElementById('deepseek-key').value = 'sk-test';
        await App.connectKey(c);
        const viaDriver = { label: (Store.connectors.deepseek || {}).label, status: Store.connectorStatus(c), text: document.getElementById('deepseek-status').textContent };
        window.fetchJSON = async () => ({ is_available: false, balance_infos: [] });
        const empty = await fetchDeepSeekBalance('sk-test', {}, { days: 90 });
        window.fetchJSON = origFetch;
        Store.connectors = {}; document.getElementById('deepseek-key').value = '';
        // (3) July ZIP through the Imports drop zone → rows under deepseek-usage-zip (platform DeepSeek API), billed from the cost CSV, deepseek card connected
        await App.handleImportFiles([toFile(zJul, 'usage-2026-07.zip')]);
        const jul = { t: sum(src().rows), buckets: src().rows.length, platforms: [...new Set(src().rows.map(r => r.platform))], models: [...new Set(src().rows.map(r => r.model))].sort(),
          billed: Store.billedRows('deepseek-usage-zip'), meta: src().meta, note: note(), status: Store.connectorStatus(c), label: (Store.connectors.deepseek || {}).label || '', est: src().rows.some(r => r.est) };
        // (4) August ZIP → merges by (day, model) / day — July is kept
        await App.handleImportFiles([toFile(zAug, 'usage-2026-08.zip')]);
        const aug = { t: sum(src().rows), buckets: src().rows.length, billedDays: Store.billedRows('deepseek-usage-zip').map(b => b.d), billedSum: billedSum(), metaRows: src().meta.rows, metaFiles: src().meta.files };
        // (5) the same August CSVs dropped loose → same keys replace, nothing doubles; the generic csv source is untouched
        await App.handleImportFiles([new File([amountAugCsv], 'amount-2026-08.csv', { type: 'text/csv' }), new File([costAugCsv], 'cost-2026-08.csv', { type: 'text/csv' })]);
        const loose = { t: sum(src().rows), buckets: src().rows.length, billedSum: billedSum(), notes: (note().match(/DeepSeek API usage export/g) || []).length, genericUntouched: !Store.sources.csv, metaRows: src().meta.rows, metaFiles: src().meta.files };
        // (6) header sniffs + the wide / priced shapes
        const head = (s) => (parseCSV(s.split(/\r?\n/, 1)[0])[0] || []).map(h => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
        const wide = 'date,model,input_tokens,cache_hit_tokens,output_tokens,requests\n2026-08-12,deepseek-chat,1000,400,100,5\n';   // input is the total → uncached = 1000 − 400 = 600
        const wideRes = parseDeepSeekAmountCSV(wide);
        const priced = parseDeepSeekAmountCSV('utc_date,model,api_key_name,type,price,amount\n20260812,deepseek-chat,k,output_tokens,0.0000011,1000\n20260812,deepseek-chat,k,request_count,,4\n');   // 0.0000011 × 1000 = 0.0011
        const sniff = { wide: isDeepSeekAmountCSV(head(wide), 'x.csv'), generic: isDeepSeekAmountCSV(['date', 'platform', 'model', 'input_tokens', 'output_tokens'], 'x.csv'),
          genericCost: isDeepSeekCostCSV(['date', 'platform', 'model', 'cost_usd'], 'x.csv'), cursor: isDeepSeekAmountCSV(['date', 'kind', 'model', 'max_mode', 'input_w_cache_write', 'input_w_o_cache_write', 'cache_read', 'output_tokens', 'total_tokens'], 'usage-events.csv'),
          byName: isDeepSeekCostCSV(['utc_date', 'model', 'api_key_name', 'currency', 'cost'], 'cost-2026-07.csv'),
          wideT: sum(wideRes.rows), wideShape: wideRes.meta.shape, priced: priced.billed, pricedT: sum(priced.rows), pricedShape: priced.meta.shape };
        // (7) a ZIP with nothing we know → honest note, nothing imported, imports card stays off
        Store.sources = {}; Store.connectors = {}; Store.billed = {};
        await App.handleImportFiles([toFile(zMini, 'mini.zip')]);
        const none = { note: note(), imports: Store.connectors.imports === undefined, sources: Object.keys(Store.sources).length };
        // (8) a ChatGPT export ZIP as downloaded (conversations.json inside) → the ChatGPT branch; user.json / chat.html are skipped quietly
        await App.handleImportFiles([toFile(zGpt, 'chatgpt-export.zip')]);
        const gpt = { t: Store.sources.chatgpt ? sum(Store.sources.chatgpt.rows) : null, model: Store.sources.chatgpt && Store.sources.chatgpt.rows[0].model, note: note(), imports: !!Store.connectors.imports };
        const reg = { kind: c.kind, fetch: c.fetch, cat: c.category, platform: c.platform, srcIds: c.srcIds, quality: c.quality, keyLS: c.keyLS,
          copy: /Export monthly data/.test(c.qualityNote) && /balance/i.test(c.qualityNote) && /validate-only/i.test(c.qualityNote) && /merge/i.test(c.qualityNote),
          statusEl: !!document.getElementById('deepseek-status'), accept: document.getElementById('import-files').getAttribute('accept'), inHub: !!document.querySelector('#accounts-hub .acct[data-connector="deepseek"]') };
        return { bal, seen, viaDriver, empty, jul, aug, loose, sniff, none, gpt, reg };
      } finally {
        window.fetchJSON = origFetch;
        Store.sources = {}; Store.connectors = {}; Store.billed = {}; Store.persist(); App._render();
      }
    }, b64('wave2', 'deepseek', 'usage-2026-07.zip'), b64('wave2', 'deepseek', 'usage-2026-08.zip'), read('wave2', 'deepseek', 'amount-2026-08.csv'), read('wave2', 'deepseek', 'cost-2026-08.csv'), b64('wave2', 'zip', 'mini.zip'), b64('wave2', 'zip', 'chatgpt-export.zip'));
    ok('deepseek: balance fetcher → label "balance 12.30 USD" (string numbers kept), Bearer auth on api.deepseek.com/user/balance, detail says no usage history; key driver lands the label + ok; is_available:false reads "no balance"',
      ds.bal.label === 'balance 12.30 USD' && /total 12.30/.test(ds.bal.detail) && /no usage history/i.test(ds.bal.detail) && /api\.deepseek\.com\/user\/balance/.test(ds.seen.url) && ds.seen.auth === 'Bearer sk-test'
      && /balance 12.30 USD/.test(ds.viaDriver.label || '') && ds.viaDriver.status === 'ok' && /Connected/.test(ds.viaDriver.text) && ds.empty.label === 'no balance' && /not available/i.test(ds.empty.detail), JSON.stringify({ bal: ds.bal, seen: ds.seen, viaDriver: ds.viaDriver, empty: ds.empty }));
    ok('deepseek: July usage ZIP → exact rows under deepseek-usage-zip (in=103500 cr=50000 out=28000 msgs=14; 3 day/model buckets; platform DeepSeek API; not est), billed from cost CSV (07-10 0.05, 07-11 0.021, USD), 2 values rejected, card connected via the export',
      ds.jul.t.in === 103500 && ds.jul.t.cr === 50000 && ds.jul.t.out === 28000 && ds.jul.t.msgs === 14 && ds.jul.buckets === 3 && JSON.stringify(ds.jul.platforms) === JSON.stringify(['DeepSeek API'])
      && JSON.stringify(ds.jul.models) === JSON.stringify(['deepseek-chat', 'deepseek-reasoner']) && !ds.jul.est && ds.jul.billed.length === 2 && ds.jul.billed[0].d === '2026-07-10' && near(ds.jul.billed[0].amount, 0.05) && ds.jul.billed[1].d === '2026-07-11' && near(ds.jul.billed[1].amount, 0.021)
      && ds.jul.meta.rejected === 2 && ds.jul.meta.files === 2 && ds.jul.meta.currency === 'USD' && /DeepSeek API usage export — 10 rows \(exact tokens/.test(ds.jul.note) && /billed amounts from the cost CSV in USD/.test(ds.jul.note)
      && ds.jul.status === 'ok' && /usage export/.test(ds.jul.label), JSON.stringify({ t: ds.jul.t, buckets: ds.jul.buckets, billed: ds.jul.billed, meta: ds.jul.meta, note: ds.jul.note, status: ds.jul.status, label: ds.jul.label }));
    ok('deepseek: a second month merges by day/model and by day (in=104500 cr=50200 out=28300 msgs=17; 4 buckets; 3 billed days, 0.0716) — July is kept; the same CSVs dropped loose replace their keys (nothing doubles) and leave the generic csv source alone',
      ds.aug.t.in === 104500 && ds.aug.t.cr === 50200 && ds.aug.t.out === 28300 && ds.aug.t.msgs === 17 && ds.aug.buckets === 4 && JSON.stringify(ds.aug.billedDays) === JSON.stringify(['2026-07-10', '2026-07-11', '2026-08-10']) && near(ds.aug.billedSum, 0.0716)
      && ds.loose.t.in === 104500 && ds.loose.t.msgs === 17 && ds.loose.buckets === 4 && near(ds.loose.billedSum, 0.0716) && ds.loose.notes === 2 && ds.loose.genericUntouched, JSON.stringify({ aug: ds.aug, loose: ds.loose }));
    ok('deepseek (A0 #9): meta.rows / meta.files describe the stored months, not the number of imports — July (10 rows, 2 files) + August → rows add up (files 4); re-dropping August as a loose amount CSV replaces that month\'s counts (rows unchanged, files 2 + 1 = 3) instead of inflating them',
      ds.jul.meta.rows === 10 && ds.jul.meta.files === 2 && ds.aug.metaRows > 10 && ds.aug.metaFiles === 4 && ds.loose.metaRows === ds.aug.metaRows && ds.loose.metaFiles === 3,
      JSON.stringify({ jul: { rows: ds.jul.meta.rows, files: ds.jul.meta.files }, aug: { rows: ds.aug.metaRows, files: ds.aug.metaFiles }, loose: { rows: ds.loose.metaRows, files: ds.loose.metaFiles } }));
    ok('deepseek: header sniff takes the wide shape (cache-hit column) and the cost-*.csv name, refuses generic / Cursor headers; wide: in=600 (1000−400) cr=400 out=100 msgs=5; long shape with a price column derives billed 0.0011',
      ds.sniff.wide && !ds.sniff.generic && !ds.sniff.genericCost && !ds.sniff.cursor && ds.sniff.byName && ds.sniff.wideT.in === 600 && ds.sniff.wideT.cr === 400 && ds.sniff.wideT.out === 100 && ds.sniff.wideT.msgs === 5 && ds.sniff.wideShape === 'wide'
      && ds.sniff.priced.length === 1 && ds.sniff.priced[0].d === '2026-08-12' && near(ds.sniff.priced[0].amount, 0.0011) && ds.sniff.pricedT.out === 1000 && ds.sniff.pricedT.msgs === 4 && ds.sniff.pricedShape === 'long', JSON.stringify(ds.sniff));
    ok('zip routing: an unrecognized ZIP → "ZIP — no recognized files (3 entries)", nothing imported, imports card off; a ChatGPT export ZIP routes conversations.json to the ChatGPT branch (in=10 out=20 msgs=1, gpt-5.4), extras skipped quietly',
      /ZIP — no recognized files \(3 entries\)/.test(ds.none.note) && ds.none.imports && ds.none.sources === 0
      && ds.gpt.t && ds.gpt.t.in === 10 && ds.gpt.t.out === 20 && ds.gpt.t.msgs === 1 && ds.gpt.model === 'gpt-5.4' && /chatgpt-export\.zip\/conversations\.json: ChatGPT export — 1 conversations/.test(ds.gpt.note) && !/user\.json/.test(ds.gpt.note) && ds.gpt.imports, JSON.stringify({ none: ds.none, gpt: ds.gpt }));
    ok('deepseek: registry entry is an api-key card (fetch fetchDeepSeekBalance, keyLS key:deepseek) in API vendors with srcIds [deepseek, deepseek-usage-zip], quality exact, copy states export-first / balance validate-only / months merge; Imports accepts .zip',
      ds.reg.kind === 'api-key' && ds.reg.fetch === 'fetchDeepSeekBalance' && ds.reg.keyLS === 'key:deepseek' && ds.reg.cat === 'api' && ds.reg.platform === 'DeepSeek API' && JSON.stringify(ds.reg.srcIds) === JSON.stringify(['deepseek', 'deepseek-usage-zip'])
      && ds.reg.quality === 'exact' && ds.reg.copy && ds.reg.statusEl && ds.reg.inHub && /\.zip/.test(ds.reg.accept || ''), JSON.stringify(ds.reg));
    // ---- fix set: newer export layout (start_time_iso / end_time_iso, no utc_date) + landDeepSeek connector semantics ----
    const ds2 = await page.evaluate(async (zSep, zJul, zGpt) => {
      Store.sources = {}; Store.billed = {}; Store.projects = []; Store.connectors = {};
      const c = connectorById('deepseek');
      const toFile = (b, name) => new File([Uint8Array.from(atob(b), ch => ch.charCodeAt(0))], name, { type: 'application/zip' });
      const sum = (rows) => rows.reduce((a, r) => ({ in: a.in + r.in, cr: a.cr + r.cr, out: a.out + r.out, msgs: a.msgs + r.msgs }), { in: 0, cr: 0, out: 0, msgs: 0 });
      const src = () => Store.sources['deepseek-usage-zip'];
      const note = () => document.getElementById('import-status').textContent;
      try {
        // (1) newer layout: both sniffers take start_time_iso as the date column (the cost file by header alone — wallet_type / currency — under any name); generic cost CSVs and a cost-*.csv with token columns are refused
        const head = (s) => (parseCSV(s.split(/\r?\n/, 1)[0])[0] || []).map(h => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
        const sniff = { amount: isDeepSeekAmountCSV(head('start_time_iso,end_time_iso,model,api_key_name,type,amount\n'), 'x.csv'), cost: isDeepSeekCostCSV(head('start_time_iso,end_time_iso,model,api_key_name,wallet_type,currency,cost\n'), 'x.csv'),
          genericA: isDeepSeekCostCSV(['date', 'provider', 'model', 'in', 'out', 'cost'], 'x.csv'), genericB: isDeepSeekCostCSV(['date', 'model', 'cost_usd'], 'x.csv'), genericC: isDeepSeekCostCSV(['date', 'model', 'prompt_tokens', 'completion_tokens', 'cost'], 'cost-2026-08.csv') };
        await App.handleImportFiles([toFile(zSep, 'usage-2026-09.zip')]);
        const sep = src() ? { t: sum(src().rows), days: [...new Set(src().rows.map(r => r.d))].sort(), billed: Store.billedRows('deepseek-usage-zip'), meta: src().meta, note: note() } : { none: note() };   // guarded: an unrecognized ZIP must not abort the later checks
        // (2) a key-connected card whose last balance check is 8 days old reads "needs attention"; a usage import is a sync of this card → ok again, the keyed label kept
        Store.setConnector('deepseek', { label: 'balance 12.30 USD', lastSync: Date.now() - 8 * 864e5 });
        const before = Store.connectorStatus(c);
        await App.handleImportFiles([toFile(zJul, 'usage-2026-07.zip')]);
        const after = { status: Store.connectorStatus(c), label: Store.connectors.deepseek.label, fresh: Date.now() - Store.connectors.deepseek.lastSync < 60e3 };
        // (3) the Imports card: a DeepSeek-only import leaves it off (the rows live under the deepseek card's srcIds); a mixed batch counts only the ChatGPT ZIP, the note still lists the DeepSeek file
        Store.sources = {}; Store.billed = {}; Store.connectors = {};
        await App.handleImportFiles([toFile(zJul, 'usage-2026-07.zip')]);
        const only = { imports: Store.connectors.imports === undefined, deepseek: Store.connectorStatus(c), note: note() };
        await App.handleImportFiles([toFile(zGpt, 'chatgpt-export.zip'), toFile(zSep, 'usage-2026-09.zip')]);
        const mixed = { label: (Store.connectors.imports || {}).label, note: note() };
        return { sniff, sep, before, after, only, mixed };
      } finally {
        Store.sources = {}; Store.connectors = {}; Store.billed = {}; Store.persist(); App._render();
      }
    }, b64('wave2', 'deepseek', 'usage-2026-09.zip'), b64('wave2', 'deepseek', 'usage-2026-07.zip'), b64('wave2', 'zip', 'chatgpt-export.zip'));
    ok('deepseek: newer export layout (start_time_iso / end_time_iso, no utc_date) — both sniffers take start_time_iso as the date column (cost by header alone: wallet_type / currency), generic cost CSVs and a cost-*.csv with token columns are refused; September ZIP → in=2300 cr=500 out=1600 msgs=5 on UTC days 09-01/09-02 (end_time_iso ignored), billed 0.0012 + 0.0031 USD',
      ds2.sniff.amount && ds2.sniff.cost && !ds2.sniff.genericA && !ds2.sniff.genericB && !ds2.sniff.genericC && !!ds2.sep.t && ds2.sep.t.in === 2300 && ds2.sep.t.cr === 500 && ds2.sep.t.out === 1600 && ds2.sep.t.msgs === 5 && JSON.stringify(ds2.sep.days) === JSON.stringify(['2026-09-01', '2026-09-02'])
      && ds2.sep.billed.length === 2 && ds2.sep.billed[0].d === '2026-09-01' && near(ds2.sep.billed[0].amount, 0.0012) && ds2.sep.billed[1].d === '2026-09-02' && near(ds2.sep.billed[1].amount, 0.0031) && ds2.sep.meta.rows === 7 && ds2.sep.meta.rejected === 0 && ds2.sep.meta.currency === 'USD'
      && /usage-2026-09\.zip \(1 amount \+ 1 cost CSV\): DeepSeek API usage export — 7 rows/.test(ds2.sep.note), JSON.stringify({ sniff: ds2.sniff, sep: ds2.sep }));
    ok('deepseek: a usage import is a sync of the deepseek card — a key-connected card 8 days past its balance check reads warn, then ok with its keyed label kept and lastSync fresh; a DeepSeek-only import leaves the Imports card off (rows live under the deepseek card) and a mixed batch counts only the ChatGPT ZIP ("1 file(s) imported") while the note still lists the DeepSeek file',
      ds2.before === 'warn' && ds2.after.status === 'ok' && ds2.after.label === 'balance 12.30 USD' && ds2.after.fresh && ds2.only.imports && ds2.only.deepseek === 'ok' && /DeepSeek API usage export/.test(ds2.only.note)
      && ds2.mixed.label === '1 file(s) imported' && /ChatGPT export — 1 conversations/.test(ds2.mixed.note) && /usage-2026-09\.zip \(1 amount \+ 1 cost CSV\): DeepSeek API usage export/.test(ds2.mixed.note), JSON.stringify({ before: ds2.before, after: ds2.after, only: ds2.only, mixed: ds2.mixed }));
    // ---- T13: chat-export parsers (Grok, DeepSeek chat, Meta AI, Perplexity, Microsoft Copilot CSV) + Imports routing + export-file hub cards ----
    const grokTxt = read('wave2', 'grok', 'grok-export.json'), dscTxt = read('wave2', 'deepseek', 'deepseek-conversations.json'), metaTxt = read('wave2', 'meta-ai', 'message_1.json'),
          pxTxt = read('wave2', 'perplexity', 'threads.json'), cpCsv = read('wave2', 'mscopilot', 'copilot-activity.csv');
    const ex = await page.evaluate(async (grokTxt, dscTxt, metaTxt, pxTxt, cpCsv, pxZipB64) => {
      Store.sources = {}; Store.billed = {}; Store.projects = []; Store.connectors = {};
      const sum = (rows) => rows.reduce((a, r) => ({ in: a.in + r.in, out: a.out + r.out, msgs: a.msgs + r.msgs, est: a.est && r.est === 1 }), { in: 0, out: 0, msgs: 0, est: true });
      const H = (iso) => new Date(iso).getHours();
      const hours = (rows) => [...new Set(rows.map(r => r.hour))].sort((a, b) => a - b);
      const expH = (...isos) => [...new Set(isos.map(H))].sort((a, b) => a - b);
      // parsers, direct
      const g = parseGrokExport(JSON.parse(grokTxt));
      const d = parseDeepSeekChatExport(JSON.parse(dscTxt));
      const m = parseMetaAiExport(JSON.parse(metaTxt), 'message_1.json');
      const p = parsePerplexityExport(JSON.parse(pxTxt), 'threads.json');
      const head = (parseCSV(cpCsv.split(/\r?\n/, 1)[0])[0] || []).map(h => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
      const cpDetect = { yes: isCopilotActivityCSV(head), generic: isCopilotActivityCSV(['date', 'platform', 'model', 'input_tokens', 'output_tokens', 'requests']), cursor: isCursorUsageCSV(head), deepseek: isDeepSeekAmountCSV(head, 'copilot-activity.csv') };
      const cp = parseCopilotActivityCSV(cpCsv, 'copilot-activity.csv');
      const kinds = [sniffJSON(JSON.parse(grokTxt), 'grok-export.json'), sniffJSON(JSON.parse(dscTxt), 'deepseek-conversations.json'), sniffJSON(JSON.parse(dscTxt), 'conversations.json'), sniffJSON(JSON.parse(metaTxt), 'message_1.json'), sniffJSON(JSON.parse(pxTxt), 'threads.json')];
      // Imports routing: four loose files + the Perplexity ZIP (JSON inside) in one batch
      const toFile = (b, name) => new File([Uint8Array.from(atob(b), ch => ch.charCodeAt(0))], name, { type: 'application/zip' });
      await App.handleImportFiles([
        new File([grokTxt], 'grok-export.json', { type: 'application/json' }), new File([dscTxt], 'deepseek-conversations.json', { type: 'application/json' }),
        new File([metaTxt], 'message_1.json', { type: 'application/json' }), new File([cpCsv], 'copilot-activity.csv', { type: 'text/csv' }), toFile(pxZipB64, 'perplexity-export.zip')]);
      const note = document.getElementById('import-status').textContent;
      const srcs = ['grok-export', 'deepseek-chat-export', 'meta-ai-export', 'perplexity-export', 'copilot-activity-csv'].map(id => Store.sources[id] ? sum(Store.sources[id].rows).msgs : null);
      const pxSid = Store.sources['perplexity-export'].rows[0].sid;
      // Meta AI threads: a second thread file merges (3 + 1 = 4 replies); re-importing the first replaces only its own thread (still 4, 2 threads)
      const meta2 = JSON.parse(metaTxt); meta2.thread_path = 'inbox/metaai_456'; meta2.messages = meta2.messages.slice(0, 3);   // undated (skipped) + one reply + its prompt → 1 reply
      await App.handleImportFiles([new File([JSON.stringify(meta2)], 'message_2.json', { type: 'application/json' })]);
      const metaAfterSecond = sum(Store.sources['meta-ai-export'].rows).msgs;
      await App.handleImportFiles([new File([metaTxt], 'message_1.json', { type: 'application/json' })]);
      const metaAfterReimport = { msgs: sum(Store.sources['meta-ai-export'].rows).msgs, threads: Store.sources['meta-ai-export'].meta.threads };
      App.renderHub();
      const hub = ['grok', 'deepseek-chat', 'meta-ai', 'perplexity', 'mscopilot'].map(id => (document.querySelector(`#accounts-hub .acct[data-connector="${id}"] .dot`) || {}).className || 'missing');
      const imports = connectorById('imports').srcIds, order = PLATFORM_ORDER, badge = document.querySelector('#src-import .badge').textContent;
      Store.sources = {}; Store.connectors = {}; Store.billed = {}; Store.persist(); App._render();
      return { g: { ...sum(g.rows), meta: g.meta, hours: hours(g.rows), expHours: expH('2026-08-10T09:00:05.000Z', '2026-08-10T21:30:05.000Z', '2026-08-11T08:00:00.000Z'), plat: g.rows[0].platform, model: g.rows[0].model },
        d: { ...sum(d.rows), meta: d.meta, models: [...new Set(d.rows.map(r => r.model))].sort(), plat: d.rows[0].platform, c3: d.rows.filter(r => r.d === dayKey(new Date('2026-08-12T10:00:00.000Z'))).map(r => [r.model, r.in, r.out, r.msgs, r.hour]), h3: H('2026-08-12T10:00:00.000Z') },
        m: { ...sum(m.rows), meta: m.meta, plat: m.rows[0].platform, model: m.rows[0].model, sid: m.rows[0].sid },
        p: { ...sum(p.rows), meta: p.meta, plat: p.rows[0].platform, model: p.rows[0].model },
        cp: { ...sum(cp.rows), meta: cp.meta, hours: hours(cp.rows), h1: H('2026-08-10T09:00:00Z'), h3: H('2026-08-11T08:00:00Z'), plat: cp.rows[0].platform, model: cp.rows[0].model }, cpDetect,
        kinds, note, srcs, pxSid, metaAfterSecond, metaAfterReimport, hub, imports, order, badge };
    }, grokTxt, dscTxt, metaTxt, pxTxt, cpCsv, b64('wave2', 'perplexity', 'perplexity-export.zip'));
    ok('grok: export parsed (est. in=17 out=25 msgs=4; 3 conversations; 1 undated reply skipped; $numberLong / ISO / conversation-time fallbacks; hours kept) as platform Grok, model grok',
      ex.g.in === 17 && ex.g.out === 25 && ex.g.msgs === 4 && ex.g.est && ex.g.meta.convs === 3 && ex.g.meta.skipped === 1 && JSON.stringify(ex.g.hours) === JSON.stringify(ex.g.expHours) && ex.g.plat === 'Grok' && ex.g.model === 'grok', JSON.stringify(ex.g));
    ok('deepseek chat: export parsed (est. in=19 out=27 msgs=4; 3 conversations; 1 undated skipped; epoch-seconds + content[] + create_time handled; model per message, else the conversation\'s, else deepseek-chat — c3 lands on the conversation\'s create_time as deepseek-reasoner 3/4) as platform "DeepSeek chat"',
      ex.d.in === 19 && ex.d.out === 27 && ex.d.msgs === 4 && ex.d.est && ex.d.meta.convs === 3 && ex.d.meta.skipped === 1 && JSON.stringify(ex.d.models) === JSON.stringify(['deepseek-chat', 'deepseek-reasoner']) && ex.d.plat === 'DeepSeek chat'
      && JSON.stringify(ex.d.c3) === JSON.stringify([['deepseek-reasoner', 3, 4, 1, ex.d.h3]]), JSON.stringify(ex.d));
    ok('meta ai: DYI thread parsed newest-first → ascending (est. in=15 out=26 msgs=3; 1 undated skipped; sid = thread_path) as platform "Meta AI", model meta-ai',
      ex.m.in === 15 && ex.m.out === 26 && ex.m.msgs === 3 && ex.m.est && ex.m.meta.skipped === 1 && ex.m.plat === 'Meta AI' && ex.m.model === 'meta-ai' && ex.m.sid === 'inbox/metaai_123', JSON.stringify(ex.m));
    ok('perplexity: thread array parsed with tolerant field names (est. in=16 out=23 msgs=3 of 4 threads; 1 undated skipped; ISO / epoch-ms / date-only) as platform Perplexity, model perplexity',
      ex.p.in === 16 && ex.p.out === 23 && ex.p.msgs === 3 && ex.p.est && ex.p.meta.threads === 4 && ex.p.meta.skipped === 1 && ex.p.plat === 'Perplexity' && ex.p.model === 'perplexity', JSON.stringify(ex.p));
    ok('ms copilot: activity CSV detected (generic / Cursor / DeepSeek headers are not) and parsed (est. in=16 out=23 msgs=3; 1 unparseable date skipped; ISO and M/D/YYYY H:MM PM → hour 21; apps listed) as platform "Microsoft Copilot", model copilot',
      ex.cpDetect.yes && !ex.cpDetect.generic && !ex.cpDetect.cursor && !ex.cpDetect.deepseek && ex.cp.in === 16 && ex.cp.out === 23 && ex.cp.msgs === 3 && ex.cp.est && ex.cp.meta.skipped === 1
      && ex.cp.hours.includes(21) && ex.cp.hours.includes(ex.cp.h1) && ex.cp.hours.includes(ex.cp.h3) && JSON.stringify(ex.cp.meta.apps) === JSON.stringify(['Copilot app', 'Copilot in Edge']) && ex.cp.plat === 'Microsoft Copilot' && ex.cp.model === 'copilot', JSON.stringify({ cp: ex.cp, cpDetect: ex.cpDetect }));
    ok('sniff: grok-export / deepseek-chat-export (name-gated: conversations.json → unknown) / meta-ai-export / perplexity-export',
      JSON.stringify(ex.kinds) === JSON.stringify(['grok-export', 'deepseek-chat-export', 'unknown', 'meta-ai-export', 'perplexity-export']), JSON.stringify(ex.kinds));
    ok('imports: one batch routes all five formats (incl. Perplexity JSON inside its ZIP, sid = archive/entry) to their own sources; Meta AI threads merge and a re-imported thread replaces only itself; export-file hub cards turn green; srcIds/PLATFORM_ORDER/badge list them (ChatGPT once)',
      JSON.stringify(ex.srcs) === JSON.stringify([4, 4, 3, 3, 3]) && ex.pxSid === 'perplexity-export.zip/threads.json' && ex.metaAfterSecond === 4 && ex.metaAfterReimport.msgs === 4 && ex.metaAfterReimport.threads === 2
      && /Grok export — 3 conversations, 4 replies/.test(ex.note) && /DeepSeek chat export — 3 conversations, 4 replies/.test(ex.note) && /Meta AI thread — 3 replies/.test(ex.note) && /Microsoft Copilot activity CSV — 3 prompts/.test(ex.note) && /Perplexity export — 3 threads/.test(ex.note)
      && ex.hub.every(cls => /\bok\b/.test(cls)) && ['grok-export', 'deepseek-chat-export', 'meta-ai-export', 'perplexity-export', 'copilot-activity-csv'].every(id => ex.imports.includes(id))
      && ['Grok', 'Microsoft Copilot', 'Perplexity', 'Meta AI', 'DeepSeek chat', 'ChatGPT', 'Claude.ai'].every(pl => ex.order.includes(pl)) && ex.order.filter(pl => pl === 'ChatGPT').length === 1 && ex.order[ex.order.length - 1] === 'Other'
      && /Grok/.test(ex.badge) && /Perplexity/.test(ex.badge) && /Takeout/.test(ex.badge) && /Cursor/.test(ex.badge), JSON.stringify({ srcs: ex.srcs, pxSid: ex.pxSid, metaAfterSecond: ex.metaAfterSecond, metaAfterReimport: ex.metaAfterReimport, hub: ex.hub, note: ex.note, imports: ex.imports, order: ex.order, badge: ex.badge }));
    // ---- A0 #7: ChatGPT / Claude.ai exports skip + count undated replies (never booked as today) ----
    const und = await page.evaluate(() => {
      const gpt = parseChatGPTExport([{ current_node: 'a2', mapping: {   // no conversation create_time either
        r: { id: 'r', parent: null, children: ['u1'], message: null },
        u1: { id: 'u1', parent: 'r', children: ['a1'], message: { author: { role: 'user' }, content: { parts: ['x'.repeat(40)] } } },
        a1: { id: 'a1', parent: 'u1', children: ['u2'], message: { author: { role: 'assistant' }, metadata: { model_slug: 'gpt-5.4' }, content: { parts: ['y'.repeat(80)] } } },   // undated → skipped
        u2: { id: 'u2', parent: 'a1', children: ['a2'], message: { author: { role: 'user' }, create_time: 1786352400, content: { parts: ['z'.repeat(20)] } } },
        a2: { id: 'a2', parent: 'u2', children: [], message: { author: { role: 'assistant' }, create_time: 1786352460, metadata: { model_slug: 'gpt-5.4' }, content: { parts: ['w'.repeat(8)] } } },
      } }]);
      const cl = parseClaudeAiExport([{ chat_messages: [   // no conversation created_at either
        { sender: 'human', text: 'x'.repeat(40) }, { sender: 'assistant', text: 'y'.repeat(80) },
        { sender: 'human', text: 'z'.repeat(20), created_at: '2026-08-10T09:00:00Z' }, { sender: 'assistant', text: 'w'.repeat(8), created_at: '2026-08-10T09:01:00Z' },
      ] }], 'claude-sonnet-5');
      const today = todayKey();
      return { gpt: { msgs: gpt.meta.msgs, skipped: gpt.meta.skipped, days: gpt.rows.map(r => r.d), out: gpt.rows.reduce((a, r) => a + r.out, 0), today: gpt.rows.some(r => r.d === today) },
        cl: { msgs: cl.meta.msgs, skipped: cl.meta.skipped, days: cl.rows.map(r => r.d), out: cl.rows.reduce((a, r) => a + r.out, 0), today: cl.rows.some(r => r.d === today) } };
    });
    ok('chat exports (A0 #7): an undated ChatGPT reply in an undated conversation is skipped and counted (msgs 1, skipped 1, out 2 from the dated reply only, no row on today); the Claude.ai export does the same (msgs 1, skipped 1, day 2026-08-10)',
      und.gpt.msgs === 1 && und.gpt.skipped === 1 && und.gpt.out === 2 && !und.gpt.today && und.gpt.days.length === 1
      && und.cl.msgs === 1 && und.cl.skipped === 1 && und.cl.out === 2 && !und.cl.today && JSON.stringify(und.cl.days) === JSON.stringify(['2026-08-10']), JSON.stringify(und));

    // ---- fix set: merge-by-sid sources vs compactRows. Rows older than 90 days used to fold ACROSS sids into one day/platform/model bucket with a
    //      sids[] list; the per-file "replaces only itself" filters then dropped that bucket on re-import (it listed the re-imported sid) and the
    //      other threads'/files' old rows vanished. These sources compact per (day, platform, model, sid) — scalar sid kept, hour dropped, est kept.
    const ps = await page.evaluate(async () => {
      Store.sources = {}; Store.billed = {}; Store.projects = []; Store.connectors = {};
      App._drill = null; App.filters.hiddenPlatforms = new Set(); LS.del('view'); View.load();
      const sum = (rows) => rows.reduce((a, r) => ({ in: a.in + r.in, out: a.out + r.out, msgs: a.msgs + r.msgs }), { in: 0, out: 0, msgs: 0 });
      const day = addDays(todayKey(), -120);                                                   // 120 days old → past the 90-day compaction cutoff
      const at = (hhmm) => new Date(day + 'T' + hhmm + ':00');                                 // local wall-clock → exportTimestamp's dayKey = day
      const ms = (hhmm) => at(hhmm).getTime(), iso = (hhmm) => at(hhmm).toISOString();
      const json = (o, name) => new File([JSON.stringify(o)], name, { type: 'application/json' });
      const csv = (s, name) => new File([s], name, { type: 'text/csv' });
      const rowsOf = (id) => (Store.sources[id] || {}).rows || [];
      const shape = (rows) => rows.map(r => [r.sid, r.in, r.out, r.msgs, r.hour, r.est, r.sids]).sort((a, b) => (a[0] < b[0] ? -1 : 1));   // undefined → null in JSON
      const bySid = (id, sid) => shape(rowsOf(id).filter(r => r.sid === sid || (Array.isArray(r.sids) && r.sids.includes(sid))));
      // Meta AI (estTok = chars/4): thread A = 40→80 (in 10, out 20) + 20→8 (in 5, out 2) = in 15 out 22 msgs 2 · thread B = 4→5 (in 1, out 1) + 12→16 (in 3, out 4) = in 4 out 5 msgs 2 · same day, different hours
      const thread = (path, msgs) => ({ participants: [{ name: 'Alaa' }, { name: 'Meta AI' }], title: 'Meta AI', thread_path: path, messages: msgs });
      const metaA = thread('inbox/metaai_A', [
        { sender_name: 'Meta AI', timestamp_ms: ms('21:30'), content: 'w'.repeat(8) }, { sender_name: 'Alaa', timestamp_ms: ms('21:29'), content: 'z'.repeat(20) },
        { sender_name: 'Meta AI', timestamp_ms: ms('09:01'), content: 'y'.repeat(80) }, { sender_name: 'Alaa', timestamp_ms: ms('09:00'), content: 'x'.repeat(40) } ]);
      const metaB = thread('inbox/metaai_B', [
        { sender_name: 'Meta AI', timestamp_ms: ms('10:01'), content: 'y'.repeat(16) }, { sender_name: 'Alaa', timestamp_ms: ms('10:00'), content: 'x'.repeat(12) },
        { sender_name: 'Meta AI', timestamp_ms: ms('08:01'), content: 'ok!!!' }, { sender_name: 'Alaa', timestamp_ms: ms('08:00'), content: 'abcd' } ]);
      await App.handleImportFiles([json(metaA, 'message_1.json')]);
      await App.handleImportFiles([json(metaB, 'message_2.json')]);
      const metaBoth = { t: sum(rowsOf('meta-ai-export')), threads: Store.sources['meta-ai-export'].meta.threads, rows: shape(rowsOf('meta-ai-export')) };
      await App.handleImportFiles([json(metaA, 'message_1.json')]);                            // re-import thread A → replaces only itself; B must stay
      const metaRe = { t: sum(rowsOf('meta-ai-export')), threads: Store.sources['meta-ai-export'].meta.threads, a: bySid('meta-ai-export', 'inbox/metaai_A'), b: bySid('meta-ai-export', 'inbox/metaai_B') };
      // Perplexity: file A = 40→80 + 20→8 = in 15 out 22 msgs 2 · file B = abcd→ok!!! = in 1 out 1 msgs 1 → in 16 out 23 msgs 3
      const pxA = [{ query: 'x'.repeat(40), answer: 'y'.repeat(80), created_at: iso('09:00') }, { query: 'z'.repeat(20), answer: 'w'.repeat(8), created_at: iso('21:30') }];
      const pxB = [{ query: 'abcd', answer: 'ok!!!', created_at: iso('08:00') }];
      await App.handleImportFiles([json(pxA, 'threads-a.json')]); await App.handleImportFiles([json(pxB, 'threads-b.json')]); await App.handleImportFiles([json(pxA, 'threads-a.json')]);
      const px = { t: sum(rowsOf('perplexity-export')), files: Store.sources['perplexity-export'].meta.files, b: bySid('perplexity-export', 'threads-b.json') };
      // Microsoft Copilot activity CSV: file A (Copilot app) = 40→80 + 20→8 = in 15 out 22 msgs 2 · file B (Copilot in Edge) = abcd→ok!!! = in 1 out 1 msgs 1 → in 16 out 23 msgs 3
      const head = 'Date,App,Prompt,Response\n';
      const cpA = head + iso('09:00') + ',Copilot app,' + 'x'.repeat(40) + ',' + 'y'.repeat(80) + '\n' + iso('21:30') + ',Copilot app,' + 'z'.repeat(20) + ',' + 'w'.repeat(8) + '\n';
      const cpB = head + iso('08:00') + ',Copilot in Edge,abcd,ok!!!\n';
      await App.handleImportFiles([csv(cpA, 'copilot-app.csv')]); await App.handleImportFiles([csv(cpB, 'copilot-edge.csv')]); await App.handleImportFiles([csv(cpA, 'copilot-app.csv')]);
      const cp = { t: sum(rowsOf('copilot-activity-csv')), files: Store.sources['copilot-activity-csv'].meta.files, b: bySid('copilot-activity-csv', 'copilot-edge.csv') };
      Store.sources = {}; Store.connectors = {}; Store.billed = {}; Store.persist(); App._render();
      return { metaBoth, metaRe, px, cp };
    });
    ok('meta ai + compaction: two 120-day-old threads land as one compacted row PER THREAD (scalar sid kept, hour dropped, est kept, no sids list) — A in=15 out=22 msgs=2, B in=4 out=5 msgs=2; 2 threads',
      ps.metaBoth.t.in === 19 && ps.metaBoth.t.out === 27 && ps.metaBoth.t.msgs === 4 && ps.metaBoth.threads === 2
      && JSON.stringify(ps.metaBoth.rows) === JSON.stringify([['inbox/metaai_A', 15, 22, 2, null, 1, null], ['inbox/metaai_B', 4, 5, 2, null, 1, null]]), JSON.stringify(ps.metaBoth));
    ok('meta ai + compaction: re-importing 120-day-old thread A replaces only itself — thread B\'s rows are kept (still in=19 out=27 msgs=4, 2 threads; B in=4 out=5 msgs=2; A one row in=15 out=22 msgs=2)',
      ps.metaRe.t.in === 19 && ps.metaRe.t.out === 27 && ps.metaRe.t.msgs === 4 && ps.metaRe.threads === 2
      && JSON.stringify(ps.metaRe.a) === JSON.stringify([['inbox/metaai_A', 15, 22, 2, null, 1, null]]) && JSON.stringify(ps.metaRe.b) === JSON.stringify([['inbox/metaai_B', 4, 5, 2, null, 1, null]]), JSON.stringify(ps.metaRe));
    ok('perplexity / ms copilot + compaction: re-importing 120-day-old file A keeps file B — Perplexity in=16 out=23 msgs=3, 2 files, B row in=1 out=1 msgs=1; Copilot activity in=16 out=23 msgs=3, 2 files, B row in=1 out=1 msgs=1',
      ps.px.t.in === 16 && ps.px.t.out === 23 && ps.px.t.msgs === 3 && ps.px.files === 2 && JSON.stringify(ps.px.b) === JSON.stringify([['threads-b.json', 1, 1, 1, null, 1, null]])
      && ps.cp.t.in === 16 && ps.cp.t.out === 23 && ps.cp.t.msgs === 3 && ps.cp.files === 2 && JSON.stringify(ps.cp.b) === JSON.stringify([['copilot-edge.csv', 1, 1, 1, null, 1, null]]), JSON.stringify({ px: ps.px, cp: ps.cp }));
    // ---- v5 T8: big chat exports parse off the main thread — parseInWorker kinds grok / deepseek-chat / meta-ai / perplexity / copilot-csv (+ 'sniff'); App._workerThreshold routes Imports ----
    const wk = await page.evaluate(async (grokTxt, dscTxt, metaTxt, pxTxt, cpCsv, pxZipB64) => {
      const J = JSON.stringify;
      const timed = (p) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('hang: the worker never answered')), 8000))]);
      const settle = async (p) => { try { return { ok: true, v: await timed(p) }; } catch (e) { return { ok: false, err: String((e && e.message) || e) }; } };
      // parity: each kind in the worker equals the inline parser on the same fixture (rows, meta, est flags, sid)
      const parity = {};
      for (const [kind, inline, args] of [
        ['grok', () => parseGrokExport(JSON.parse(grokTxt)), [grokTxt]],
        ['deepseek-chat', () => parseDeepSeekChatExport(JSON.parse(dscTxt)), [dscTxt]],
        ['meta-ai', () => parseMetaAiExport(JSON.parse(metaTxt), 'message_1.json'), [metaTxt, null, 'message_1.json']],
        ['perplexity', () => parsePerplexityExport(JSON.parse(pxTxt), 'threads.json'), [pxTxt, null, 'threads.json']],
        ['copilot-csv', () => parseCopilotActivityCSV(cpCsv, 'copilot-activity.csv'), [cpCsv, null, 'copilot-activity.csv']],
      ]) {
        const r = await settle(parseInWorker(kind, ...args));
        parity[kind] = r.ok ? (J(r.v) === J(inline()) && r.v.rows.length > 0 ? 'same' : 'differs: ' + J(r.v).slice(0, 200)) : 'rejected: ' + r.err;
      }
      // errors surface as rejections carrying the worker's message (never a hang): unknown kind, malformed JSON, a CSV the parser refuses
      const errs = { badKind: await settle(parseInWorker('nope', '{}')), badJson: await settle(parseInWorker('grok', '{not json')), badCsv: await settle(parseInWorker('copilot-csv', 'a,b\n1,2\n', null, 'x.csv')) };
      // 'sniff': the worker parses the JSON, runs sniffJSON (file-name / source-mark gate for DeepSeek chat) and parses a chat export in the same trip; other shapes come back kind-only
      const report = J({ data: [{ starting_at: '2026-08-01T00:00:00Z', results: [{ model: 'm', input_tokens: 10, output_tokens: 5 }] }] });
      const sniff = { ds: await settle(parseInWorker('sniff', dscTxt, null, 'deepseek-conversations.json')), dsUnnamed: await settle(parseInWorker('sniff', dscTxt, null, 'conversations.json')), report: await settle(parseInWorker('sniff', report, null, 'usage.json')) };
      const sniffOk = { ds: sniff.ds.ok && sniff.ds.v.kind === 'deepseek-chat-export' && J(sniff.ds.v.res) === J(parseDeepSeekChatExport(JSON.parse(dscTxt))), dsUnnamed: sniff.dsUnnamed.ok && sniff.dsUnnamed.v.kind === 'unknown' && sniff.dsUnnamed.v.res === null, report: sniff.report.ok && sniff.report.v.kind === 'anthropic-usage' && sniff.report.v.res === null };
      // routing: threshold 0 → every Imports file goes through the worker (Worker constructions counted), landing rows/meta identical to the inline run (default threshold → no worker)
      const files = () => [new File([grokTxt], 'grok-export.json', { type: 'application/json' }), new File([dscTxt], 'deepseek-conversations.json', { type: 'application/json' }),
        new File([metaTxt], 'message_1.json', { type: 'application/json' }), new File([pxTxt], 'threads.json', { type: 'application/json' }), new File([cpCsv], 'copilot-activity.csv', { type: 'text/csv' }),
        new File([Uint8Array.from(atob(pxZipB64), ch => ch.charCodeAt(0))], 'perplexity-export.zip', { type: 'application/zip' }), new File([report], 'usage.json', { type: 'application/json' })];
      const ids = ['grok-export', 'deepseek-chat-export', 'meta-ai-export', 'perplexity-export', 'copilot-activity-csv', 'anthropic'];
      const snap = () => ids.map(id => Store.sources[id] ? { rows: Store.sources[id].rows, meta: { ...Store.sources[id].meta, updated: undefined } } : null);   // setSource stamps meta.updated = Date.now() — not part of the parse result
      const reset = () => { Store.sources = {}; Store.billed = {}; Store.projects = []; Store.connectors = {}; };
      const RealWorker = window.Worker; let workers = 0; window.Worker = function (u, o) { workers++; return new RealWorker(u, o); };
      const defaultThreshold = App._workerThreshold;
      let viaWorker = null, inline = null, workersVia = -1, workersInline = -1, note = '', reimport = null;
      try {
        reset(); App._workerThreshold = 0;
        await App.handleImportFiles(files());
        note = document.getElementById('import-status').textContent; viaWorker = snap();
        await App.handleImportFiles([new File([metaTxt], 'message_1.json', { type: 'application/json' })]);   // the same thread again → replaces only itself (perSid filter runs on the main thread after the worker)
        reimport = { msgs: Store.sources['meta-ai-export'].rows.reduce((a, r) => a + r.msgs, 0), threads: Store.sources['meta-ai-export'].meta.threads };
        workersVia = workers; workers = 0;
        App._workerThreshold = defaultThreshold; reset();
        await App.handleImportFiles(files());
        inline = snap(); workersInline = workers;
      } finally { App._workerThreshold = defaultThreshold; window.Worker = RealWorker; }
      Store.sources = {}; Store.connectors = {}; Store.billed = {}; Store.persist(); App._render();
      return { parity, errs, sniffOk, defaultThreshold, workersVia, workersInline, same: J(viaWorker) === J(inline), rows: ids.map((id, i) => [id, viaWorker && viaWorker[i] ? viaWorker[i].rows.length : null]), note, reimport };
    }, grokTxt, dscTxt, metaTxt, pxTxt, cpCsv, b64('wave2', 'perplexity', 'perplexity-export.zip'));
    ok('worker parity: parseInWorker grok / deepseek-chat / meta-ai / perplexity / copilot-csv equal the inline parsers on the fixtures (rows + meta + sid)',
      Object.values(wk.parity).every(v => v === 'same') && Object.keys(wk.parity).length === 5, JSON.stringify(wk.parity));
    ok('worker errors reject with the message (no hang): unknown kind, malformed JSON, a refused CSV',
      !wk.errs.badKind.ok && /unknown parse kind: nope/.test(wk.errs.badKind.err) && !wk.errs.badJson.ok && /JSON|token/i.test(wk.errs.badJson.err) && !wk.errs.badCsv.ok && /Not a Copilot activity CSV/.test(wk.errs.badCsv.err), JSON.stringify(wk.errs));
    ok("worker 'sniff': parses + sniffs + parses a chat export in one trip ({kind, res}); the DeepSeek name gate holds in the worker (conversations.json → unknown, res null); a provider report comes back kind-only",
      wk.sniffOk.ds && wk.sniffOk.dsUnnamed && wk.sniffOk.report, JSON.stringify(wk.sniffOk));
    ok('App._workerThreshold defaults to 8 MB; at 0 every Imports file (5 loose + 2 ZIP entries incl. the skipped account.json + report sniff + re-import = 9 worker runs) parses in the worker with rows/meta identical to the inline run (0 workers); the re-imported Meta AI thread still replaces only itself',
      wk.defaultThreshold === 8 * 1024 * 1024 && wk.workersVia === 9 && wk.workersInline === 0 && wk.same && JSON.stringify(wk.rows.map(r => r[1] != null && r[1] > 0)) === JSON.stringify([true, true, true, true, true, true])
      && wk.reimport && wk.reimport.msgs === 3 && wk.reimport.threads === 1 && /Grok export — 3 conversations, 4 replies/.test(wk.note) && /Anthropic usage report — 1 rows/.test(wk.note), JSON.stringify({ d: wk.defaultThreshold, via: wk.workersVia, inl: wk.workersInline, same: wk.same, rows: wk.rows, reimport: wk.reimport, note: wk.note }));

    // ---- perf: big Imports files reach the worker as a Blob/File (decoded there, no main-thread string + clone); a Takeout parses in the worker;
    //      a big unrecognised / empty document is not parsed a second time on the main thread ----
    const tkTxt = fs.readFileSync(path.join(OUT, 'takeout', 'MyActivity.json'), 'utf8');
    const bh = await page.evaluate(async (grokTxt, cpCsv, tkTxt, pxZipB64) => {
      const J = JSON.stringify;
      const timed = (p) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('hang: the worker never answered')), 8000))]);
      const settle = async (p) => { try { return { ok: true, v: await timed(p) }; } catch (e) { return { ok: false, err: String((e && e.message) || e) }; } };
      // (b) Blob input equals string input — incl. a UTF-8 BOM and non-Latin-1 text (decoding unchanged)
      // the intl copy turns a prompt into Arabic/CJK/emoji text, and its Blob starts with a UTF-8 BOM that Blob.text() strips exactly as File.text() does
      const intl = grokTxt.replace(/"message": "abcd"/, '"message": "محادثة 日本 😀"');
      const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
      const blobParity = {};
      for (const [kind, txt, name] of [['grok', grokTxt, null], ['grok', intl, null], ['copilot-csv', cpCsv, 'copilot-activity.csv'], ['sniff', tkTxt, 'MyActivity.json']]) {
        const a = await settle(parseInWorker(kind, txt, null, name)), b = await settle(parseInWorker(kind, new Blob(txt === intl ? [bom, txt] : [txt]), null, name));
        blobParity[kind + (txt === intl ? '-intl' : '')] = a.ok && b.ok ? (J(a.v) === J(b.v) ? 'same' : 'differs') : 'rejected: ' + (a.err || b.err);
      }
      // (d) Takeout parses in the worker's sniff trip, equal to the inline parser
      const tk = await settle(parseInWorker('sniff', tkTxt, null, 'MyActivity.json'));
      const tkOk = tk.ok && tk.v.kind === 'gemini-takeout' && tk.v.res && tk.v.res.rows.length > 0 && tk.v.res.meta.skipped === 2 && J(tk.v.res) === J(parseGeminiTakeout(JSON.parse(tkTxt)));
      // (c) errors through the Blob path reject with the worker's message (never a hang)
      const blobErr = await settle(parseInWorker('sniff', new Blob(['{x'])));
      // (a) hand-off shape + routing: record what each Worker was posted, and count main-thread parses of the big documents
      const unknownTxt = '{"hello":[1,2,3]}';
      const RealWorker = window.Worker, posts = [];
      window.Worker = function (u, o) { const w = new RealWorker(u, o); const pm = w.postMessage.bind(w); w.postMessage = (m, t) => { posts.push({ kind: m.kind, src: typeof m.src === 'string' ? 'string' : (m.src instanceof Blob ? 'blob' : '?') }); return pm(m, t); }; return w; };
      const realParse = JSON.parse, realTakeout = window.parseGeminiTakeout;
      let mainParses = 0, takeoutCalls = 0;
      JSON.parse = function (s, r) { if (s === tkTxt || s === unknownTxt) mainParses++; return realParse.call(this, s, r); };
      const countedTakeout = function (o) { takeoutCalls++; return realTakeout(o); };
      countedTakeout.toString = () => realTakeout.toString();   // parseInWorker rebuilds the worker from fns' source: the counter must stringify as the real parser
      window.parseGeminiTakeout = countedTakeout;
      const files = () => [new File([tkTxt], 'MyActivity.json', { type: 'application/json' }), new File([unknownTxt], 'other.json', { type: 'application/json' }),
        new File(['{not json'], 'bad.json', { type: 'application/json' }), new File([cpCsv], 'copilot-activity.csv', { type: 'text/csv' }),
        new File([Uint8Array.from(atob(pxZipB64), ch => ch.charCodeAt(0))], 'perplexity-export.zip', { type: 'application/zip' })];
      const snap = () => ['gemini-takeout', 'copilot-activity-csv', 'perplexity-export'].map(id => Store.sources[id] ? { rows: Store.sources[id].rows, meta: { ...Store.sources[id].meta, updated: undefined } } : null);
      const reset = () => { Store.sources = {}; Store.billed = {}; Store.projects = []; Store.connectors = {}; };
      const defaultThreshold = App._workerThreshold;
      let via = null, inline = null, viaCounts = null, inlineCounts = null, note = '';
      try {
        reset(); App._workerThreshold = 0;
        await App.handleImportFiles(files());
        note = document.getElementById('import-status').textContent; via = snap(); viaCounts = { mainParses, takeoutCalls };
        mainParses = 0; takeoutCalls = 0; App._workerThreshold = defaultThreshold; reset();
        await App.handleImportFiles(files());
        inline = snap(); inlineCounts = { mainParses, takeoutCalls };
      } finally { App._workerThreshold = defaultThreshold; window.Worker = RealWorker; JSON.parse = realParse; window.parseGeminiTakeout = realTakeout; }
      Store.sources = {}; Store.connectors = {}; Store.billed = {}; Store.persist(); App._render();
      return { blobParity, tkOk, blobErr, posts, viaCounts, inlineCounts, same: J(via) === J(inline), landed: via && via.every(Boolean), note };
    }, grokTxt, cpCsv, tkTxt, b64('wave2', 'perplexity', 'perplexity-export.zip'));
    ok('worker hand-off: parseInWorker takes a Blob as well as a string — same result for grok, a BOM + Arabic/CJK/emoji grok, copilot-csv and a Takeout sniff; a bad Blob rejects with the worker\'s message',
      Object.values(bh.blobParity).every(v => v === 'same') && Object.keys(bh.blobParity).length === 4 && !bh.blobErr.ok && /JSON|token|property/i.test(bh.blobErr.err), JSON.stringify({ p: bh.blobParity, e: bh.blobErr }));
    ok('worker hand-off: at threshold 0 every big Imports file (loose JSON, ZIP entries, Copilot CSV) is posted to the worker as a Blob/File — never as decoded text',
      bh.posts.length >= 5 && bh.posts.every(p => p.src === 'blob'), JSON.stringify(bh.posts));
    ok("worker 'sniff' parses a Gemini Takeout in the same trip (kind gemini-takeout, res equal to the inline parser, 2 skipped)", bh.tkOk, JSON.stringify(bh.tkOk));
    ok('big Takeout / unrecognised JSON: no main-thread JSON.parse or parseGeminiTakeout at threshold 0 (inline run: 2 parses, 1 Takeout parse); rows/meta identical to the inline run; notes unchanged ("Gemini Takeout — 3 prompts … 2 … skipped", "other.json: format not recognized", "bad.json: failed — ")',
      bh.viaCounts && bh.viaCounts.mainParses === 0 && bh.viaCounts.takeoutCalls === 0 && bh.inlineCounts.mainParses === 2 && bh.inlineCounts.takeoutCalls === 1 && bh.same && bh.landed
      && /MyActivity\.json: Gemini Takeout — 3 prompts \(estimated tokens; 2 non-Gemini\/undated record\(s\) skipped\)/.test(bh.note) && /other\.json: format not recognized/.test(bh.note) && /bad\.json: failed — /.test(bh.note),
      JSON.stringify({ via: bh.viaCounts, inline: bh.inlineCounts, same: bh.same, landed: bh.landed, note: bh.note }));

    // ---- Plan 9 B3: Cerebras Analytics CSV ("Download Report") — sniffed by header + "cerebras" in the name → exact rows under the cerebras card's srcId ----
    const cbCsv = read('wave2', 'cerebras', 'cerebras-usage-report.csv');
    const cb = await page.evaluate(async (cbCsv) => {
      Store.sources = {}; Store.billed = {}; Store.projects = []; Store.connectors = {}; App._drill = null; App.filters.hiddenPlatforms = new Set(); LS.del('view'); View.load();
      if (typeof isCerebrasUsageCSV !== 'function' || typeof parseCerebrasUsageCSV !== 'function' || !connectorById('cerebras')) return { missing: true };
      const c = connectorById('cerebras');
      const head = (s) => (parseCSV(s.split(/\r?\n/, 1)[0])[0] || []).map(h => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
      const sum = (rows) => rows.reduce((a, r) => ({ in: a.in + r.in, cr: a.cr + r.cr, out: a.out + r.out, msgs: a.msgs + r.msgs }), { in: 0, cr: 0, out: 0, msgs: 0 });
      const src = () => Store.sources['cerebras-usage-csv'];
      const note = () => document.getElementById('import-status').textContent;
      // (1) sniff: the report header with "cerebras" in the name → yes; the same header under another name → no (the generic importer's); a generic CSV (platform column) named cerebras → no; the existing fixtures' headers → no
      const reportHead = head(cbCsv);
      const sniff = { yes: isCerebrasUsageCSV(reportHead, 'cerebras-usage-report.csv'), zipPath: isCerebrasUsageCSV(reportHead, 'reports/Cerebras_Usage_2026-10.csv'), unnamed: isCerebrasUsageCSV(reportHead, 'usage.csv'),
        generic: isCerebrasUsageCSV(['date', 'platform', 'model', 'input_tokens', 'output_tokens'], 'cerebras.csv'), noModel: isCerebrasUsageCSV(['date', 'input_tokens', 'output_tokens'], 'cerebras.csv'),
        cursor: isCerebrasUsageCSV(['date', 'kind', 'model', 'max_mode', 'input_w_cache_write', 'input_w_o_cache_write', 'cache_read', 'output_tokens', 'total_tokens'], 'usage-events.csv'),
        deepseek: isCerebrasUsageCSV(['utc_date', 'model', 'api_key_name', 'type', 'amount'], 'amount-2026-08.csv'), copilot: isCerebrasUsageCSV(['date', 'app', 'prompt', 'response'], 'copilot-activity.csv'),
        othersOnReport: isCursorUsageCSV(reportHead) || isDeepSeekAmountCSV(reportHead, 'cerebras-usage-report.csv') || isDeepSeekCostCSV(reportHead, 'cerebras-usage-report.csv') || isCopilotActivityCSV(reportHead) };
      // (2) parser, direct: the Usage report fixture + the two Cached-Usage header shapes
      const p = parseCerebrasUsageCSV(cbCsv);
      const cachedSplit = parseCerebrasUsageCSV('Date,Model,Cached Input Tokens,Fresh Input Tokens,Output Tokens\n2026-10-07,llama-3.3-70b,3000,1000,200\n');
      const cachedTotal = parseCerebrasUsageCSV('Date,Model,Input Tokens,Cached Input Tokens,Output Tokens,Requests\n2026-10-07T10:00:00Z,llama-3.3-70b,4000,3000,200,7\n');
      const direct = { t: sum(p.rows), buckets: p.rows.map(r => [r.d, r.model, r.in, r.cr, r.out, r.msgs, r.est]).sort(), platforms: [...new Set(p.rows.map(r => r.platform))], meta: p.meta,
        split: cachedSplit.rows.map(r => [r.d, r.in, r.cr, r.out, r.msgs]), splitCached: cachedSplit.meta.cachedColumn, total: cachedTotal.rows.map(r => [r.d, r.in, r.cr, r.out, r.msgs]), totalCached: cachedTotal.meta.cachedColumn };
      // (3) through Imports: rows land under cerebras-usage-csv (platform Cerebras), the cerebras card connects ("usage CSV (no key)"), the Imports card stays off; a re-drop merges by day/model (nothing doubles)
      await App.handleImportFiles([new File([cbCsv], 'cerebras-usage-report.csv', { type: 'text/csv' })]);
      const first = { t: sum(src().rows), buckets: src().rows.length, meta: src().meta, note: note(), status: Store.connectorStatus(c), label: (Store.connectors.cerebras || {}).label || '', imports: Store.connectors.imports === undefined, billed: Store.billedRows('cerebras-usage-csv').length, generic: !Store.sources.csv };
      await App.handleImportFiles([new File([cbCsv], 'cerebras-usage-report.csv', { type: 'text/csv' })]);
      const again = { t: sum(src().rows), buckets: src().rows.length };
      // (4) the same CSV under a name without "cerebras" is the generic importer's (platform from the model → Other), the cerebras source untouched
      await App.handleImportFiles([new File([cbCsv], 'usage-report.csv', { type: 'text/csv' })]);
      const unnamed = { generic: !!Store.sources.csv, cerebrasBuckets: src().rows.length, note: note() };
      // (5) a key-connected card 8 days past its model check reads warn; a CSV import is a sync of this card → ok, keyed label kept
      Store.setConnector('cerebras', { label: '3 models', lastSync: Date.now() - 8 * 864e5 });
      const before = Store.connectorStatus(c);
      await App.handleImportFiles([new File([cbCsv], 'cerebras-usage-report.csv', { type: 'text/csv' })]);
      const after = { status: Store.connectorStatus(c), label: Store.connectors.cerebras.label, fresh: Date.now() - Store.connectors.cerebras.lastSync < 60e3 };
      // (6) a report whose every row is undated touches nothing and says so
      Store.sources = {}; Store.connectors = {};
      await App.handleImportFiles([new File(['Date,Model,Input Tokens,Output Tokens\nnot a date,llama-3.3-70b,5,5\n'], 'cerebras-empty.csv', { type: 'text/csv' })]);
      const empty = { src: !!src(), connected: !!Store.connectors.cerebras, note: note() };
      const badge = document.querySelector('#src-import .badge').textContent, desc = document.querySelector('#src-import .desc').textContent;
      Store.sources = {}; Store.connectors = {}; Store.billed = {}; Store.persist(); App._render();
      return { sniff, direct, first, again, unnamed, before, after, empty, badge, desc };
    }, cbCsv);
    ok('cerebras CSV (B3): sniff takes the report header only with "cerebras" in the file name (also inside a ZIP path) and refuses the same header unnamed, a generic CSV (platform column), a header without model, and the Cursor / DeepSeek / Copilot headers; the other sniffers do not claim the report',
      !cb.missing && cb.sniff.yes && cb.sniff.zipPath && !cb.sniff.unnamed && !cb.sniff.generic && !cb.sniff.noModel && !cb.sniff.cursor && !cb.sniff.deepseek && !cb.sniff.copilot && !cb.sniff.othersOnReport, JSON.stringify(cb.sniff || cb));
    ok('cerebras CSV (B3): parser — Usage report → exact rows per UTC day · model, platform Cerebras (in 16000 / cr 0 / out 4300 / msgs 21 over 3 buckets: two same-day rows merge; "abc" tokens rejected; an undated row skipped → rejected 2; 4 rows landed); Cached-Usage shapes: cached + fresh columns → in 1000 / cr 3000; total input + cached → in 1000 (4000 − 3000) / cr 3000, requests 7',
      !cb.missing && cb.direct.t.in === 16000 && cb.direct.t.cr === 0 && cb.direct.t.out === 4300 && cb.direct.t.msgs === 21 && cb.direct.platforms.length === 1 && cb.direct.platforms[0] === 'Cerebras'
      && JSON.stringify(cb.direct.buckets) === JSON.stringify([['2026-10-05', 'llama-3.3-70b', 12000, 0, 3000, 15, 0], ['2026-10-06', 'llama-3.3-70b', 0, 0, 100, 1, 0], ['2026-10-06', 'qwen-3-235b-a22b-instruct-2507', 4000, 0, 1200, 5, 0]])
      && cb.direct.meta.rows === 4 && cb.direct.meta.rejected === 2 && cb.direct.meta.cachedColumn === false
      && JSON.stringify(cb.direct.split) === JSON.stringify([['2026-10-07', 1000, 3000, 200, 1]]) && cb.direct.splitCached && JSON.stringify(cb.direct.total) === JSON.stringify([['2026-10-07', 1000, 3000, 200, 7]]) && cb.direct.totalCached, JSON.stringify(cb.direct));
    ok('cerebras CSV (B3): Imports lands the report under cerebras-usage-csv (3 buckets, no billed), connects the cerebras card as "usage CSV (no key)" while the Imports card stays off and the generic csv source is untouched; a re-drop merges by day/model (same totals); the same file without "cerebras" in its name is a generic import that leaves the cerebras source alone',
      !cb.missing && cb.first.t.in === 16000 && cb.first.t.out === 4300 && cb.first.t.msgs === 21 && cb.first.buckets === 3 && cb.first.billed === 0 && cb.first.status === 'ok' && cb.first.label === 'usage CSV (no key)' && cb.first.imports && cb.first.generic
      && /cerebras-usage-report\.csv: Cerebras usage CSV — 4 rows \(exact tokens/.test(cb.first.note) && /2 value\(s\) rejected/.test(cb.first.note) && cb.first.meta.buckets === 3 && cb.first.meta.rejected === 2
      && cb.again.t.in === 16000 && cb.again.t.msgs === 21 && cb.again.buckets === 3 && cb.unnamed.generic && cb.unnamed.cerebrasBuckets === 3 && /usage-report\.csv: imported/.test(cb.unnamed.note), JSON.stringify({ first: cb.first, again: cb.again, unnamed: cb.unnamed }));
    ok('cerebras CSV (B3): a CSV import is a sync of the cerebras card (warn after 8 days → ok, keyed label "3 models" kept, lastSync fresh); an all-undated report imports nothing, connects nothing and says so; the Imports card copy names Cerebras',
      !cb.missing && cb.before === 'warn' && cb.after.status === 'ok' && cb.after.label === '3 models' && cb.after.fresh && !cb.empty.src && !cb.empty.connected && /cerebras-empty\.csv: Cerebras usage CSV — no rows/.test(cb.empty.note)
      && /Cerebras/.test(cb.badge) && /Cerebras/.test(cb.desc) && /Download Report/.test(cb.desc), JSON.stringify({ before: cb.before, after: cb.after, empty: cb.empty, badge: cb.badge }));
    // ---- Plan 9 B4: Alibaba Cloud Model Studio bill CSV — sniffed by header (Instance ID + Usage + an amount column) → exact tokens + billed cost per day under the alibaba-modelstudio card's srcId ----
    const alCsv = read('wave2', 'alibaba', 'model-studio-bill-2026-10.csv');
    const al = await page.evaluate(async (alCsv) => {
      Store.sources = {}; Store.billed = {}; Store.projects = []; Store.connectors = {}; App._drill = null; App.filters.hiddenPlatforms = new Set(); LS.del('view'); View.load();
      if (typeof isAlibabaBillCSV !== 'function' || typeof parseAlibabaBillCSV !== 'function' || !connectorById('alibaba-modelstudio')) return { missing: true };
      const c = connectorById('alibaba-modelstudio');
      const head = (s) => (parseCSV(s.split(/\r?\n/, 1)[0])[0] || []).map(h => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
      const sum = (rows) => rows.reduce((a, r) => ({ in: a.in + r.in, cw: a.cw + r.cw, cr: a.cr + r.cr, out: a.out + r.out, msgs: a.msgs + r.msgs, est: a.est + (r.est || 0) }), { in: 0, cw: 0, cr: 0, out: 0, msgs: 0, est: 0 });
      const src = () => Store.sources['alibaba-bill-csv'];
      const billedOf = () => Store.billedRows('alibaba-bill-csv').map(b => [b.d, Math.round(b.amount * 100) / 100]);
      const note = () => document.getElementById('import-status').textContent;
      // (1) sniff: the bill header → yes under any name; the Cerebras / Cursor / DeepSeek / Copilot / generic headers → no; the other sniffers do not claim the bill
      const billHead = head(alCsv);
      const sniff = { yes: isAlibabaBillCSV(billHead), cerebras: isAlibabaBillCSV(['date', 'model', 'api_key', 'requests', 'input_tokens', 'output_tokens', 'total_tokens']), generic: isAlibabaBillCSV(['date', 'platform', 'model', 'input_tokens', 'output_tokens']),
        cursor: isAlibabaBillCSV(['date', 'kind', 'model', 'max_mode', 'input_w_cache_write', 'input_w_o_cache_write', 'cache_read', 'output_tokens', 'total_tokens']), deepseek: isAlibabaBillCSV(['utc_date', 'model', 'api_key_name', 'type', 'amount']), copilot: isAlibabaBillCSV(['date', 'app', 'prompt', 'response']),
        noUsage: isAlibabaBillCSV(['billing_cycle', 'instance_id', 'pretax_amount']),
        othersOnBill: isCursorUsageCSV(billHead) || isDeepSeekAmountCSV(billHead, 'model-studio-bill-2026-10.csv') || isDeepSeekCostCSV(billHead, 'model-studio-bill-2026-10.csv') || isCopilotActivityCSV(billHead) || isCerebrasUsageCSV(billHead, 'cerebras-bill.csv') };
      // (2) parser, direct: the fixture + unit scaling (thousand / million) + an undated line without a Billing Cycle column
      const p = parseAlibabaBillCSV(alCsv);
      const direct = { t: sum(p.rows), buckets: p.rows.map(r => [r.d, r.model, r.in, r.cw, r.cr, r.out, r.msgs]).sort(), platforms: [...new Set(p.rows.map(r => r.platform))], billed: p.billed.map(b => [b.d, Math.round(b.amount * 100) / 100]), meta: p.meta };
      const unitHead = 'Billing Time,Instance ID,Usage,Usage Unit,Pretax Amount\n';
      const units = parseAlibabaBillCSV(unitHead + '2026-10-07,text_token;ws;qwen-max;input_token;app,1.5,Thousand Tokens,0.01\n2026-10-07,text_token;ws;qwen-max;output_token;app,2,Million tokens,0.02\n2026-10-07,text_token;ws;qwen-plus;cache_creation_token;app,500,Token,0.00\n');
      const undated = parseAlibabaBillCSV(unitHead + 'not a date,text_token;ws;qwen-max;input_token;app,5,Token,0.01\n');
      const direct2 = { units: units.rows.map(r => [r.d, r.model, r.in, r.cw, r.cr, r.out]).sort(), undated: { rows: undated.rows.length, billed: undated.billed.length, rejected: undated.meta.rejected } };
      // (3) through Imports: rows + billed land under alibaba-bill-csv (platform Alibaba Model Studio), the card connects as "bill CSV (no key)", the Imports card stays off, the generic csv source is untouched; a re-drop changes nothing
      await App.handleImportFiles([new File([alCsv], 'model-studio-bill-2026-10.csv', { type: 'text/csv' })]);
      const first = { t: sum(src().rows), buckets: src().rows.length, platforms: [...new Set(src().rows.map(r => r.platform))], billed: billedOf(), meta: src().meta, note: note(), status: Store.connectorStatus(c), label: (Store.connectors['alibaba-modelstudio'] || {}).label || '', imports: Store.connectors.imports === undefined, generic: !Store.sources.csv };
      await App.handleImportFiles([new File([alCsv], 'model-studio-bill-2026-10.csv', { type: 'text/csv' })]);
      const again = { t: sum(src().rows), buckets: src().rows.length, billed: billedOf() };
      // (4) a re-exported bill for one day replaces that day's row and amount (10-05 qwen-max → in 1000, $9.99) and leaves the other days alone
      await App.handleImportFiles([new File([unitHead + '2026-10-05 10:00:00,text_token;llm-ws1;qwen-max;input_token;app,1000,Token,9.99\n'], 'bill-redo.csv', { type: 'text/csv' })]);
      const redo = { qwenMax1005: src().rows.filter(r => r.d === '2026-10-05' && r.model === 'qwen-max').map(r => [r.in, r.out]), buckets: src().rows.length, billed: billedOf() };
      // (5) a key-connected card 8 days past its model check reads warn; a bill import is a sync of this card → ok, keyed label kept
      Store.setConnector('alibaba-modelstudio', { label: 'dashscope-intl.aliyuncs.com · 3 models', lastSync: Date.now() - 8 * 864e5 });
      const before = Store.connectorStatus(c);
      await App.handleImportFiles([new File([alCsv], 'model-studio-bill-2026-10.csv', { type: 'text/csv' })]);
      const after = { status: Store.connectorStatus(c), label: Store.connectors['alibaba-modelstudio'].label, fresh: Date.now() - Store.connectors['alibaba-modelstudio'].lastSync < 60e3 };
      // (6) a bill whose every line is undated (no Billing Cycle either) touches nothing and says so
      Store.sources = {}; Store.billed = {}; Store.connectors = {};
      await App.handleImportFiles([new File([unitHead + 'not a date,text_token;ws;qwen-max;input_token;app,5,Token,0.01\n'], 'bill-empty.csv', { type: 'text/csv' })]);
      const empty = { src: !!src(), billed: Store.billedRows('alibaba-bill-csv').length, connected: !!Store.connectors['alibaba-modelstudio'], note: note() };
      const badge = document.querySelector('#src-import .badge').textContent, desc = document.querySelector('#src-import .desc').textContent;
      Store.sources = {}; Store.connectors = {}; Store.billed = {}; Store.persist(); App._render();
      return { sniff, direct, direct2, first, again, redo, before, after, empty, badge, desc };
    }, alCsv);
    ok('alibaba bill CSV (B4): sniff takes the bill header (Instance ID + Usage + an amount column) regardless of the file name and refuses the Cerebras, generic (platform), Cursor, DeepSeek and Copilot headers and a bill header without Usage; the other sniffers (incl. Cerebras with "cerebras" in the name) do not claim the bill',
      !al.missing && al.sniff.yes && !al.sniff.cerebras && !al.sniff.generic && !al.sniff.cursor && !al.sniff.deepseek && !al.sniff.copilot && !al.sniff.noUsage && !al.sniff.othersOnBill, JSON.stringify(al.sniff || al));
    ok('alibaba bill CSV (B4): parser — Instance ID billingType;workspaceId;model;tokenType;channel → model = 3rd field, token type = 4th: in 157000 / out 20000 / cr 30000 / msgs 0, exact (est 0), platform Alibaba Model Studio, 4 day·model buckets (the undated qwen-turbo line on the Billing Cycle\'s 1st); billed per bill day from Pretax Amount 10-01 0.01 · 10-05 0.42 · 10-06 1.13; meta rows 7, nonToken 1 (deployment), otherProducts 1 (OSS), rejected 1 ("abc"), cycleDays 1, channels [api, app, console], currency USD',
      !al.missing && al.direct.t.in === 157000 && al.direct.t.out === 20000 && al.direct.t.cr === 30000 && al.direct.t.cw === 0 && al.direct.t.msgs === 0 && al.direct.t.est === 0 && al.direct.platforms.length === 1 && al.direct.platforms[0] === 'Alibaba Model Studio'
      && JSON.stringify(al.direct.buckets) === JSON.stringify([['2026-10-01', 'qwen-turbo', 7000, 0, 0, 0, 0], ['2026-10-05', 'qwen-max', 100000, 0, 0, 20000, 0], ['2026-10-05', 'qwen-plus', 50000, 0, 0, 0, 0], ['2026-10-06', 'qwen-max', 0, 0, 30000, 0, 0]])
      && JSON.stringify(al.direct.billed) === JSON.stringify([['2026-10-01', 0.01], ['2026-10-05', 0.42], ['2026-10-06', 1.13]])
      && al.direct.meta.rows === 7 && al.direct.meta.nonToken === 1 && al.direct.meta.otherProducts === 1 && al.direct.meta.rejected === 1 && al.direct.meta.cycleDays === 1 && JSON.stringify(al.direct.meta.channels) === JSON.stringify(['api', 'app', 'console']) && al.direct.meta.currency === 'USD' && al.direct.meta.amountColumn === 'pretax_amount', JSON.stringify(al.direct));
    ok('alibaba bill CSV (B4): the Usage Unit column scales tokens (1.5 Thousand Tokens → 1500 in; 2 Million tokens → 2,000,000 out; cache_creation_token → cw 500); an undated line without a Billing Cycle is rejected and books nothing',
      !al.missing && JSON.stringify(al.direct2.units) === JSON.stringify([['2026-10-07', 'qwen-max', 1500, 0, 0, 2000000], ['2026-10-07', 'qwen-plus', 0, 500, 0, 0]]) && al.direct2.undated.rows === 0 && al.direct2.undated.billed === 0 && al.direct2.undated.rejected === 1, JSON.stringify(al.direct2));
    ok('alibaba bill CSV (B4): Imports lands the bill under alibaba-bill-csv (4 buckets, platform Alibaba Model Studio, 3 billed days = $1.56), connects the alibaba-modelstudio card as "bill CSV (no key)" while the Imports card stays off and the generic csv source is untouched; the note names the lines, rows and billed total; a re-drop changes nothing; a one-day re-export replaces that day\'s row and amount only',
      !al.missing && al.first.t.in === 157000 && al.first.t.out === 20000 && al.first.t.cr === 30000 && al.first.buckets === 4 && al.first.platforms.length === 1 && al.first.platforms[0] === 'Alibaba Model Studio' && JSON.stringify(al.first.billed) === JSON.stringify([['2026-10-01', 0.01], ['2026-10-05', 0.42], ['2026-10-06', 1.13]])
      && al.first.status === 'ok' && al.first.label === 'bill CSV (no key)' && al.first.imports && al.first.generic && /model-studio-bill-2026-10\.csv: Model Studio bill CSV — 7 lines → 4 day·model rows/.test(al.first.note) && /\$1\.56 billed over 3 days/.test(al.first.note) && /1 dollars-only line/.test(al.first.note) && /1 line\(s\) of other products skipped/.test(al.first.note) && al.first.meta.buckets === 4 && al.first.meta.rows === 7
      && al.again.t.in === 157000 && al.again.buckets === 4 && JSON.stringify(al.again.billed) === JSON.stringify(al.first.billed)
      && JSON.stringify(al.redo.qwenMax1005) === JSON.stringify([[1000, 0]]) && al.redo.buckets === 4 && JSON.stringify(al.redo.billed) === JSON.stringify([['2026-10-01', 0.01], ['2026-10-05', 9.99], ['2026-10-06', 1.13]]), JSON.stringify({ first: al.first, again: al.again, redo: al.redo }));
    ok('alibaba bill CSV (B4): a bill import is a sync of the alibaba-modelstudio card (warn after 8 days → ok, keyed label kept, lastSync fresh); an all-undated bill imports nothing, connects nothing and says so; the Imports card copy names the Model Studio bill CSV',
      !al.missing && al.before === 'warn' && al.after.status === 'ok' && al.after.label === 'dashscope-intl.aliyuncs.com · 3 models' && al.after.fresh && !al.empty.src && al.empty.billed === 0 && !al.empty.connected && /bill-empty\.csv: Model Studio bill CSV — no usable lines/.test(al.empty.note)
      && /Alibaba bill CSV/.test(al.badge) && /Model Studio/.test(al.desc) && /Export Bill CSV/.test(al.desc), JSON.stringify({ before: al.before, after: al.after, empty: al.empty, badge: al.badge }));
    // ---- Plan 9 B6: export-file cards — Mistral Vibe / Sourcegraph Cody / Character.ai (estimated from text, est:1, undated replies skipped + counted per A0 #7)
    //      + the Cursor front door (an export-file card in Coding tools over the existing cursor-csv importer). Fixtures: out/b6/ (gen.mjs documents the totals). ----
    const mvTxt = read('b6', 'mistral-vibe', 'mistral-export.json'), cdTxt = read('b6', 'cody', 'cody-history.json'), caTxt = read('b6', 'characterai', 'character_ai_messages.json'), cursorCsv = read('cursor', 'usage-events.csv');
    const b6 = await page.evaluate(async (mvTxt, cdTxt, caTxt, grokTxt, dscTxt, metaTxt, pxTxt, cursorCsv) => {
      if (typeof parseMistralVibeExport !== 'function' || typeof parseCodyExport !== 'function' || typeof parseCharacterAiExport !== 'function') return { missing: true };
      Store.sources = {}; Store.billed = {}; Store.projects = []; Store.connectors = {}; App._drill = null; App.filters.hiddenPlatforms = new Set(); LS.del('view'); View.load();
      const sum = (rows) => rows.reduce((a, r) => ({ in: a.in + r.in, out: a.out + r.out, msgs: a.msgs + r.msgs, est: a.est && r.est === 1 }), { in: 0, out: 0, msgs: 0, est: true });
      const H = (iso) => new Date(iso).getHours();
      const hours = (rows) => [...new Set(rows.map(r => r.hour))].sort((a, b) => a - b);
      const mv = parseMistralVibeExport(JSON.parse(mvTxt)), cd = parseCodyExport(JSON.parse(cdTxt)), ca = parseCharacterAiExport(JSON.parse(caTxt), 'character_ai_messages.json');
      const noMarks = JSON.parse(mvTxt); delete noMarks.account; noMarks.conversations.forEach(c => delete c.model);
      const kinds = { mv: sniffJSON(JSON.parse(mvTxt), 'mistral-export.json'), mvUnnamed: sniffJSON(JSON.parse(mvTxt), 'export.json'), mvNoMarks: sniffJSON(noMarks, 'conversations.json'),
        cd: sniffJSON(JSON.parse(cdTxt), 'cody-history.json'), ca: sniffJSON(JSON.parse(caTxt), 'character_ai_messages.json'), caUnnamed: sniffJSON(JSON.parse(caTxt), 'messages.json'),
        grok: sniffJSON(JSON.parse(grokTxt), 'grok-export.json'), ds: sniffJSON(JSON.parse(dscTxt), 'deepseek-conversations.json'), meta: sniffJSON(JSON.parse(metaTxt), 'message_1.json'), px: sniffJSON(JSON.parse(pxTxt), 'threads.json') };
      // worker parity: the three kinds rebuild inside parseInWorker exactly like the inline parsers
      const J = JSON.stringify;
      const parity = { mv: J(await parseInWorker('mistral-vibe', mvTxt, null, 'mistral-export.json')) === J(mv), cd: J(await parseInWorker('cody', cdTxt, null, 'cody-history.json')) === J(cd), ca: J(await parseInWorker('characterai', caTxt, null, 'character_ai_messages.json')) === J(ca) };
      // Imports: the three files in one batch → own sources, export-file hub cards green, the Imports card counts them
      await App.handleImportFiles([new File([mvTxt], 'mistral-export.json', { type: 'application/json' }), new File([cdTxt], 'cody-history.json', { type: 'application/json' }), new File([caTxt], 'character_ai_messages.json', { type: 'application/json' })]);
      const note = document.getElementById('import-status').textContent, importsLabel = (Store.connectors.imports || {}).label || null;   // the batch's own label (the single-file drops below rewrite it)
      const srcs = ['mistral-vibe-export', 'cody-export', 'characterai-export'].map(id => Store.sources[id] ? sum(Store.sources[id].rows).msgs : null);
      // a second Character.ai message file merges; re-importing the first replaces only itself (perSid, like Perplexity / Meta AI)
      const ca2 = JSON.parse(caTxt); ca2.chats[0].messages = ca2.chats[0].messages.slice(0, 2); ca2.chats[0].external_id = 'chat2';
      await App.handleImportFiles([new File([JSON.stringify(ca2)], 'character_ai_messages_2.json', { type: 'application/json' })]);
      const caAfterSecond = sum(Store.sources['characterai-export'].rows).msgs;
      await App.handleImportFiles([new File([caTxt], 'character_ai_messages.json', { type: 'application/json' })]);
      const caAfterReimport = sum(Store.sources['characterai-export'].rows).msgs;
      App.renderHub();
      const hub = ['mistral-vibe', 'cody', 'characterai'].map(id => (document.querySelector(`#accounts-hub .acct[data-connector="${id}"] .dot`) || {}).className || 'missing');
      // the Cursor front door: off before the CSV, ok (green in the Coding group) after
      const cur = connectorById('cursor');
      const curBefore = cur ? Store.connectorStatus(cur) : null;
      await App.handleImportFiles([new File([cursorCsv], 'usage-events.csv', { type: 'text/csv' })]);
      const curAfter = cur ? Store.connectorStatus(cur) : null;
      App.renderHub();
      const curHub = (document.querySelector('#accounts-hub .hub-group[data-group="coding"] .acct[data-connector="cursor"] .dot') || {}).className || 'missing';
      const badge = document.querySelector('#src-import .badge').textContent, desc = document.querySelector('#src-import .desc').textContent;
      const out = { mv: { ...sum(mv.rows), meta: mv.meta, models: [...new Set(mv.rows.map(r => r.model))].sort(), plat: mv.rows[0] && mv.rows[0].platform, hours: hours(mv.rows), expHours: [...new Set([H('2026-08-10T09:00:05Z'), H('2026-08-10T09:00:00Z'), H('2026-08-11T08:00:03Z')])].sort((a, b) => a - b) },
        cd: { ...sum(cd.rows), meta: cd.meta, models: [...new Set(cd.rows.map(r => r.model))].sort(), plat: cd.rows[0] && cd.rows[0].platform, days: [...new Set(cd.rows.map(r => r.d))].sort(), expDays: [...new Set([dayKey(new Date('2026-08-10T09:00:05Z')), dayKey(new Date('2026-08-11T08:00:03Z'))])].sort() },
        ca: { ...sum(ca.rows), meta: ca.meta, plat: ca.rows[0] && ca.rows[0].platform, model: ca.rows[0] && ca.rows[0].model, sid: ca.rows[0] && ca.rows[0].sid, hours: hours(ca.rows), expHours: [...new Set([H('2026-08-10T09:00:05Z'), H('2026-08-10T21:30:05Z'), H('2026-08-11T08:00:03Z')])].sort((a, b) => a - b) },
        kinds, parity, note, srcs, caAfterSecond, caAfterReimport, hub, importsLabel, badge, desc, order: PLATFORM_ORDER, imports: connectorById('imports').srcIds,
        cursor: cur ? { kind: cur.kind, cat: cur.category, quality: cur.quality, srcIds: cur.srcIds, platform: cur.platform, before: curBefore, after: curAfter, hub: curHub, note: cur.qualityNote, usage: (cur.links || {}).usage || '', inImports: connectorById('imports').srcIds.includes('cursor-csv') } : null };
      Store.sources = {}; Store.connectors = {}; Store.billed = {}; Store.persist(); App._render();
      return out;
    }, mvTxt, cdTxt, caTxt, grokTxt, dscTxt, metaTxt, pxTxt, cursorCsv);
    ok('mistral vibe (B6): export parsed (est. in=16 out=23 msgs=3; 3 conversations; 1 undated reply skipped; model per conversation — mistral-large-latest, else "mistral"; a message created_at, else the conversation\'s; parts[] content; hours kept) as platform "Mistral Vibe"',
      !b6.missing && b6.mv.in === 16 && b6.mv.out === 23 && b6.mv.msgs === 3 && b6.mv.est && b6.mv.meta.convs === 3 && b6.mv.meta.skipped === 1 && JSON.stringify(b6.mv.models) === JSON.stringify(['mistral', 'mistral-large-latest']) && b6.mv.plat === 'Mistral Vibe'
      && JSON.stringify(b6.mv.hours) === JSON.stringify(b6.mv.expHours), JSON.stringify(b6.mv));
    ok('cody (B6): History > Export JSON parsed (est. in=16 out=23 msgs=3 of 3 chats; 1 undated reply skipped; the interaction timestamp, else the chat\'s key; chatModel else "cody"; displayText fallback; an unanswered turn is nothing) as platform "Sourcegraph Cody"',
      !b6.missing && b6.cd.in === 16 && b6.cd.out === 23 && b6.cd.msgs === 3 && b6.cd.est && b6.cd.meta.chats === 3 && b6.cd.meta.skipped === 1 && JSON.stringify(b6.cd.models) === JSON.stringify(['anthropic/claude-sonnet-4-5', 'cody']) && b6.cd.plat === 'Sourcegraph Cody'
      && JSON.stringify(b6.cd.days) === JSON.stringify(b6.cd.expDays), JSON.stringify(b6.cd));
    ok('character.ai (B6): the message list parsed with the tolerant human flags (author.is_human / is_human / src__is_human), text / raw_content and create_time / created_at / created (est. in=16 out=23 msgs=3; 1 undated reply skipped; hours kept) as platform "Character.ai", model character.ai, sid = file name',
      !b6.missing && b6.ca.in === 16 && b6.ca.out === 23 && b6.ca.msgs === 3 && b6.ca.est && b6.ca.meta.skipped === 1 && b6.ca.plat === 'Character.ai' && b6.ca.model === 'character.ai' && b6.ca.sid === 'character_ai_messages.json'
      && JSON.stringify(b6.ca.hours) === JSON.stringify(b6.ca.expHours), JSON.stringify(b6.ca));
    ok('sniff (B6): mistral-vibe-export (by name, or by the account block / a Mistral-family model — conversations.json with neither stays unknown) / cody-export / characterai-export (name-gated: messages.json → unknown); the Wave 2 fixtures still sniff as grok / deepseek-chat / meta-ai / perplexity; the three kinds rebuild in parseInWorker with identical output',
      !b6.missing && b6.kinds.mv === 'mistral-vibe-export' && b6.kinds.mvUnnamed === 'mistral-vibe-export' && b6.kinds.mvNoMarks === 'unknown' && b6.kinds.cd === 'cody-export' && b6.kinds.ca === 'characterai-export' && b6.kinds.caUnnamed === 'unknown'
      && b6.kinds.grok === 'grok-export' && b6.kinds.ds === 'deepseek-chat-export' && b6.kinds.meta === 'meta-ai-export' && b6.kinds.px === 'perplexity-export' && b6.parity.mv && b6.parity.cd && b6.parity.ca, JSON.stringify({ kinds: b6.kinds, parity: b6.parity }));
    ok('imports (B6): one batch lands the three exports under their own sources (msgs 3 / 3 / 3), the notes name each with the undated count, the export-file hub cards turn green and the Imports card reads "3 file(s) imported"; a second Character.ai message file merges (4) and the first re-imported replaces only itself (4); srcIds / PLATFORM_ORDER / badge / copy list Mistral Vibe, Cody and Character.ai',
      !b6.missing && JSON.stringify(b6.srcs) === JSON.stringify([3, 3, 3]) && /Mistral Vibe export — 3 conversations, 3 replies/.test(b6.note) && /1 undated reply skipped/.test(b6.note) && /Cody export — 3 chats, 3 replies/.test(b6.note) && /Character\.ai export — 3 replies/.test(b6.note)
      && b6.hub.every(cls => /\bok\b/.test(cls)) && b6.importsLabel === '3 file(s) imported' && b6.caAfterSecond === 4 && b6.caAfterReimport === 4
      && ['mistral-vibe-export', 'cody-export', 'characterai-export'].every(id => b6.imports.includes(id)) && ['Mistral Vibe', 'Sourcegraph Cody', 'Character.ai'].every(p => b6.order.includes(p))
      && /Mistral Vibe/.test(b6.badge) && /Cody/.test(b6.badge) && /Character\.ai/.test(b6.badge) && /Mistral Vibe/.test(b6.desc) && /Cody/.test(b6.desc) && /Character\.ai/.test(b6.desc),
      JSON.stringify({ srcs: b6.srcs, note: b6.note, hub: b6.hub, importsLabel: b6.importsLabel, caAfterSecond: b6.caAfterSecond, caAfterReimport: b6.caAfterReimport, badge: b6.badge }));
    ok('cursor (B6 front door): the Cursor card is an export-file entry in Coding tools (quality exact, srcIds [cursor-csv] ⊂ imports.srcIds, platform Cursor, usage link = cursor.com/dashboard) whose copy says the local state.vscdb carries no real token counts, points at Export CSV and marks the team Admin API collector-only; off before a usage-events CSV import, ok (green in the Coding group) after it',
      !b6.missing && !!b6.cursor && b6.cursor.kind === 'export-file' && b6.cursor.cat === 'coding' && b6.cursor.quality === 'exact' && JSON.stringify(b6.cursor.srcIds) === JSON.stringify(['cursor-csv']) && b6.cursor.platform === 'Cursor' && b6.cursor.inImports
      && /cursor\.com\/dashboard/.test(b6.cursor.usage) && /state\.vscdb/.test(b6.cursor.note) && /no real token counts/i.test(b6.cursor.note) && /Export CSV/.test(b6.cursor.note) && /Admin API/.test(b6.cursor.note) && /collector/i.test(b6.cursor.note)
      && b6.cursor.before === 'off' && b6.cursor.after === 'ok' && /\bok\b/.test(b6.cursor.hub), JSON.stringify(b6.cursor && { ...b6.cursor, note: b6.cursor.note.slice(0, 120) }));
  } finally {
    await page.close();
  }
}
