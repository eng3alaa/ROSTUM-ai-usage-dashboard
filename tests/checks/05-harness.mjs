import { pathToFileURL } from 'node:url';
import { openDashboard, DASH } from '../lib/harness.mjs';

// openDashboard prepares storage before the page's first boot, so each open is one load, not a load thrown away plus a reload.
// Structural checks only (navigation type, exact storage bytes); none depend on wall time.
const SEED = {
  sources: { anthropic: { rows: [{ d: '2026-08-10', platform: 'Anthropic API', model: 'claude-sonnet-5', in: 10, cw: 0, cr: 0, out: 5, msgs: 1 }], meta: {} } },
  billed: { anthropic: [{ d: '2026-08-10', amount: 3.5 }] },
  projects: [],
};
const navs = page => page.evaluate(() => performance.getEntriesByType('navigation').map(n => n.type));
// The first render runs in the frame after load and may store the colour map, so wait for it: a snapshot taken at load races that write.
const snapshot = page => page.evaluate(async () => {
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const keys = Object.keys(localStorage).filter(k => k.startsWith('aiusage:')).sort();
  // lastSync is stamped with Date.now() at boot; every other byte of the stored data must match.
  const data = localStorage.getItem('aiusage:data');
  return { keys, data: data && data.replace(/"lastSync":\d+/g, '"lastSync":0'), other: localStorage.getItem('other:keep') };
});
const clearAi = () => { for (const k of Object.keys(localStorage)) if (k.startsWith('aiusage:')) localStorage.removeItem(k); };

export async function run({ browser, ok }) {
  const url = pathToFileURL(DASH).href;
  const scratch = await browser.newPage();
  let reference;
  try {
    await scratch.goto(url, { waitUntil: 'load' });
    // Reference: the former two-load seed path (boot, then write the seed, then reload) from the same starting storage.
    await scratch.evaluate(clearAi);
    await scratch.evaluate(() => localStorage.setItem('aiusage:zzSeedKeep', '1'));
    await scratch.reload({ waitUntil: 'load' });
    await scratch.evaluate(data => localStorage.setItem('aiusage:data', JSON.stringify(data)), SEED);
    await scratch.reload({ waitUntil: 'load' });
    reference = await snapshot(scratch);
    // Starting storage for the clear path: one stale aiusage: key and one key the harness must not touch.
    await scratch.evaluate(clearAi);
    await scratch.evaluate(() => { localStorage.setItem('aiusage:zzStale', '1'); localStorage.setItem('other:keep', '1'); });
  } finally { await scratch.close(); }

  const plain = await openDashboard(browser);
  try {
    const nav = await navs(plain.page), s = await snapshot(plain.page);
    ok('harness: openDashboard boots the page once (navigation type navigate, not reload)',
      JSON.stringify(nav) === '["navigate"]', JSON.stringify(nav));
    ok('harness: openDashboard clears stale aiusage: keys before boot and keeps other keys',
      !s.keys.includes('aiusage:zzStale') && s.other === '1' && plain.errors.length === 0, JSON.stringify({ s, errors: plain.errors }));
    await plain.page.evaluate(() => localStorage.setItem('aiusage:zzAfter', '1'));
    await plain.page.reload({ waitUntil: 'load' });
    const again = await snapshot(plain.page), nav2 = await navs(plain.page);
    ok('harness: a reload inside a check keeps storage (the clear runs only on the first load)',
      again.keys.includes('aiusage:zzAfter') && JSON.stringify(nav2) === '["reload"]', JSON.stringify({ keys: again.keys, nav2 }));
    // Starting storage for the seed path, identical to the reference above.
    await plain.page.evaluate(clearAi);
    await plain.page.evaluate(() => localStorage.setItem('aiusage:zzSeedKeep', '1'));
  } finally { await plain.page.close(); }

  const seeded = await openDashboard(browser, { seedData: SEED });
  try {
    const nav = await navs(seeded.page), s = await snapshot(seeded.page);
    ok('harness: openDashboard seedData boots once and stores the same data and keys as the former seed-and-reload path',
      JSON.stringify(nav) === '["navigate"]' && s.data === reference.data && JSON.stringify(s.keys) === JSON.stringify(reference.keys) &&
      s.keys.includes('aiusage:zzSeedKeep') && seeded.errors.length === 0,
      JSON.stringify({ nav, same: s.data === reference.data, keys: s.keys, ref: reference.keys, errors: seeded.errors }));
    await seeded.page.evaluate(() => localStorage.removeItem('aiusage:data'));
    await seeded.page.reload({ waitUntil: 'load' });
    const again = await snapshot(seeded.page);
    ok('harness: a reload inside a seeded check does not write the seed again', again.data !== reference.data, String(again.data));
    await seeded.page.evaluate(() => localStorage.setItem('aiusage:zzKeep', '1'));
  } finally { await seeded.page.close(); }

  const kept = await openDashboard(browser, { keepStorage: true });
  try {
    const nav = await navs(kept.page), s = await snapshot(kept.page);
    ok('harness: openDashboard keepStorage boots once with storage untouched',
      JSON.stringify(nav) === '["navigate"]' && s.keys.includes('aiusage:zzKeep') && s.keys.includes('aiusage:zzSeedKeep'), JSON.stringify({ nav, keys: s.keys }));
    await kept.page.evaluate(clearAi);
    await kept.page.evaluate(() => localStorage.removeItem('other:keep'));
  } finally { await kept.page.close(); }
}
