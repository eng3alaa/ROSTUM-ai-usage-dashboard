// parseCSV - output parity with the original char-by-char parser, the worker contract, and the two performance properties
// (cells are appended as slices, not one character at a time; a stored cell never keeps the whole CSV text alive).
// No browser, network or dependencies. Relayed by checks/89j-parse-csv.mjs; alone: node tests/tools/parse-csv.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

// Reference oracle: a frozen copy of parseCSV as it was before the slice rewrite. Do not "fix" it; it defines the expected output.
function oracleCSV(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some(c => c !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some(c => c !== '')) rows.push(row);
  return rows;
}

function loadParseCSV() {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'js', '19-parse-csv.js'), 'utf8');
  const m = /^function parseCSV\(text\) \{[\s\S]*?^\}/m.exec(src);
  if (!m) throw new Error('parseCSV not found in src/js/19-parse-csv.js');
  const ctx = vm.createContext({});
  vm.runInContext(m[0] + '\nthis.parseCSV = parseCSV;', ctx);
  return { fn: ctx.parseCSV, source: m[0] };
}

const HAND = [
  ['LF', 'a,b\n1,2\n'], ['CRLF', 'a,b\r\n1,2\r\n'], ['lone CR', 'a,b\r1,2\r3,4'], ['mixed line ends', 'a\r\nb\nc\rd\n\re'],
  ['quoted LF / CRLF / comma', 'h1,h2\n"x\ny","p,q"\n"r\r\ns",t\n'],
  ['doubled quotes inside, at start and end', '"a""b","""lead","trail""","""""",""\n'],
  ['quote mid-cell', 'a"b"c,d\n'], ['text after closing quote', '"a"b,"c"  d\n'],
  ['unterminated quote to EOF', 'a,"bc\nde,f\r\ng'], ['unterminated after doubled quote', 'x,"ab""'],
  ['no trailing newline', 'a,b\n1,2'], ['blank and all-empty rows dropped', 'a,b\n\n,,,\n\r\n1,2\n,\n'],
  ['leading BOM', '﻿date,model\n2026-01-01,m\n'], ['non-ASCII and surrogate pairs', 'نص,日本\n"😀,x","a😀b"\n'],
  ['empty string', ''], ['single cell', 'x'], ['only newline', '\n'], ['only quotes', '""'], ['trailing comma', 'a,b,\n1,2,\n'],
  ['long cells (13+ chars)', 'model-name-claude-opus-4-1,"quoted model name with, comma",2026-10-07T10:00:00Z\n'],
];

function lcg(seed) { let s = seed >>> 0; return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296; }
const TOKENS = ['a', 'b', '"', '""', ',', '\n', '\r', '\r\n', ' ', '', 'é', '0123456789abcdef'];

/** A string-like object that counts per-index reads and slice() calls: the original parser reads text[i] for every character;
 *  the slice version must read no single characters by index and take about one slice per cell run. */
function countingText(s) {
  const counts = { indexReads: 0, slices: 0 };
  const base = { length: s.length, charCodeAt: (i) => s.charCodeAt(i), indexOf: (a, b) => s.indexOf(a, b),
    slice: (a, b) => { counts.slices++; return s.slice(a, b); } };
  const text = new Proxy(base, { get(t, k) { if (typeof k === 'string' && /^\d+$/.test(k)) { counts.indexReads++; return s[k]; } return t[k]; } });
  return { text, counts };
}

const RETAIN_CHILD = `
const parseCSV = new Function(process.argv[1] + '; return parseCSV')();
const heap = () => { globalThis.gc(); globalThis.gc(); return process.memoryUsage().heapUsed; };
const before = heap();
let text = 'Date,Model,Tokens\\n' + Array.from({ length: 200000 }, (_, i) => '2026-10-' + String(1 + i % 28).padStart(2, '0') + ',"model-' + (i % 5) + '-claude-sonnet-x-2026",' + i).join('\\n');
const textBytes = text.length;
let rows = parseCSV(text);
const kept = new Set(); for (const r of rows.slice(1)) kept.add(r[1]);
const keep = [...kept];
text = null; rows = null;
const retained = heap() - before;
process.stdout.write(JSON.stringify({ textBytes, kept: keep.length, retained }));
`;

export async function run() {
  const results = [];
  const check = (name, pass, detail = '') => results.push({ name, pass: !!pass, detail: String(detail) });
  const { fn: parseCSV, source } = loadParseCSV();

  const handFails = [];
  for (const [name, txt] of HAND) {
    const got = JSON.stringify(parseCSV(txt)); if (got !== JSON.stringify(oracleCSV(txt))) handFails.push(name + ': ' + got);   // JSON, not deepStrictEqual: vm-realm arrays have another prototype
  }
  check('parseCSV: ' + HAND.length + ' hand cases equal the original char-by-char parser (CRLF, lone CR, quoted newlines, doubled quotes, unterminated quote, empty rows, BOM, non-ASCII)',
    handFails.length === 0, handFails.join(' | '));

  const rnd = lcg(0x5eed1234);
  let fuzzFail = null;
  for (let k = 0; k < 50000 && !fuzzFail; k++) {
    let s = '';
    const len = Math.floor(rnd() * 24);
    for (let t = 0; t < len; t++) s += TOKENS[Math.floor(rnd() * TOKENS.length)];
    const a = JSON.stringify(parseCSV(s)), b = JSON.stringify(oracleCSV(s));
    if (a !== b) fuzzFail = JSON.stringify(s) + ' -> ' + a + ' expected ' + b;
  }
  check('parseCSV: 50,000-case seeded fuzz equals the original parser', !fuzzFail, fuzzFail || '');

  let workerOk = false, workerDetail = '';
  try {
    const rebuilt = new Function(source + '; return parseCSV')();
    const sample = HAND.map(h => h[1]).join('\n');
    workerOk = JSON.stringify(rebuilt(sample)) === JSON.stringify(oracleCSV(sample));
  } catch (e) { workerDetail = String(e && e.message || e); }
  check('parseCSV is self-contained: rebuilt from its own source with no outer scope (as parseInWorker does) it runs and gives the same output', workerOk, workerDetail);

  const big = 'Date,Model,Prompt\r\n' + Array.from({ length: 300 }, (_, i) => '2026-10-07,"claude-model-' + i + '","say ""hi"", then\nmore text here",' + i).join('\r\n');
  const { text, counts } = countingText(big);
  const viaProxy = parseCSV(text);
  const cells = viaProxy.reduce((a, r) => a + r.length, 0);
  check('parseCSV appends runs, not characters: 0 per-index character reads and at most 3 slices per cell on a ' + big.length + '-char CSV',
    counts.indexReads === 0 && counts.slices <= 3 * cells && JSON.stringify(viaProxy) === JSON.stringify(oracleCSV(big)),
    JSON.stringify({ ...counts, cells, chars: big.length }));

  const child = spawnSync(process.execPath, ['--expose-gc', '-e', RETAIN_CHILD, source], { encoding: 'utf8', timeout: 60000 });
  let ret = null;
  try { ret = JSON.parse(child.stdout); } catch { /* reported below */ }
  check('parseCSV: keeping 5 long model cells from a ~10 MB CSV retains under 10% of the text after the text and rows are dropped (no sliced cell pins the file)',
    ret && ret.kept === 5 && ret.retained < ret.textBytes * 0.1, ret ? JSON.stringify(ret) : (child.stderr || child.error || 'no output'));

  return { pass: results.every(r => r.pass), detail: JSON.stringify({ hand: HAND.length, fuzz: 50000 }), results };
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const r = await run();
  console.log(r.detail);
  for (const x of r.results) console.log((x.pass ? 'PASS' : 'FAIL') + '  ' + x.name + (x.pass ? '' : '  - ' + x.detail));
  console.log('\n' + r.results.filter(x => x.pass).length + '/' + r.results.length + ' checks passed');
  process.exitCode = r.pass ? 0 : 1;
}
