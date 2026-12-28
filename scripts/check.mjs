#!/usr/bin/env node
/**
 * Rize interactive-health checker.
 *
 * Opens every page in manifest.json in a real headless browser and decides
 * whether a student would see a working page. Writes results.json.
 *
 * Exit code 1 if anything is FAIL, 0 otherwise (WARNs never fail the run --
 * a check that cries wolf gets ignored, and then it is worth nothing).
 *
 *   node scripts/check.mjs [--manifest manifest.json] [--out results.json]
 *                          [--concurrency 6] [--only <substring>] [--no-links]
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// axe-core, the same scanner and rule set as the 2026-11-19 spring accessibility scan, so the
// weekly numbers line up with Laura's sheet. Rize is obligated to WCAG 2.1 AA; the 2.2 AA rules
// are included because the Workbench builds to 2.2.
const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? dflt : process.argv[i + 1];
};
const flag = (name) => process.argv.includes(`--${name}`);

const MANIFEST = arg('manifest', 'manifest.json');
const OUT = arg('out', 'results.json');
const CONCURRENCY = Number(arg('concurrency', 6));
const ONLY = arg('only', null);
const CHECK_LINKS = !flag('no-links');
const PAGE_TIMEOUT = 35_000;

// Hosts whose failure is never the course's problem. Analytics and font CDNs
// degrade invisibly; a blocked tracker is not a broken page.
const IGNORE_HOSTS = [
  'googletagmanager.com', 'google-analytics.com', 'analytics.google.com',
  'doubleclick.net', 'clarity.ms',
];
// Link targets that legitimately refuse robots. A 403 from these is not rot.
const LINK_UNVERIFIABLE = [
  'linkedin.com', 'x.com', 'twitter.com', 'facebook.com', 'instagram.com',
  'reddit.com', 'bloomberg.com', 'wsj.com', 'ft.com', 'nytimes.com',
];
// The browser asks every site for /favicon.ico on its own; a missing icon is not the page's problem.
const ignored = (url) => IGNORE_HOSTS.some((h) => url.includes(h)) || /\/favicon\.ico(\?|$)/.test(url);

/** A CDN URL pinned to a floating major tag ("mathjax@3") will change under us. */
function unpinnedCdn(url) {
  if (!/cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|unpkg\.com/.test(url)) return false;
  if (/@latest|@\d+\/|@\d+$/.test(url)) return true;      // @3/ or @latest
  return !/@\d+\.\d+/.test(url);                           // no minor version at all
}

async function checkPage(browser, entry) {
  const result = {
    id: entry.id, url: entry.url, courses: entry.courses || [],
    title: entry.title || entry.id,
    status: 'OK', fails: [], warns: [], selfCheck: null, links: [],
    checkedAt: new Date().toISOString(),
  };
  const ctx = await browser.newContext({ ignoreHTTPSErrors: false });
  const page = await ctx.newPage();

  const subresourceProblems = [];
  const consoleErrors = [];
  const pageErrors = [];

  page.on('requestfailed', (req) => {
    const u = req.url();
    if (ignored(u) || u === entry.url) return;
    subresourceProblems.push({ url: u, type: req.resourceType(), why: req.failure()?.errorText || 'request failed' });
  });
  const loaded = new Set(); // URLs that answered fine at least once
  page.on('response', (res) => {
    const u = res.url();
    if (res.status() < 400) loaded.add(u);
    if (ignored(u) || u === entry.url || res.status() < 400) return;
    subresourceProblems.push({ url: u, type: res.request().resourceType(), why: `HTTP ${res.status()}` });
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !ignored(msg.location()?.url || '')) consoleErrors.push(msg.text().slice(0, 300));
  });
  page.on('pageerror', (err) => pageErrors.push(String(err).slice(0, 300)));

  try {
    const resp = await page.goto(entry.url, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT });
    const httpStatus = resp ? resp.status() : 0;
    result.httpStatus = httpStatus;
    if (!resp || httpStatus >= 400) {
      result.fails.push(`Page did not load (HTTP ${httpStatus || 'no response'}).`);
      result.status = 'FAIL';
      await ctx.close();
      return result;
    }
    // Let libraries typeset / widgets mount. networkidle is flaky on pages with
    // polling, so cap it and move on rather than failing a healthy page.
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(600);

    // The page's own <title> reads far better on the status board than a URL slug.
    result.title = (await page.title().catch(() => '')).trim() || entry.id;

    // --- 1. Did anything actually render? -------------------------------
    const visibleText = await page.evaluate(() => (document.body?.innerText || '').trim().length);
    result.visibleText = visibleText;
    const floor = entry.expect?.minVisibleText ?? 300;
    // A short page is only a failure if nothing else shows it mounted: a video page
    // (a playable <video>) or a page whose own self-check passes has rendered.
    let thin = visibleText < floor
      ? `Page rendered only ${visibleText} characters of visible text (expected at least ${floor}). Usually means the page loaded but its content never mounted.`
      : null;
    if (thin) {
      const playable = await page.evaluate(async () => {
        const vids = [...document.querySelectorAll('video')];
        const ready = (v) => v.readyState >= 1 && v.duration > 0;
        for (const v of vids) {
          if (ready(v)) return true;
          v.preload = 'metadata';
          v.load();
          await new Promise((r) => { v.addEventListener('loadedmetadata', r, { once: true }); setTimeout(r, 5000); });
          if (ready(v)) return true;
        }
        return false;
      }).catch(() => false);
      if (playable) thin = null;
    }

    // --- 2. Required elements -------------------------------------------
    for (const sel of entry.expect?.selectors || []) {
      const n = await page.locator(sel).count();
      if (n === 0) result.fails.push(`Expected element "${sel}" is not on the page.`);
    }

    // --- 3. The page's own self-check ------------------------------------
    const sc = await page.evaluate(async () => {
      if (typeof window.__selfCheck !== 'function') return null;
      try { return await window.__selfCheck(); }
      catch (e) { return { ok: false, checks: [{ name: '__selfCheck threw', ok: false, detail: String(e) }] }; }
    }).catch((e) => ({ ok: false, checks: [{ name: '__selfCheck unreachable', ok: false, detail: String(e) }] }));
    result.selfCheck = sc;
    if (sc && sc.ok === false) {
      for (const c of (sc.checks || []).filter((c) => !c.ok)) {
        result.fails.push(`Self-check "${c.name}" failed${c.detail ? `: ${c.detail}` : ''}.`);
      }
      if (!(sc.checks || []).some((c) => !c.ok)) result.fails.push('Self-check reported failure.');
    }
    if (thin && sc && sc.ok === true) {
      result.warns.push(`Page rendered only ${visibleText} characters of visible text (floor ${floor}), but its own self-check passed.`);
      thin = null;
    }
    // A game or step-by-step page can open on a start screen with little text. If it
    // shows at least two working controls (buttons, tabs, inputs) and threw no
    // JavaScript error, it mounted: warn so the board still shows it, but do not
    // fail the run. A page that crashed on load still fails below in section 4.
    if (thin && !pageErrors.length) {
      const controls = await page.evaluate(() =>
        [...document.querySelectorAll('button, [role="button"], [role="tab"], input, select, textarea')]
          .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !e.disabled; })
          .length).catch(() => 0);
      // A canvas game draws its own text and buttons: count a large canvas with a
      // painted (not single-colour) picture as mounted too.
      const painted = await page.evaluate(() => [...document.querySelectorAll('canvas')].some((c) => {
        const r = c.getBoundingClientRect();
        if (r.width * r.height < 0.2 * innerWidth * innerHeight) return false;
        const off = document.createElement('canvas'); off.width = 64; off.height = 36;
        const g = off.getContext('2d'); g.drawImage(c, 0, 0, 64, 36);
        const d = g.getImageData(0, 0, 64, 36).data; const seen = new Set();
        for (let i = 0; i < d.length; i += 4) seen.add(`${d[i] >> 4},${d[i + 1] >> 4},${d[i + 2] >> 4}`);
        return seen.size >= 8;
      })).catch(() => false);
      if (painted) {
        result.warns.push(`Page has no text outside its canvas (${visibleText} characters), but the canvas is painted and no error was thrown, so it mounted.`);
        thin = null;
      } else if (controls >= 2) {
        result.warns.push(`Page rendered only ${visibleText} characters of visible text (floor ${floor}), but it shows ${controls} controls and threw no error, so it mounted (likely a start screen).`);
        thin = null;
      }
    }
    if (thin) result.fails.push(thin);
    if (sc === null && entry.expect?.selfCheck === true) {
      result.fails.push('Page is declared as self-checking but exposes no window.__selfCheck().');
    }

    // --- 4. Script and stylesheet failures --------------------------------
    for (const p of subresourceProblems) {
      // Chrome aborts a video's first request when it switches to range requests;
      // that abort is normal when the same file then loaded.
      if (p.why === 'net::ERR_ABORTED' && loaded.has(p.url)) continue;
      const msg = `${p.type} failed to load (${p.why}): ${p.url}`;
      if (p.type === 'script' || p.type === 'stylesheet') result.fails.push(msg);
      else result.warns.push(msg);
    }
    if (pageErrors.length) result.fails.push(`JavaScript error on load: ${pageErrors[0]}`);
    for (const c of consoleErrors.slice(0, 3)) result.warns.push(`Console error: ${c}`);

    // --- 5. Rot risk: floating CDN versions --------------------------------
    const srcs = await page.evaluate(() =>
      [...document.querySelectorAll('script[src],link[href]')].map((e) => e.src || e.href));
    for (const s of srcs.filter(unpinnedCdn)) {
      result.warns.push(`Depends on an unpinned CDN version, which can change without notice: ${s}`);
    }

    // --- 6. Outbound links -------------------------------------------------
    if (CHECK_LINKS) {
      const origin = new URL(entry.url).origin;
      result.links = await page.evaluate((o) =>
        [...new Set([...document.querySelectorAll('a[href^="http"]')]
          .map((a) => a.href).filter((h) => !h.startsWith(o)))], origin);
    }

    // --- 7. Accessibility (WCAG 2.1 AA, axe-core) --------------------------
    // Scanned in light and dark, since our pages follow the student's system theme.
    // Reported on its own line, never as Broken: a page can work and still fail a student
    // who uses a screen reader, and the two need different people to fix them.
    result.a11y = await scanA11y(page);
  } catch (e) {
    result.fails.push(`Check could not complete: ${String(e).slice(0, 300)}`);
  } finally {
    await ctx.close().catch(() => {});
  }

  result.status = result.fails.length ? 'FAIL' : result.warns.length ? 'WARN' : 'OK';
  return result;
}

async function scanA11y(page) {
  try {
    await page.addScriptTag({ content: AXE });
    // The self-check can leave the page scrolled; a sticky header then sits over whatever is
    // under it and axe reports that element as too small to tap. Scan from the top, as a
    // student first sees it.
    await page.evaluate(() => window.scrollTo(0, 0));
    const byRule = new Map();
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      const vs = await page.evaluate(async (tags) => {
        const r = await window.axe.run(document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations'] });
        return r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length }));
      }, AXE_TAGS);
      for (const v of vs) {
        const prev = byRule.get(v.id);
        if (prev) { prev.nodes = Math.max(prev.nodes, v.nodes); prev.themes.push(scheme); }
        else byRule.set(v.id, { ...v, themes: [scheme] });
      }
    }
    const violations = [...byRule.values()];
    const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    return { serious: serious.length, other: violations.length - serious.length, violations };
  } catch (e) {
    return { error: String(e).slice(0, 200) };
  }
}

/** HEAD, falling back to GET. Distinguishes dead from merely bot-hostile. */
async function checkLink(url) {
  const unverifiable = LINK_UNVERIFIABLE.some((h) => url.includes(h));
  for (const method of ['HEAD', 'GET']) {
    try {
      const r = await fetch(url, {
        method, redirect: 'follow', signal: AbortSignal.timeout(15_000),
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; rize-interactive-health/1.0)' },
      });
      if (r.ok) return { url, ok: true, status: r.status };
      if ([403, 405, 429, 503].includes(r.status)) {
        if (method === 'GET') return { url, ok: true, status: r.status, note: 'refused automated check' };
        continue;
      }
      return { url, ok: false, status: r.status };
    } catch (e) {
      if (method === 'GET') return unverifiable
        ? { url, ok: true, note: 'refused automated check' }
        : { url, ok: false, status: 0, note: String(e).slice(0, 120) };
    }
  }
  return { url, ok: true, note: 'unverified' };
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
let pages = manifest.pages;
if (ONLY) pages = pages.filter((p) => p.id.includes(ONLY) || p.url.includes(ONLY));
console.log(`Checking ${pages.length} page(s) with concurrency ${CONCURRENCY}...`);

// Prefer Google Chrome: Playwright's bundled Chromium cannot play H.264/AAC video
// (no proprietary codecs), so every .mp4 on our pages would fail to load in it.
// GitHub's ubuntu runners ship Chrome; fall back to the bundled build if missing.
async function launch() {
  try {
    // The runner has no GPU, and Chrome no longer falls back to software WebGL by itself, so 3D pages
    // that work for students failed here with "Error creating WebGL context" (2026-12-28).
    return await chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-swiftshader'] });
  } catch (e) {
    console.warn('Google Chrome unavailable, using bundled Chromium (H.264 video will not play).');
    return await chromium.launch();
  }
}

const browser = await launch();
const results = await pool(pages, CONCURRENCY, async (p) => {
  const r = await checkPage(browser, p);
  console.log(`  ${r.status.padEnd(4)} ${r.id}`);
  return r;
});
// A check that never got an answer (timeout, connection reset) is usually the
// host throttling parallel loads, not a broken page: Netlify did this to a third
// of its pages at concurrency 6 (2026-11-18). Retry those once, one at a time.
const unanswered = (r) => r.status === 'FAIL' && r.fails.some((f) => f.startsWith('Check could not complete'));
for (let i = 0; i < results.length; i++) {
  if (!unanswered(results[i])) continue;
  const page = pages.find((p) => p.url === results[i].url);
  results[i] = await checkPage(browser, page);
  console.log(`  ${results[i].status.padEnd(4)} ${results[i].id} (retried one at a time)`);
}
await browser.close();

// Outbound links are checked once globally, not per page, so a shared
// reference is not hammered or reported ten times.
let linkReport = [];
if (CHECK_LINKS) {
  const all = [...new Set(results.flatMap((r) => r.links))];
  console.log(`Checking ${all.length} distinct outbound link(s)...`);
  linkReport = (await pool(all, 8, checkLink)).filter((l) => !l.ok);
  const dead = new Map(linkReport.map((l) => [l.url, l]));
  for (const r of results) {
    for (const u of r.links) {
      if (dead.has(u)) {
        r.warns.push(`Outbound link is dead (HTTP ${dead.get(u).status}): ${u}`);
        if (r.status === 'OK') r.status = 'WARN';
      }
    }
  }
}

const summary = {
  generated: new Date().toISOString(),
  total: results.length,
  fail: results.filter((r) => r.status === 'FAIL').length,
  warn: results.filter((r) => r.status === 'WARN').length,
  ok: results.filter((r) => r.status === 'OK').length,
  deadLinks: linkReport.length,
  a11ySerious: results.filter((r) => r.a11y?.serious > 0).length,
  a11yUnscanned: results.filter((r) => !r.a11y || r.a11y.error).length,
};
writeFileSync(OUT, JSON.stringify({ summary, results }, null, 2));
console.log(`\n${summary.ok} OK  ${summary.warn} WARN  ${summary.fail} FAIL  (${summary.deadLinks} dead outbound links)`);
console.log(`Accessibility: ${summary.a11ySerious} page(s) with serious problems, ${summary.a11yUnscanned} not scanned`);
process.exit(summary.fail > 0 ? 1 : 0);
