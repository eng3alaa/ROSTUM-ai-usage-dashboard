import puppeteer from 'puppeteer-core';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const DASH = path.join(ROOT, 'AI Usage Dashboard.html');
export const OUT = path.join(import.meta.dirname, '..', 'fixtures', 'out');
// Keep August/September log fixtures inside 90 days, outside the default 30-day view.
export const FIXTURE_CLOCK_AT = '2026-10-20T12:00:00Z';

export function findBrowser() {
  const cands = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    (process.env.LOCALAPPDATA || '') + '/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  throw new Error('No Chrome/Edge found - set CHROME_PATH');
}

export async function launch() {
  return puppeteer.launch({ executablePath: findBrowser(), headless: true });
}

/** Start each document at clockAt; elapsed time and native timers keep running. */
export async function installClock(page, clockAt) {
  await page.evaluateOnNewDocument((iso) => {
    const RealDate = Date;
    const offset = new RealDate(iso).getTime() - RealDate.now();
    class ShimDate extends RealDate {
      constructor(...args) { if (args.length === 0) super(RealDate.now() + offset); else super(...args); }
      static now() { return RealDate.now() + offset; }
    }
    ShimDate.parse = RealDate.parse; ShimDate.UTC = RealDate.UTC;
    window.Date = ShimDate;
  }, clockAt);
}

/** Open the dashboard in a fresh page. opts: {tz, seedData, clockAt} */
export async function openDashboard(browser, opts = {}) {
  const page = await browser.newPage();
  if (opts.tz) await page.emulateTimezone(opts.tz);
  if (opts.clockAt) await installClock(page, opts.clockAt);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  const url = pathToFileURL(DASH).href;
  // Prepare storage before the first boot (one load): clear aiusage: keys, or write the seed over whatever is stored.
  // Registered after installClock so the clock shim still runs first; removed after the load so a check's own reloads keep storage.
  let init = null;
  if (opts.seedData || !opts.keepStorage) {
    init = await page.evaluateOnNewDocument((data) => {
      if (window !== window.top) return;
      if (data == null) { for (const k of Object.keys(localStorage)) if (k.startsWith('aiusage:')) localStorage.removeItem(k); }
      else localStorage.setItem('aiusage:data', JSON.stringify(data));
    }, opts.seedData || null);
  }
  await page.goto(url, { waitUntil: 'load' });
  if (init) await page.removeScriptToEvaluateOnNewDocument(init.identifier);
  return { page, errors };
}

export function readFixture(name) {
  return fs.readFileSync(path.join(OUT, name), 'utf8');
}
