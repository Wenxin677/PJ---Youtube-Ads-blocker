// Real-browser regression harness. YouTube itself is unreachable from CI, so www.youtube.com is
// served from a mock page (test/mock.html) via request interception; the extension under test is
// loaded unpacked into real Chromium and its content script / service worker run for real.
// Usage: node test/run.js [extensionDir] [--perf-only]
const { chromium } = require('playwright');
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

const extDir = path.resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : path.join(__dirname, '..'));
const perfOnly = process.argv.includes('--perf-only');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ytas-'));
for (const [n, t, f] of [['content.webm', 90, 440], ['ad.webm', 20, 880]]) {
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15', '-f', 'lavfi', '-i', `sine=frequency=${f}`,
    '-t', String(t), '-c:v', 'libvpx', '-b:v', '100k', '-c:a', 'libvorbis', path.join(work, n)]);
}
const mock = fs.readFileSync(path.join(__dirname, 'mock.html'), 'utf8');
const results = [];
const check = (name, ok, info = '') => { results.push([name, ok]); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  (' + info + ')' : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch(extraArgs = []) {
  const ctx = await chromium.launchPersistentContext(path.join(work, 'profile' + Math.random()), {
    headless: false,
    args: ['--headless=new', `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, ...extraArgs],
  });
  await ctx.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    if (u.hostname.endsWith('youtube.com')) {
      if (u.pathname.endsWith('.webm')) {
        const buf = fs.readFileSync(path.join(work, path.basename(u.pathname)));
        const m = /bytes=(\d+)-(\d*)/.exec(route.request().headers()['range'] || '');
        if (!m) return route.fulfill({ body: buf, contentType: 'video/webm', headers: { 'accept-ranges': 'bytes' } });
        const s = +m[1], e = m[2] ? +m[2] : buf.length - 1;
        return route.fulfill({ status: 206, body: buf.subarray(s, e + 1), contentType: 'video/webm', headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${s}-${e}/${buf.length}` } });
      }
      return route.fulfill({ body: mock, contentType: 'text/html' });
    }
    if (u.protocol.startsWith('http')) return route.fulfill({ body: '<title>other</title>external page', contentType: 'text/html' });
    return route.continue();
  });
  let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  return { ctx, sw };
}

async function main() {
  // ---------- Functional (autoplay policy relaxed so play() can succeed) ----------
  if (!perfOnly) {
    const { ctx, sw } = await launch(['--autoplay-policy=no-user-gesture-required']);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
    await page.goto('https://www.youtube.com/watch?v=aaa');
    await sleep(1500);

    check('autoplay: paused video starts by itself', await page.evaluate(() => !document.querySelector('video').paused));

    // Strong signal: ad classes
    await page.evaluate(() => window.mock.startAd());
    await sleep(1200);
    let s = await page.evaluate(() => window.mock.state());
    check('ad: muted + fast-forwarded to end', s.muted && s.rate === 16 && s.time >= s.duration - 0.5, JSON.stringify(s));
    await page.evaluate(() => window.mock.endAd());
    await sleep(1500);
    s = await page.evaluate(() => window.mock.state());
    check('ad end: mute/speed restored to user values', !s.muted && s.rate === 1.5, JSON.stringify(s));
    check('ad end: content video plays again', !s.paused);
    await sleep(2500);
    const counter = (await sw.evaluate(() => chrome.storage.local.get('counter'))).counter;
    check('counter incremented once per ad', counter === 1, 'counter=' + counter);

    // Weak signals only (class markers renamed by YouTube)
    await page.evaluate(() => window.mock.startAd({ classes: false }));
    await sleep(1000);
    s = await page.evaluate(() => window.mock.state());
    check('ad: detected from DOM signals when class markers are absent', s.muted && s.rate === 16, JSON.stringify(s));
    await page.evaluate(() => window.mock.endAd({ classes: false }));
    await sleep(1000);

    // False positive guard: single weak signal must not touch the video
    await page.evaluate(() => window.mock.singleWeakSignal());
    await sleep(800);
    s = await page.evaluate(() => window.mock.state());
    check('no false positive: one stray ad element leaves video alone', !s.muted && s.rate === 1.5 && s.time < s.duration - 5, JSON.stringify(s));
    await page.evaluate(() => window.mock.clearWeak());

    // Anti-adblock dialog vs normal dialog
    await page.evaluate(() => window.mock.addDialogs());
    await sleep(700);
    const d = await page.evaluate(() => ({ enf: !!document.querySelector('ytd-enforcement-message-view-model'), share: !!document.querySelector('#share-dialog'), lock: document.body.style.overflow }));
    check('enforcement dialog removed, scroll lock lifted', !d.enf && d.lock !== 'hidden', JSON.stringify(d));
    check('normal Share dialog untouched', d.share);

    // Display ads hidden, normal renderers visible
    check('display ads hidden, real content visible', await page.evaluate(() => window.mock.displayAds()));

    // SPA navigation: new video should autoplay again
    await page.evaluate(() => window.mock.spaNavigate('bbb'));
    await sleep(2000);
    check('SPA navigation: next video auto-plays', await page.evaluate(() => !document.querySelector('video').paused && location.search.includes('bbb')));

    // User pause is respected (no fighting the user)
    await page.evaluate(() => document.querySelector('video').pause());
    await sleep(3500);
    check('user/explicit pause is not overridden', await page.evaluate(() => document.querySelector('video').paused));

    // Non-watch page: no autoplay
    const home = await ctx.newPage();
    await home.goto('https://www.youtube.com/');
    await sleep(1500);
    check('home page: no auto-play attempt', await home.evaluate(() => document.querySelector('video').paused));
    await home.close();

    // autoplay=0 respected
    const ap0 = await ctx.newPage();
    await ap0.goto('https://www.youtube.com/watch?v=ccc&autoplay=0');
    await sleep(1500);
    check('autoplay=0 URL param respected', await ap0.evaluate(() => document.querySelector('video').paused));
    await ap0.close();

    // Toggle off restores
    await sw.evaluate(() => chrome.storage.local.set({ enabled: false }));
    await sleep(500);
    check('disable toggle removes injected style', await page.evaluate(() => !document.getElementById('yt-ad-skipper-style')));
    await sw.evaluate(() => chrome.storage.local.set({ enabled: true }));
    await sleep(500);

    check('no page errors from extension', errors.length === 0, errors.slice(0, 3).join(' | '));

    // ---------- Redirect guard ----------
    const opened = async (fn, wait = 1800) => {
      const before = ctx.pages().length;
      await fn();
      await sleep(wait);
      return ctx.pages().length - before;
    };
    await page.bringToFront();
    await page.evaluate(() => window.mock.startAd());
    await sleep(300);
    let delta = await opened(() => page.evaluate(() => window.open('https://shop.example.com/promo')));
    check('redirect guard: popup opened by page during ad is closed', delta === 0, 'delta=' + delta);
    await page.evaluate(() => window.mock.endAd());
    await sleep(300);
    delta = await opened(() => page.evaluate(() => window.open('https://www.googleadservices.com/pagead/aclk?x=1')));
    check('redirect guard: ad click-through URL closed even after ad ended', delta === 0, 'delta=' + delta);
    await sleep(7000); // let the 6s "ad recently active" window lapse
    delta = await opened(() => page.evaluate(() => window.open('https://news.example.com/article')), 3500);
    check('redirect guard: popup with no ad context is kept', delta === 1, 'delta=' + delta);
    // User-clicked link during an ad
    await ctx.pages().filter((p) => p !== page).forEach((p) => p.close());
    await page.bringToFront();
    await page.evaluate(() => window.mock.startAd());
    await sleep(300);
    delta = await opened(async () => { await page.click('#desc-link'); });
    check('redirect guard: real user link click during an ad is kept', delta === 1, 'delta=' + delta);
    await page.evaluate(() => window.mock.endAd());
    const blocked = (await sw.evaluate(() => chrome.storage.local.get('blockedTabs'))).blockedTabs;
    check('blockedTabs counter == 2', blocked === 2, 'blockedTabs=' + blocked);

    // Diagnostics endpoint
    const diag = await sw.evaluate(async () => { const [t] = await chrome.tabs.query({ url: '*://www.youtube.com/watch*' }); return chrome.tabs.sendMessage(t.id, { type: 'get-diag' }); });
    check('diagnostics endpoint returns log', diag && Array.isArray(diag.log) && diag.log.length > 0, diag && ('entries=' + diag.log.length));
    await ctx.close();
  }

  // ---------- Browser autoplay policy respected (default policy: no gesture => blocked) ----------
  if (!perfOnly) {
    const { ctx } = await launch([]);
    const page = await ctx.newPage();
    await page.goto('https://www.youtube.com/watch?v=aaa');
    await sleep(5000);
    const diag = await page.evaluate(() => new Promise((r) => chrome.runtime ? r(null) : r(null)));
    const info = await ctx.serviceWorkers()[0].evaluate(async () => { const [t] = await chrome.tabs.query({ url: '*://www.youtube.com/watch*' }); return chrome.tabs.sendMessage(t.id, { type: 'get-diag' }); });
    const tries = info.log.filter((l) => l.event === 'autoplay-try').length;
    check('browser policy: attempts capped (<=3), no loop', tries <= 3, 'tries=' + tries);
    await ctx.close();
  }

  // ---------- Performance: mutation churn on the page ----------
  {
    const { ctx } = await launch(['--autoplay-policy=no-user-gesture-required']);
    const page = await ctx.newPage();
    await page.goto('https://www.youtube.com/watch?v=aaa');
    await sleep(1500);
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Performance.enable');
    const m0 = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((x) => [x.name, x.value]));
    await page.evaluate(() => window.mock.churn(8000));
    await sleep(8500);
    const m1 = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((x) => [x.name, x.value]));
    const heap = (await page.evaluate(() => performance.memory && performance.memory.usedJSHeapSize)) || 0;
    const out = { scriptMs: Math.round((m1.ScriptDuration - m0.ScriptDuration) * 1000), taskMs: Math.round((m1.TaskDuration - m0.TaskDuration) * 1000), layouts: m1.LayoutCount - m0.LayoutCount, heapMB: +(heap / 1048576).toFixed(1) };
    console.log('PERF ' + path.basename(extDir) + ' ' + JSON.stringify(out));
    await ctx.close();
  }

  const failed = results.filter((r) => !r[1]);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  fs.rmSync(work, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
