import { openDashboard } from '../lib/harness.mjs';

// Skip work the user cannot see: collapsed sections skipped (and healed on expand / built for print),
// the hidden daily table twin built on demand, resize redrawing only the charts when their width changed, ColorMap persisting only real changes.
// Every block compares the optimised output with the unoptimised one in the same page and pins the saving structurally (call / write counts).
export async function run({ browser, ok }) {
  const { page } = await openDashboard(browser);
  const frames = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  try {
    await page.setViewport({ width: 1280, height: 900 });
    await page.evaluate(() => {
      window.__seed = () => {
        Store.sources = {}; Store.billed = {}; Store.projects = []; Store.connectors = {};
        App._drill = null; App.filters.hiddenPlatforms = new Set(); App.filters.range = '30'; App.filters.group = 'platform'; App.filters.metric = 'cost';
        LS.del('view'); View.load(); App.applyCollapse(); App.applyInsightHides();
        const t = todayKey(), rows = (platform, models, n, extra = () => ({})) => {
          const out = []; for (let i = 0; i < n; i++) out.push({ d: addDays(t, -(i % 45)), platform, model: models[i % models.length], in: 1000 + 37 * i, cw: i % 3, cr: 100 + i, out: 50 + i % 11, msgs: 1, hour: i % 24, ...extra(i) });
          return out;
        };
        Store.setSource('anthropic', rows('Anthropic API', ['claude-sonnet-5', 'claude-opus-5', 'mystery-model-x'], 120), {});
        Store.setSource('openai', rows('OpenAI API', ['gpt-5.4', 'o3'], 90), {});
        Store.setSource('local', rows('Claude Code/Desktop', ['claude-sonnet-5'], 60, i => ({ sid: 's' + i, local: i % 5 === 0 ? 1 : undefined })), {});
        Store.setSource('local-import', rows('Claude Code/Desktop', ['claude-sonnet-5'], 40, i => ({ sid: 's' + (i * 2) })), {});
        Budgets.set('total', 5); Budgets.set('Anthropic API', 3);
      };
      // everything a render writes, minus the "rendered HH:MM" clock in the subtitle
      window.__capture = () => {
        const ids = ['alerts', 'platform-chips', 'kpis', 'insights', 'narrative', 'accounts-hub', 'budget-editor', 'daily-chart', 'daily-legend', 'models-chart', 'models-table',
          'share-chart', 'share-legend', 'share-table', 'breakdown-table', 'projects-table', 'pricing-groups'];
        const o = {}; for (const id of ids) o[id] = document.getElementById(id).innerHTML;
        o.sub = document.getElementById('last-updated').textContent.replace(/ · rendered .*$/, '');
        return o;
      };
      window.__seed();
    });

    // ---- 1. collapsed sections are skipped, healed on expand, built for print ----
    const col = await page.evaluate(async () => {
      __seed(); App._render();
      const refAll = __capture();
      const wrap = (name) => { const f = App[name]; let n = 0; App[name] = function (...a) { n++; return f.apply(this, a); }; return { get n() { return n; }, restore() { App[name] = f; } }; };
      const names = ['renderInsights', 'renderNarrative', 'renderBudgets', 'renderDaily', 'renderModels', 'renderShare', 'renderBreakdown', 'renderProjects'];
      const ids = ['insights', 'narrative', 'budgets', 'daily', 'models', 'share', 'breakdown', 'projects'];
      const real = Pricing.cost; let costCalls = 0; Pricing.cost = function (...a) { costCalls++; return real.apply(this, a); };
      App._render(); const costOpen = costCalls; costCalls = 0;
      for (const id of ids) View._add('collapsed', id);
      App.applyCollapse();
      const spies = names.map(wrap);
      App._render();
      const counts = spies.map(s => s.n), costCollapsed = costCalls;
      const stale = [...App._stale].sort();
      spies.forEach(s => s.restore()); Pricing.cost = real;
      // stale while collapsed: a budget change is not drawn into the hidden narrative / editor …
      Budgets.set('total', 9); App._render();
      const hiddenNarr = document.getElementById('narrative').innerHTML;
      // … and expanding (the test-reset path, no button click) queues a render that brings everything up to date
      LS.del('view'); View.load(); App.applyCollapse();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const healed = __capture(); App._render(); const fresh = __capture();
      const healDiffs = Object.keys(fresh).filter(k => fresh[k] !== healed[k]);
      // print: beforeprint builds collapsed sections too, synchronously
      View._add('collapsed', 'narrative'); View._add('collapsed', 'budgets'); App.applyCollapse();
      Budgets.set('total', 11); App._render();
      const beforePrint = document.getElementById('narrative').innerHTML;
      window.dispatchEvent(new Event('beforeprint'));
      const printed = { n: document.getElementById('narrative').innerHTML, b: document.getElementById('budget-editor').innerHTML, staleAfter: App._stale.size };
      LS.del('view'); View.load(); App.applyCollapse(); App._render();
      const ref = { n: document.getElementById('narrative').innerHTML, b: document.getElementById('budget-editor').innerHTML };
      return { counts, costOpen, costCollapsed, stale, staleKept: hiddenNarr === refAll.narrative, healDiffs, healedStale: App._stale.size, printStaleBefore: beforePrint !== ref.n, printOk: printed.n === ref.n && printed.b === ref.b, printStale: printed.staleAfter };
    });
    ok('collapse: a collapsed section is not built (insights, narrative, budgets, daily, models, share, breakdown, projects renderers 0 calls; Pricing.cost calls fall) and is remembered as stale',
      col.counts.every(n => n === 0) && col.costCollapsed < col.costOpen / 2 && col.stale.join() === 'breakdown,budgets,daily,insights,models,narrative,projects,share', JSON.stringify(col));
    ok('collapse: expanding (any path through applyCollapse) re-renders — every section equals a fresh render, nothing stale is left',
      col.staleKept && col.healDiffs.length === 0 && col.healedStale === 0, JSON.stringify(col));
    ok('collapse: beforeprint builds collapsed sections synchronously, as an all-expanded render would', col.printStaleBefore && col.printOk && col.printStale === 0, JSON.stringify(col));

    // ---- 1b. a collapsed card's head stays on screen: its text follows the metric / range / data like an expanded render's ----
    const heads = await page.evaluate(() => {
      const headIds = ['daily-title', 'daily-hint', 'share-hint', 'narrative-range', 'projects-hint'];
      const read = () => Object.fromEntries(headIds.map(id => [id, document.getElementById(id).textContent]));
      const state = (metric, range, projects) => { App.filters.metric = metric; App.filters.range = range; Store.projects = projects; };
      const proj = [{ project: 'demo', model: 'claude-sonnet-5', msgs: 1, in: 10, cw: 0, cr: 0, out: 5 }];
      const out = [];
      for (const [m0, r0, p0, m1, r1, p1] of [['cost', '30', [], 'tokens', '7', proj], ['tokens', '7', proj, 'cost', '90', []]]) {
        __seed(); state(m0, r0, p0); App._render();
        for (const id of ['daily', 'share', 'narrative', 'projects']) View._add('collapsed', id);
        App.applyCollapse();
        state(m1, r1, p1); App._render();
        const collapsed = read(), stale = [...App._stale].sort().join();
        LS.del('view'); View.load(); App.applyCollapse(); App._render();
        const expanded = read();
        out.push({ collapsed, expanded, stale, same: headIds.every(id => collapsed[id] === expanded[id]) });
      }
      Store.projects = [];
      return out;
    });
    ok('collapse: the head text of a skipped section (daily title/hint, share hint, narrative range, projects hint) equals a fully expanded render after metric, range and data change',
      heads.every(h => h.same && h.stale === 'daily,narrative,projects,share') && heads[0].collapsed['daily-title'] !== heads[1].collapsed['daily-title'], JSON.stringify(heads));

    // ---- 2. the hidden daily table twin is built on demand ----
    const tbl = await page.evaluate(() => {
      __seed(); App._render();
      const wrap = document.getElementById('daily-table');
      const hiddenStart = wrap.hidden;
      wrap.replaceChildren(document.createElement('i'));   // sentinel: a hidden twin left alone keeps it
      App._render();
      const lazy = wrap.childNodes.length === 1 && wrap.firstChild.tagName === 'I';
      const days = App._dailyTbl && App._dailyTbl.days.length;
      // the toggle paints it — equal to the eager build of the same render
      document.querySelector('#card-daily .toggle [data-view="table"]').click();
      const toggled = wrap.innerHTML, shown = !wrap.hidden;
      App._render(); const eager = wrap.innerHTML;   // visible → built inside the render, as before
      // shown: every render keeps it current
      document.querySelector('#metric-toggle [data-metric="tokens"]').click(); App._render();
      const tokens = !/\$/.test(wrap.querySelector('tbody').textContent);
      document.querySelector('#metric-toggle [data-metric="cost"]').click(); App._render();
      const dollars = /\$/.test(wrap.querySelector('tbody').textContent);
      // hidden again, data changes, shown again → the new day is there
      document.querySelector('#card-daily .toggle [data-view="chart"]').click();
      const newDay = addDays(todayKey(), -50);
      Store.setSource('openai', Store.sources.openai.rows.concat([{ d: newDay, platform: 'OpenAI API', model: 'o3', in: 5, cw: 0, cr: 0, out: 5, msgs: 1 }]), {});
      App.filters.range = 'all'; App._render();
      document.querySelector('#card-daily .toggle [data-view="table"]').click();
      const hasNew = [...wrap.querySelectorAll('tbody td:first-child')].some(td => td.textContent === newDay);
      document.querySelector('#card-daily .toggle [data-view="chart"]').click();
      return { hiddenStart, lazy, days, shown, same: toggled === eager && toggled.length > 0, tokens, dollars, hasNew };
    });
    ok('daily table: the hidden twin is not rebuilt by a render (sentinel survives) — the inputs are kept', tbl.hiddenStart && tbl.lazy && tbl.days === 30, JSON.stringify(tbl));
    ok('daily table: the Table toggle paints it === the eager build; while shown every render repaints it; data changed while hidden shows on the next toggle',
      tbl.shown && tbl.same && tbl.tokens && tbl.dollars && tbl.hasNew, JSON.stringify(tbl));

    // ---- 3. resize: height-only does nothing, a width change redraws only the charts ----
    await page.evaluate(() => {
      __seed(); App.filters.range = 'all'; App._render();
      window.__spy = {};
      for (const name of ['_render', 'renderDaily', 'renderModels', 'renderShare', 'renderHub']) {
        const f = App[name]; window.__spy[name] = 0; App[name] = function (...a) { window.__spy[name]++; return f.apply(this, a); };
        window.__spy['_' + name] = f;
      }
      window.__charts = () => ['daily-chart', 'models-chart', 'share-chart'].map(id => document.getElementById(id).innerHTML).join('\n');
      window.__w = () => ['daily-chart', 'models-chart', 'share-chart'].map(id => document.querySelector('#' + id + ' > svg').getAttribute('width')).join();
      window.__h0 = { charts: __charts(), kpis: document.getElementById('kpis').innerHTML, sub: document.getElementById('last-updated').textContent, w: __w() };
    });
    await page.setViewport({ width: 1280, height: 700 });
    await new Promise(r => setTimeout(r, 400)); await frames();
    const hOnly = await page.evaluate(() => ({ spy: { ...window.__spy }, same: __charts() === __h0.charts && document.getElementById('kpis').innerHTML === __h0.kpis && document.getElementById('last-updated').textContent === __h0.sub, w: __w() }));
    ok('resize: a height-only resize runs no render and redraws no chart (output unchanged)',
      hOnly.spy._render === 0 && hOnly.spy.renderDaily === 0 && hOnly.spy.renderModels === 0 && hOnly.spy.renderShare === 0 && hOnly.same && hOnly.w === (await page.evaluate(() => __h0.w)), JSON.stringify(hOnly));
    await page.setViewport({ width: 900, height: 700 });
    await new Promise(r => setTimeout(r, 400)); await frames();
    const wCh = await page.evaluate(() => {
      const spy = { ...window.__spy };
      const widths = ['daily', 'models', 'share'].map(k => { const b = document.getElementById(k + '-chart'); return +b.querySelector(':scope > svg').getAttribute('width') === chartWidth(b, k); });
      const charts = __charts(), sub = document.getElementById('last-updated').textContent;
      for (const name of ['_render', 'renderDaily', 'renderModels', 'renderShare', 'renderHub']) App[name] = window.__spy['_' + name];
      App._render();
      const full = __charts();
      // a queued full render wins: the charts-only path does nothing of its own
      let direct = 0; const rd = App.renderDaily; App.renderDaily = function (...a) { direct++; return rd.apply(this, a); };
      App._renderQueued = true; const q = App.render; App.render = () => {}; App._onResizeSettled(); App.render = q; App._renderQueued = false;
      App.renderDaily = rd;
      return { spy, widths, narrower: __w() !== __h0.w, same: charts === full, subKept: sub === __h0.sub, direct };
    });
    ok('resize: a width change redraws only the three charts (no _render, no hub), at the width the builders would use, byte-identical to a full render',
      wCh.spy._render === 0 && wCh.spy.renderHub === 0 && wCh.spy.renderDaily === 1 && wCh.spy.renderModels === 1 && wCh.spy.renderShare === 1 && wCh.widths.every(Boolean) && wCh.narrower && wCh.same && wCh.subKept && wCh.direct === 0, JSON.stringify(wCh));
    await page.setViewport({ width: 1280, height: 900 });
    await new Promise(r => setTimeout(r, 400)); await frames();
    // a resize after midnight (the last render took its date window on another day) renders in full, as before
    const day = await page.evaluate(() => {
      App._render();
      const q = App.render; let full = 0; App.render = () => { full++; };
      App._onResizeSettled(); const sameDay = full;
      App._renderDay = addDays(todayKey(), -1); App._onResizeSettled(); const nextDay = full;
      App.render = q; App._render();
      return { sameDay, nextDay };
    });
    ok('resize: the charts-only path falls back to a full render when the day changed since the last render', day.sameDay === 0 && day.nextDay === 1, JSON.stringify(day));

    // ---- 4. ColorMap: overflow models no longer rewrite localStorage on every render ----
    const cm = await page.evaluate(() => {
      Store.sources = {}; ColorMap.maps = { platform: {}, model: {} }; LS.del('colormap');
      const t = todayKey(), rows = [];
      for (let m = 0; m < 20; m++) for (let i = 0; i <= m; i++) rows.push({ d: addDays(t, -i), platform: 'Anthropic API', model: 'model-' + String(m).padStart(2, '0'), in: 1000 * (m + 1), cw: 0, cr: 0, out: 0, msgs: 1 });
      Store.setSource('csv', rows, {});
      App.filters.group = 'model'; App.filters.range = '30'; App._render();
      const map = ColorMap.maps.model, vals = Object.values(map);
      const first = { keys: Object.keys(map).length, real: new Set(vals.filter(v => v >= 0)).size, over: vals.filter(v => v === -1).length, stored: JSON.stringify(LS.get('colormap').model) === JSON.stringify(map) };
      const legend = () => [...document.querySelectorAll('#daily-legend .item')].map(i => i.textContent + '=' + (i.querySelector('.sw, .swatch, span') || {}).style?.background).join('|');
      const lg1 = legend();
      const real = Storage.prototype.setItem; let writes = 0;
      Storage.prototype.setItem = function (k, v) { if (k === 'aiusage:colormap') writes++; return real.call(this, k, v); };
      App._render(); App._render();
      const noOp = writes; const lg2 = legend();
      // the top model leaves: the best-ranked overflowed one gets a real slot, written once
      const top = Object.keys(map).sort().pop();   // model-19 has the most rows → ranked first
      Store.setSource('csv', rows.filter(r => r.model !== top), {}); writes = 0; App._render();
      const promoted = Object.keys(ColorMap.maps.model).filter(k => ColorMap.maps.model[k] >= 0).length;
      const changeWrites = writes;
      Storage.prototype.setItem = real;
      App.filters.group = 'platform'; Store.sources = {}; App._render();
      return { first, noOp, sameLegend: lg1 === lg2, promoted, changeWrites, gone: !(top in ColorMap.maps.model) };
    });
    ok('colormap: 20 models → 12 real slots + 8 overflow, persisted; re-rendering writes aiusage:colormap 0 times (was 4 per overflow model per render) with the same legend',
      cm.first.keys === 20 && cm.first.real === 12 && cm.first.over === 8 && cm.first.stored && cm.noOp === 0 && cm.sameLegend, JSON.stringify(cm));
    ok('colormap: a real change still runs the release pass and persists — a departed model frees its slot for an overflowed one (12 real slots again)',
      cm.gone && cm.promoted === 12 && cm.changeWrites >= 1, JSON.stringify(cm));
  } finally {
    await page.close();
  }
}
