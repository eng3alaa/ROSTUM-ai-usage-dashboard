// Perf (startup load) - Store.load keeps the same rows and values while validating them in place (no browser, no network).
// Runs alone too:  node tests/tools/store-load.test.mjs
import { run as runStoreLoadTest } from '../tools/store-load.test.mjs';

export async function run({ ok }) {
  const r = await runStoreLoadTest();
  for (const x of r.results) ok(x.name, x.pass, x.detail);
}
