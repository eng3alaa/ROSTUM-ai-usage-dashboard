// Plan 9 / A1 — the generated price data model. The JSON in docs/superpowers/specs/ is the source of truth; tests/tools/sync-prices.mjs
// renders it into the HTML's PRICES block (PRICES_VERIFIED_ON, DEFAULT_PRICES, PRICE_OVERRIDES, MODEL_ALIASES). This check loads the
// same JSON in Node and asserts, in the page, that Pricing.resolve() lands where the JSON says for EVERY id: rows[].ids → the row's
// label (ids that are also retired aliases price as their successor and carry aliasOf), overrides → the platform row only when the
// platform is given, aliases → aliasOf === successor and never the fallback; the ids asserted by 88/97 keep their labels; a user-edited
// LS 'prices' list still replaces the rows only; the drift guard (sync-prices --check) exits 0; the file stays ≤ 1,024 KB (the Plan 9 gate, 800 KB until B6).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { openDashboard } from '../lib/harness.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const JSON_PATH = path.join(ROOT, 'docs', 'superpowers', 'specs', '2026-10-15-price-rows.json');

export async function run({ browser, ok }) {
  const json = JSON.parse(fs.readFileSync(JSON_PATH, 'utf8'));
  const { page } = await openDashboard(browser);
  try {
    const res = await page.evaluate(json => {
      LS.del('prices'); Pricing.load();
      // top-level const declarations are not globalThis properties — read them through typeof guards so a missing constant is a FAIL, not a throw
      const VERIFIED = typeof PRICES_VERIFIED_ON !== 'undefined' ? PRICES_VERIFIED_ON : undefined;
      const ovr = typeof PRICE_OVERRIDES !== 'undefined' ? PRICE_OVERRIDES : undefined;
      const al = typeof MODEL_ALIASES !== 'undefined' ? MODEL_ALIASES : undefined;
      const aliasOf = {}; for (const a of json.retired_aliases) if (a.successor) aliasOf[a.id.toLowerCase()] = a.successor;
      const succOf = (id) => aliasOf[String(id).toLowerCase()] || aliasOf[normalizeModelId(id)] || null;
      // (1) every id in rows[].ids
      const rowBad = []; let ids = 0, aliased = 0;
      for (const r of json.rows) for (const id of r.ids) {
        ids++;
        const hit = Pricing.resolve(id), succ = succOf(id);
        if (succ) { aliased++; const want = Pricing.resolve(succ).label; if (hit.label !== want || hit.aliasOf !== succ) rowBad.push([id, 'alias→' + succ, want, hit.label, hit.aliasOf || null]); }
        else if (hit.label !== r.label) rowBad.push([id, r.label, hit.label]);
      }
      // (2) every override: with the platform → the override row; without → something else
      const ovBad = []; let ovIds = 0;
      for (const o of json.overrides) for (const id of o.ids) {
        ovIds++;
        const a = Pricing.resolve(id, o.platform), b = Pricing.resolve(id);
        if (a.label !== o.label || b.label === o.label) ovBad.push([id, o.platform, o.label, a.label, b.label]);
      }
      // (3) every alias with a successor: aliasOf set, never the fallback row
      const alBad = []; let alIds = 0, noSucc = 0;
      for (const a of json.retired_aliases) {
        if (!a.successor) { noSucc++; continue; }
        alIds++;
        const h = Pricing.resolve(a.id);
        if (h.aliasOf !== a.successor || Pricing.isFallback(a.id)) alBad.push([a.id, a.successor, h.label, h.aliasOf || null, Pricing.isFallback(a.id)]);
      }
      // (4) legacy ids asserted by 88 / 97
      const L = (m) => Pricing.resolve(m).label;
      const legacy = {
        'claude-opus-4.1': L('claude-opus-4.1'), 'claude-4.1-opus': L('claude-4.1-opus'),
        'anthropic.claude-opus-4-1-20250805-v1:0': L('anthropic.claude-opus-4-1-20250805-v1:0'), 'claude-opus-4-1-20250805': L('claude-opus-4-1-20250805'),
        'gpt-5.4': L('gpt-5.4'), 'gemini-2.5-flash': L('gemini-2.5-flash'), 'claude-3.5-sonnet': L('claude-3.5-sonnet'),
      };
      // (5) constants + the returned object is a copy (the cached row in Pricing.rows never gains aliasOf)
      const grok = Pricing.resolve('grok-4'); const grok2 = Pricing.resolve('GROK-4');
      const rowHasAlias = Pricing.rows.some(r => 'aliasOf' in r);
      const alKeysLower = !!al && Object.keys(al).every(k => k === k.toLowerCase());
      // (6) Pricing.cost passes the row's platform; isFallback takes the platform too
      const o0 = json.overrides[0]; const M = { in: 1e6, out: 1e6, cw: 0, cr: 0 };
      const costOv = Pricing.cost(o0.ids[0], { ...M, platform: o0.platform }), costNo = Pricing.cost(o0.ids[0], M);
      const d0 = Pricing.resolve(o0.ids[0]);
      // (7) A sparse custom list provides too little base evidence to infer deletions.
      LS.del('prices.fix'); LS.del('prices.bak1');
      LS.set('prices', [{ pat: '^mine$', label: 'Mine', in: 1, out: 2, cw: 0, cr: 0 }, { pat: '.*', label: 'Unknown model', in: 3, out: 15, cw: 3.75, cr: 0.3 }]);
      Pricing.load();
      const migrated = LS.get('prices', null);
      const removedLegacy = [];
      const user = { mine: Pricing.resolve('mine').label, rows: Pricing.rows.length, first: Pricing.rows[0].pat, newDefaultsKept: DEFAULT_PRICES.every(d => Pricing.rows.some(r => r.pat === d.pat)), removedLegacy, aliasStill: Pricing.resolve('grok-4').aliasOf || null, ovStill: Pricing.resolve(o0.ids[0], o0.platform).label, fbStill: Pricing.isFallback('zzz-never'),
        migrated: { v: migrated && migrated.v, added: migrated && migrated.added && migrated.added.map(r => r.pat), edited: migrated && migrated.edited && migrated.edited.length, removed: migrated && migrated.removed } };
      Pricing.reset();
      user.afterReset = Pricing.rows.length; user.resetLast = Pricing.rows[Pricing.rows.length - 1].pat;
      // (8) One real edit alone also provides no evidence of historical deletions.
      LS.del('prices.fix'); LS.del('prices.bak1');
      const r0 = json.rows.findIndex(r => r.ids.some(id => !succOf(id)));   // a row with an id that is not also a retired alias (an alias id prices as its successor, by design)
      const d0row = DEFAULT_PRICES[r0], plainId = json.rows[r0].ids.find(id => !succOf(id));
      LS.set('prices', [{ pat: d0row.pat, label: d0row.label, in: 99, out: d0row.out, cw: d0row.cw, cr: d0row.cr }]);
      Pricing.load();
      const loadedEdit = Pricing.rows.find(r => r.pat === d0row.pat);
      const removedEdit = [];
      const legacyEdit = { rows: Pricing.rows.length, in: loadedEdit.in, c: loadedEdit.c, at: loadedEdit.at, src: loadedEdit.src, pat: loadedEdit.pat, resolvedIn: Pricing.resolve(plainId).in, removedEdit,
        blob: (({ v, edited, added, removed }) => ({ v, edited: edited.map(r => r.pat + '|' + r.in), added: added.length, removed }))(LS.get('prices', null)) };
      // (9) A0 #32: the editor's own operations on the merged list — delete a default row, add a row after a given row, edit another — survive save + load
      //     through the edits shape (removed / added-with-anchor / edited) with the row order kept; reset forgets them all
      LS.del('prices'); Pricing.load();
      const victim = Pricing.rows[5].pat, anchor = Pricing.rows[10].pat, editedPat = Pricing.rows[20].pat;
      Pricing.rows.splice(5, 1);
      Pricing.rows.splice(10, 0, { pat: '^added-after-ten$', label: 'Added', in: 7, out: 8, cw: 0, cr: 0 });   // right after what is now rows[9] (the anchor)
      Pricing.rows[20].out = 123;   // rows[20] after the splices above
      const editedPat2 = Pricing.rows[20].pat;
      Pricing.save();
      const blob = LS.get('prices', null);
      Pricing.load();
      const edits = { rows: Pricing.rows.length, victimGone: !Pricing.rows.some(r => r.pat === victim), addedAt: Pricing.rows.findIndex(r => r.pat === '^added-after-ten$'), anchorAt: Pricing.rows.findIndex(r => r.pat === anchor),
        addedResolves: Pricing.resolve('added-after-ten').label, editedOut: Pricing.rows.find(r => r.pat === editedPat2).out, editedC: Pricing.rows.find(r => r.pat === editedPat2).c,
        blob: { v: blob.v, removed: blob.removed, added: blob.added.map(r => [r.pat, r.after]), edited: blob.edited.map(r => [r.pat, r.out]) }, sameEditedPat: editedPat !== victim && editedPat2 !== '^added-after-ten$' };
      Pricing.reset();
      edits.afterReset = Pricing.rows.length; edits.resetBlob = LS.get('prices', null);
      LS.del('prices'); Pricing.load();
      return {
        ids, aliased, rowBad: rowBad.slice(0, 10), rowBadN: rowBad.length, ovIds, ovBad, alIds, noSucc, alBad: alBad.slice(0, 10), alBadN: alBad.length, legacy,
        verifiedOn: VERIFIED, defaults: DEFAULT_PRICES.length, lastPat: DEFAULT_PRICES[DEFAULT_PRICES.length - 1].pat, lastRow: JSON.stringify((({ pat, label, in: i, out, cw, cr }) => ({ pat, label, in: i, out, cw, cr }))(DEFAULT_PRICES[DEFAULT_PRICES.length - 1])),
        ovN: ovr ? ovr.length : null, alN: al ? Object.keys(al).length : null, alKeysLower,
        grokAlias: grok.aliasOf || null, grokAlias2: grok2.aliasOf || null, grokLabel: grok.label, rowHasAlias, copy: grok !== Pricing.rows.find(r => r.label === grok.label),
        costOv, costNo, costOvWant: o0.in + o0.out, costNoWant: d0.in + d0.out, user, legacyEdit, edits,
      };
    }, json);
    const nSucc = json.retired_aliases.filter(a => a.successor).length;
    ok(`prices (Plan 9): every id in rows[].ids resolves to its row (${json.rows.length} rows, ${res.ids} ids; ids that are also retired aliases price as their successor with aliasOf)`,
      res.ids === 399 && res.rowBadN === 0, `mismatches ${res.rowBadN}: ${JSON.stringify(res.rowBad)}`);
    ok(`prices: every override (${json.overrides.length} rows, ${res.ovIds} ids) wins only when its platform is given — resolve(id, platform).label === override.label and resolve(id).label !== it`,
      res.ovIds > 0 && res.ovBad.length === 0, JSON.stringify(res.ovBad));
    ok(`prices: every retired alias with a successor (${nSucc}) resolves with aliasOf === successor and is never the fallback row (${res.noSucc} aliases without a successor fall to Unknown by design)`,
      res.alIds === nSucc && res.alBadN === 0, `mismatches ${res.alBadN}: ${JSON.stringify(res.alBad)}`);
    ok('prices: the ids asserted by 88/97 keep their labels (opus-4.1 dotted / family-last / Bedrock / dated → Opus 4 / 4.1; gpt-5.4; gemini-2.5-flash; claude-3.5-sonnet → Sonnet 4.x / 3.x)',
      res.legacy['claude-opus-4.1'] === 'Claude Opus 4 / 4.1' && res.legacy['claude-4.1-opus'] === 'Claude Opus 4 / 4.1' && res.legacy['anthropic.claude-opus-4-1-20250805-v1:0'] === 'Claude Opus 4 / 4.1'
      && res.legacy['claude-opus-4-1-20250805'] === 'Claude Opus 4 / 4.1' && res.legacy['gpt-5.4'] === 'GPT-5.4' && res.legacy['gemini-2.5-flash'] === 'Gemini 2.5 Flash' && res.legacy['claude-3.5-sonnet'] === 'Claude Sonnet 4.x / 3.x',
      JSON.stringify(res.legacy));
    ok(`prices: PRICES_VERIFIED_ON === json.generated (${json.generated}); DEFAULT_PRICES has ${json.rows.length} rows ending in the unchanged '.*' Unknown-model row; PRICE_OVERRIDES ${json.overrides.length}; MODEL_ALIASES ${nSucc} lowercased keys`,
      res.verifiedOn === json.generated && res.defaults === json.rows.length && res.lastPat === '.*' && res.lastRow === JSON.stringify({ pat: '.*', label: 'Unknown model', in: 3, out: 15, cw: 3.75, cr: 0.3 })
      && res.ovN === json.overrides.length && res.alN === nSucc && res.alKeysLower,
      JSON.stringify({ verifiedOn: res.verifiedOn, defaults: res.defaults, lastPat: res.lastPat, lastRow: res.lastRow, ovN: res.ovN, alN: res.alN, alKeysLower: res.alKeysLower }));
    ok('prices: resolve() returns a copy — aliasOf lives on the returned object (grok-4 → grok-4.3, case-insensitive), never on the row in Pricing.rows',
      res.grokAlias === 'grok-4.3' && res.grokAlias2 === 'grok-4.3' && !res.rowHasAlias && res.copy, JSON.stringify({ grokAlias: res.grokAlias, grokAlias2: res.grokAlias2, grokLabel: res.grokLabel, rowHasAlias: res.rowHasAlias, copy: res.copy }));
    ok('prices: Pricing.cost(model, t) passes t.platform — an overridden id costs the override rate with the platform and the default rate without',
      Math.abs(res.costOv - res.costOvWant) < 1e-9 && Math.abs(res.costNo - res.costNoWant) < 1e-9 && res.costOv !== res.costNo, JSON.stringify({ costOv: res.costOv, costNo: res.costNo, costOvWant: res.costOvWant, costNoWant: res.costNoWant }));
    ok('prices: a sparse legacy list keeps Mine first and every default, with aliases/overrides intact; reset restores defaults',
      res.user.mine === 'Mine' && res.user.rows === json.rows.length + 1 - res.user.removedLegacy.length && res.user.first === '^mine$' && res.user.newDefaultsKept && res.user.aliasStill === 'grok-4.3' && res.user.ovStill === json.overrides[0].label && res.user.fbStill === true
      && res.user.migrated.v === 2 && JSON.stringify(res.user.migrated.added) === JSON.stringify(['^mine$']) && res.user.migrated.edited === 0 && JSON.stringify(res.user.migrated.removed) === JSON.stringify(res.user.removedLegacy)
      && res.user.afterReset === json.rows.length && res.user.resetLast === '.*', JSON.stringify(res.user));
    ok('prices: one sparse legacy edit keeps its values/provenance and every default; no deletions are inferred',
      res.legacyEdit.rows === json.rows.length - res.legacyEdit.removedEdit.length && res.legacyEdit.in === 99 && res.legacyEdit.resolvedIn === 99 && res.legacyEdit.c === 'user' && res.legacyEdit.at === null && res.legacyEdit.src === null
      && res.legacyEdit.blob.v === 2 && JSON.stringify(res.legacyEdit.blob.edited) === JSON.stringify([res.legacyEdit.pat + '|99']) && res.legacyEdit.blob.added === 0 && JSON.stringify(res.legacyEdit.blob.removed) === JSON.stringify(res.legacyEdit.removedEdit), JSON.stringify(res.legacyEdit));
    ok('prices (A0 #32): editor operations survive save + load through the edits shape — a deleted default stays deleted (removed), an added row keeps its place right after its anchor (added + after) and resolves, an edited row keeps its new price (edited, c: user); reset forgets them (empty edits blob)',
      res.edits.sameEditedPat && res.edits.rows === json.rows.length && res.edits.victimGone && res.edits.addedAt === res.edits.anchorAt + 1 && res.edits.addedResolves === 'Added' && res.edits.editedOut === 123 && res.edits.editedC === 'user'
      && res.edits.blob.v === 2 && res.edits.blob.removed.length === 1 && res.edits.blob.added.length === 1 && res.edits.blob.added[0][0] === '^added-after-ten$' && res.edits.blob.edited.length === 1 && res.edits.blob.edited[0][1] === 123
      && res.edits.afterReset === json.rows.length && res.edits.resetBlob && res.edits.resetBlob.added.length === 0 && res.edits.resetBlob.edited.length === 0 && res.edits.resetBlob.removed.length === 0, JSON.stringify(res.edits));
    const mm = await page.evaluate(() => { LS.del('prices'); Pricing.load(); const r = (id) => { const h = Pricing.resolve(id); return { label: h.label, alias: h.aliasOf || null, fallback: !!h.fallback }; }; return { m25: r('MiniMax-M2.5'), m27: r('MiniMax-M2.7'), aliasKeys: Object.keys(MODEL_ALIASES).filter(k => /minimax-m2\.[57]/.test(k)) }; });
    ok('prices (A0 data fix): MiniMax-M2.5 / M2.7 are priced by their own rows (the vendor still lists them) — no alias key, aliasOf null, not the fallback',
      mm.m25.label === 'MiniMax-M2.5 (legacy)' && mm.m25.alias === null && !mm.m25.fallback && mm.m27.label === 'MiniMax-M2.7' && mm.m27.alias === null && !mm.m27.fallback && mm.aliasKeys.length === 0
      && !json.retired_aliases.some(a => /^MiniMax-M2\.[57]$/.test(a.id)), JSON.stringify(mm));
    const astra = await page.evaluate(() => {
      const resolve = id => Pricing.resolve(id, 'OpenAI Codex CLI');
      const hit = resolve('gpt-6.3-astra');
      const near = ['gpt-6.2-astra', 'gpt-6x3-astra', 'gpt-6.3-astra-healthcare', 'gpt-6.3-astra-law', 'custom-gpt-6.3-astra'];
      const wrong = near.filter(m => resolve(m).label === 'GPT-6.3 Astra');
      return { hit, wrong };
    });
    const { hit, wrong } = astra;
    ok('prices: Codex CLI prices GPT-6.3 Astra at standard rates and excludes unrelated ids',
      hit.label === 'GPT-6.3 Astra' && hit.in === 8 && hit.out === 40 && hit.cw === 10 && hit.cr === 0.4 && !wrong.length, JSON.stringify(astra));
    for (const [id, platform, label, input] of [
      ['gpt-6.3-astra', 'OpenAI Codex CLI', 'GPT-6.3 Astra', 8],
      ['chat-latest', 'OpenAI API', 'Chat Latest', 5],
      ['hydra-1-flash', 'Perplexity API', 'Hydra 1 Flash', 0.15],
      ['perplexity/hydra-1-flash', 'OpenRouter', 'Hydra 1 Flash', 0.15],
    ]) {
      const { custom, restored } = await page.evaluate(([id, platform]) => {
        const rule = { after: '^composer-1', pat: id.replace('.', '[.]'), label: 'Mine', in: 7, out: 40, cw: 10, cr: 0.4 };
        let custom;
        try {
          LS.set('prices', { v: 2, added: [rule], edited: [], removed: [] });
          Pricing.load();
          custom = Pricing.resolve(id, platform);
        } finally {
          LS.del('prices'); Pricing.load();
        }
        return { custom, restored: Pricing.resolve(id, platform) };
      }, [id, platform]);
      ok('prices: a saved rule after Composer 1 wins until removed for ' + id,
        custom.source === 'user' && custom.in === 7 && restored.source === 'default' && restored.label === label && restored.in === input,
        JSON.stringify({ custom, restored }));
    }
    const title = await page.evaluate(() => App.priceBadges({ priced: 1, model: 'gpt-5.6', platform: 'OpenAI API' })
      .find(b => b.classList.contains('alias-price'))?.title);
    ok('prices: the gpt-5.6 alias badge explains vendor routing',
      title === 'The vendor routes and bills gpt-5.6 as gpt-5.6-sol, so that row prices it', title);
  } finally {
    await page.close();
  }
  // drift guard: the HTML block must equal a fresh render of the JSON
  const chk = spawnSync(process.execPath, [path.join(ROOT, 'tests', 'tools', 'sync-prices.mjs'), '--check'], { cwd: ROOT, encoding: 'utf8' });
  ok('prices: node tests/tools/sync-prices.mjs --check exits 0 (PRICES block == fresh render of the JSON)', chk.status === 0, String((chk.stdout || '') + (chk.stderr || '')).trim().slice(0, 400));
  const html = fs.readFileSync(path.join(ROOT, 'AI Usage Dashboard.html'));
  ok('prices: AI Usage Dashboard.html is ≤ 1,024 KB with the full price list inline (the Plan 9 gate, raised from 800 KB in B6)', html.length <= 1024 * 1024, Math.round(html.length / 1024) + ' KB');
}
