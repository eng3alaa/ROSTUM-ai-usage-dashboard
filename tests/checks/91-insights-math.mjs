import { openDashboard } from '../lib/harness.mjs';

export async function run({ browser, ok }) {
  const { page } = await openDashboard(browser, { tz: 'Asia/Riyadh', clockAt: '2026-08-16T09:00:00Z' });  // local Aug 16, 12:00
  try {
    const r = await page.evaluate(() => {
      const mk = (d, cost, tok = 100, msgs = 1, model = 'claude-sonnet-5', platform = 'Anthropic API', extra = {}) =>
        ({ d, platform, model, in: tok, cw: 0, cr: 0, out: 0, msgs, _cost: cost, ...extra });
      // Insights functions take rows + a costOf(row) fn so tests control cost exactly.
      const costOf = (r) => r._cost;
      // Aug 1..15 at $2/day (MTD = 30 over 15 days), today Aug 16 partial $1
      const rows = [];
      for (let i = 1; i <= 15; i++) rows.push(mk('2026-08-' + String(i).padStart(2, '0'), 2));
      rows.push(mk('2026-08-16', 1));
      const proj = Insights.projection(rows, costOf, '2026-08-16');
      // last 7 FULL days = Aug 9..15 = $2/day → remaining days after today: 31-16 = 15 → 31 + 15*2 = 61
      const wow = Insights.weekOverWeek(rows, costOf, '2026-08-16');   // ISO week Aug 10-16 (incl. today's $1) vs Aug 3-9
      const movers = Insights.topMovers([
        { project: 'A', cost: 10 }, { project: 'B', cost: 1 }, { project: 'C', cost: 5 },
      ], [
        { project: 'A', cost: 4 }, { project: 'B', cost: 3 }, { project: 'D', cost: 2 },
      ], 3);
      const eff = Insights.efficiency([
        ...Array.from({ length: 25 }, () => mk('2026-08-10', 0.5, 200, 1, 'm-many')),
        mk('2026-08-10', 9, 5000, 1, 'm-few'),
      ], costOf, 20);
      const cache = Insights.cacheSavings([
        { model: 'claude-sonnet-5', cr: 1_000_000, in: 0, cw: 0, out: 0 },   // sonnet-5: in $2/M, cr $0.2/M → saved 1.8
      ]);
      const hours = Insights.busiestHours([
        { hour: 9, msgs: 3 }, { hour: 9, msgs: 2 }, { hour: 21, msgs: 1 }, { msgs: 5 },  // last one lacks hour → ignored
      ]);
      return { proj, wow, movers, eff, cache, hours };
    });
    ok('insights: month-end projection = MTD + avg(last 7 full days) × remaining days',
      Math.abs(r.proj.mtd - 31) < 1e-9 && Math.abs(r.proj.projected - 61) < 1e-9 && r.proj.daysLeft === 15, JSON.stringify(r.proj));
    ok('insights: week-over-week compares ISO weeks (this 13 incl. partial today vs last 14 → -7%)',
      Math.abs(r.wow.thisWeek - 13) < 1e-9 && Math.abs(r.wow.lastWeek - 14) < 1e-9 && r.wow.pct === -7 && r.wow.thisStart === '2026-08-10', JSON.stringify(r.wow));
    ok('insights: top movers sorted by absolute change; ties resolve deterministically',
      r.movers.length === 3 && r.movers[0].project === 'A' && r.movers[0].delta === 6 && r.movers[1].project === 'C' && r.movers[1].delta === 5 &&
      Math.abs(r.movers[2].delta) === 2, JSON.stringify(r.movers));
    ok('insights: efficiency filters models under the message floor',
      r.eff.length === 1 && r.eff[0].model === 'm-many' && Math.abs(r.eff[0].costPerMsg - 0.5) < 1e-9 && r.eff[0].tokPerMsg === 200,
      JSON.stringify(r.eff));
    ok('insights: cache savings = cache-read tokens × (input price − cache-read price)',
      Math.abs(r.cache.saved - 1.8) < 1e-9 && r.cache.tokens === 1_000_000, JSON.stringify(r.cache));
    ok('insights: busiest hours histogram ignores rows without hour',
      r.hours.bins.length === 24 && r.hours.bins[9] === 5 && r.hours.bins[21] === 1 && r.hours.total === 6 && r.hours.peak === 9,
      JSON.stringify(r.hours));

    const r2 = await page.evaluate(() => {
      const mk = (d, cost) => ({ d, platform: 'Anthropic API', model: 'claude-sonnet-5', in: 0, cw: 0, cr: 0, out: 0, msgs: 1, _cost: cost });
      const costOf = (r) => r._cost;
      // $2/day Aug 25-31, $5/day Sep 1-2; today Sep 3 → avgDaily must use the last 7 FULL days across the month boundary.
      const rows = [];
      for (let i = 25; i <= 31; i++) rows.push(mk('2026-08-' + String(i).padStart(2, '0'), 2));
      rows.push(mk('2026-09-01', 5));
      rows.push(mk('2026-09-02', 5));
      const proj = Insights.projection(rows, costOf, '2026-09-03');
      return { proj };
    });
    const expAvg = 20 / 7, expProjected = 10 + expAvg * 27;
    ok('insights: projection pace spans month boundary',
      Math.abs(r2.proj.mtd - 10) < 1e-9 && Math.abs(r2.proj.avgDaily - expAvg) < 1e-9 && Math.abs(r2.proj.projected - expProjected) < 1e-9 && r2.proj.daysLeft === 27,
      JSON.stringify(r2.proj));

    // I1: WoW must compare week-to-date against the SAME elapsed days last week, not a
    // partial "this week" vs a FULL "last week". Monday (today = start of ISO week, dow=0):
    // this week-to-date = today alone ($2); last week's "same days" = last Monday alone ($2).
    // Pre-fix, thisEnd was thisStart+6 and lastEnd was thisStart-1, so lastWeek pulled in
    // the FULL previous week (7 × $2 = $14) against a 1-day "this week" → a bogus -86%.
    const r3 = await page.evaluate(() => {
      const mk = (d, cost) => ({ d, platform: 'Anthropic API', model: 'claude-sonnet-5', in: 0, cw: 0, cr: 0, out: 0, msgs: 1, _cost: cost });
      const costOf = (r) => r._cost;
      const rows = [];
      for (let i = 3; i <= 17; i++) rows.push(mk('2026-08-' + String(i).padStart(2, '0'), 2));   // flat $2/day, Aug 3-17
      return Insights.weekOverWeek(rows, costOf, '2026-08-17');   // Monday
    });
    ok('insights: WoW is week-to-date vs same days last week',
      r3.thisWeek === 2 && r3.lastWeek === 2 && r3.pct === 0 && r3.daysElapsed === 1, JSON.stringify(r3));

    // perf: projection prices only the rows it reads (this month + the 7 days before today) — never the whole history — and the result
    // is bit-identical (===) to the full-history loop it replaced (inlined here as the reference). Seeded LCG, 400 days around a today
    // whose 7-day window crosses the month boundary; rows on today, today-7, today-8, future days of this month, last month, last year.
    const win = await page.evaluate(() => {
      let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      const today = '2026-09-03', rows = [];
      for (let i = 0; i < 2000; i++) rows.push({ d: addDays(today, Math.floor(rnd() * 400) - 370), _cost: Math.round(rnd() * 1e6) / 997 });
      for (const off of [0, -7, -8, 5, 27, -31, -365]) for (let k = 0; k < 3; k++) rows.push({ d: addDays(today, off), _cost: 0.1 * (k + 1) + off / 7 });
      const ref = (rows, costOf, today) => {   // the pre-perf body, verbatim
        const ym = today.slice(0, 7);
        const y = +today.slice(0, 4), m = +today.slice(5, 7), dd = +today.slice(8, 10);
        const dim = new Date(y, m, 0).getDate();
        let mtd = 0;
        const byDay = new Map();
        for (const r of rows) { const c = costOf(r); byDay.set(r.d, (byDay.get(r.d) || 0) + c); if (r.d.startsWith(ym)) mtd += c; }
        let last7 = 0, n = 0;
        for (let i = 1; i <= 7; i++) { const k = addDays(today, -i); last7 += byDay.get(k) || 0; n++; }
        const avg = n ? last7 / n : 0;
        const daysLeft = dim - dd;
        return { mtd, avgDaily: avg, daysLeft, projected: mtd + avg * daysLeft, dim, dd };
      };
      let calls = 0; const counted = (r) => { calls++; return r._cost; };
      const got = Insights.projection(rows, counted, today), want = ref(rows, (r) => r._cost, today);
      const last7 = new Set(Array.from({ length: 7 }, (_, i) => addDays(today, -(i + 1))));
      const inWindow = rows.filter(r => r.d.startsWith('2026-09') || last7.has(r.d)).length;
      const same = ['mtd', 'avgDaily', 'projected', 'daysLeft', 'dim', 'dd'].every(k => got[k] === want[k]);
      return { same, got, want, calls, inWindow, total: rows.length };
    });
    ok('insights (perf): projection over 2,000 seeded rows is === the full-history reference (mtd, avgDaily, projected, daysLeft) and prices only this month + the last 7 days (costOf calls = in-window rows < all rows)',
      win.same && win.calls === win.inWindow && win.inWindow < win.total && win.inWindow > 0, JSON.stringify(win));
  } finally {
    await page.close();
  }
}
