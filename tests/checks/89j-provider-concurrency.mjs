// Plan 11 perf - provider fetchers overlap independent request chains (bounded, order-preserving merge); no browser, no network.
// Runs alone too:  node tests/tools/provider-concurrency.test.mjs
import { run as runProviderConcurrencyTest } from '../tools/provider-concurrency.test.mjs';

export async function run({ ok }) {
  const r = await runProviderConcurrencyTest();
  for (const x of r.results) ok(x.name, x.pass, x.detail);
}
