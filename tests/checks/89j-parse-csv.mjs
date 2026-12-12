// parseCSV - parity with the original parser, the worker contract, slice appends and no whole-text retention (no browser).
// Runs alone too:  node tests/tools/parse-csv.test.mjs
import { run as runParseCsvTest } from '../tools/parse-csv.test.mjs';

export async function run({ ok }) {
  const r = await runParseCsvTest();
  for (const x of r.results) ok(x.name, x.pass, x.detail);
}
