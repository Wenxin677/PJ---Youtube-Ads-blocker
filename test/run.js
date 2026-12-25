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
      if (u.pathname.startsWith('/youtubei/v1/player')) {
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ videoDetails: { videoId: 'z', lengthSeconds: '90' }, adPlacements: [1], playerAds: [1], adSlots: [1], adBreakHeartbeatParams: 'x', streamingData: { formats: [1] } }) });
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
    const skipMs = await page.evaluate(() => new Promise((res) => {
      const t0 = performance.now();
      window.mock.startAd();
      (function poll() {
        const s = window.mock.state();
        if ((/ad\.webm/.test(s.src) && s.time >= s.duration - 0.5) || performance.now() - t0 > 3000) res(Math.round(performance.now() - t0));
        else setTimeout(poll, 10);
      })();
    }));
    check('ad: instantly skipped (< 700 ms from ad start)', skipMs < 700, 'ms=' + skipMs);
    await sleep(800);
    let s = await page.evaluate(() => window.mock.state());
    check('ad: muted + jumped to end at the user speed', s.muted && s.rate === 1.5 && s.time >= s.duration - 0.5, JSON.stringify(s));
    await page.evaluate(() => window.mock.endAd());
    await sleep(1500);
    s = await page.evaluate(() => window.mock.state());
    check('ad end: mute restored, speed unchanged', !s.muted && s.rate === 1.5, JSON.stringify(s));
    check('ad end: content video plays again', !s.paused);
    await sleep(2500);
    const counter = (await sw.evaluate(() => chrome.storage.local.get('counter'))).counter;
    check('counter incremented once per ad', counter === 1, 'counter=' + counter);

    // Weak signals only (class markers renamed by YouTube)
    await page.evaluate(() => window.mock.startAd({ classes: false }));
    await sleep(1000);
    s = await page.evaluate(() => window.mock.state());
    const weakOk = s.muted && s.rate === 1.5 && s.time >= s.duration - 0.5;
    let weakDiag = '';
    if (!weakOk) weakDiag = JSON.stringify(await sw.evaluate(async () => { const [t] = await chrome.tabs.query({ url: '*://www.youtube.com/watch*' }); return chrome.tabs.sendMessage(t.id, { type: 'get-diag' }); }));
    check('ad: detected from DOM signals when class markers are absent', weakOk, JSON.stringify(s) + weakDiag);
    await page.evaluate(() => window.mock.endAd({ classes: false }));
    await sleep(1000);

    // False positive guard: single weak signal must not touch the video
    await page.evaluate(() => window.mock.singleWeakSignal());
    await sleep(800);
    s = await page.evaluate(() => window.mock.state());
    check('no false positive: one stray ad element leaves video alone', !s.muted && s.rate === 1.5 && s.time < s.duration - 5, JSON.stringify(s));
    await page.evaluate(() => window.mock.clearWeak());

    // Real video must never be seeked: class arrives before the source swaps, then lingers after it.
    const safeContent = (x) => /content\.webm/.test(x.src) && x.time < x.duration - 5;
    await sleep(2500); // let the content play so its length is known
    await page.evaluate(() => window.mock.markAd());
    await sleep(1000);
    s = await page.evaluate(() => window.mock.state());
    check('safety: content not seeked when ad class appears before the source swap', safeContent(s), JSON.stringify(s));
    await page.evaluate(() => window.mock.swapToAd());
    await sleep(900);
    s = await page.evaluate(() => window.mock.state());
    check('ad after early class is still skipped', /ad\.webm/.test(s.src) && s.time >= s.duration - 0.5, JSON.stringify(s));
    await page.evaluate(() => window.mock.nextAd(2));
    await sleep(900);
    s = await page.evaluate(() => window.mock.state());
    check('ad pod: second ad skipped too', /n=2/.test(s.src) && s.time >= s.duration - 0.5, JSON.stringify(s));
    await page.evaluate(() => window.mock.swapToContent());
    await sleep(1200);
    s = await page.evaluate(() => window.mock.state());
    check('safety: content not seeked while ad class lingers after the ad', safeContent(s), JSON.stringify(s));
    await page.evaluate(() => window.mock.endAd());
    await sleep(800);
    check('playbackRate never changed', await page.evaluate(() => window.mock.rates.every((r) => r === 1.5)), JSON.stringify(await page.evaluate(() => window.mock.rates)));

    // Pre-roll with content that never played: its length comes from the player response.
    const pre = await ctx.newPage();
    await pre.goto('https://www.youtube.com/?preroll');
    await sleep(1500);
    await pre.evaluate(() => window.mock.markAd());
    await pre.evaluate(() => { const v = document.querySelector('video'); v.src = location.origin + '/content.webm'; });
    await sleep(1200);
    s = await pre.evaluate(() => window.mock.state());
    check('safety: never-played content of the announced length is not seeked', s.duration > 80 && s.time < 5, JSON.stringify(s));
    await pre.close();
    await page.bringToFront();

    // Ad fields are pruned from player responses; everything else is left alone.
    const pruned = () => page.evaluate(async () => {
      const ad = ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams'];
      const has = (o) => ad.filter((k) => k in o).length;
      const body = () => JSON.stringify({ videoDetails: {}, adPlacements: [1], playerAds: [1], adSlots: [1], adBreakHeartbeatParams: 'x', keep: 1 });
      const viaFetch = await (await fetch('/youtubei/v1/player', { method: 'POST' })).json();
      const viaParse = JSON.parse(body());
      const wrapped = JSON.parse('{"playerResponse":' + body() + '}').playerResponse;
      window.ytInitialPlayerResponse = JSON.parse(body());
      const other = JSON.parse('{"adSlots":[1],"title":"not a player response"}');
      return {
        initial: has(window.ytInitialPlayerResponse), fetch: has(viaFetch), parse: has(viaParse), wrapped: has(wrapped),
        kept: viaParse.keep === 1 && viaFetch.streamingData.formats.length === 1, other: has(other),
      };
    });
    const firstLoad = await ctx.newPage();
    await firstLoad.goto('https://www.youtube.com/?prune');
    const init = await firstLoad.evaluate(() => Object.keys(window.ytInitialPlayerResponse));
    check('prune: initial player response stripped of ad fields only', init.join() === 'playabilityStatus,videoDetails,streamingData', init.join());
    await firstLoad.close();
    await page.bringToFront();
    let pr = await pruned();
    check('prune: fetch / JSON.parse / assignment stripped, other data intact', !pr.initial && !pr.fetch && !pr.parse && !pr.wrapped && pr.kept && pr.other === 1, JSON.stringify(pr));
    await sw.evaluate(() => chrome.storage.local.set({ enabled: false }));
    await sleep(500);
    pr = await pruned();
    check('prune: disabled toggle leaves responses untouched', pr.fetch === 4 && pr.parse === 4 && pr.initial === 4, JSON.stringify(pr));
    await sw.evaluate(() => chrome.storage.local.set({ enabled: true }));
    await sleep(500);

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

  // ---------- Automatic Skip-button engine ----------
  // fastForward=false so the Skip click is the only mechanism that can end the ad.
  // Assertions are page-side (mock click counters / button state / player state) plus the diag endpoint.
  if (!perfOnly) {
    const { ctx, sw } = await launch(['--autoplay-policy=no-user-gesture-required']);
    // Wait for the worker's install-time defaults so they can't overwrite this test's setting.
    await sw.evaluate(async () => { for (let i = 0; i < 50; i++) { const r = await chrome.storage.local.get('fastForward'); if (r.fastForward !== undefined) break; await new Promise((x) => setTimeout(x, 100)); } });
    await sw.evaluate(() => chrome.storage.local.set({ fastForward: false }));
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
    await page.goto('https://www.youtube.com/watch?v=sss');
    await sleep(1500);
    const M = (fn, arg) => page.evaluate(fn, arg);
    const getDiag = () => sw.evaluate(async () => { const [t] = await chrome.tabs.query({ url: '*://www.youtube.com/watch*' }); return chrome.tabs.sendMessage(t.id, { type: 'get-diag' }); });
    const events = (d, name) => d.log.filter((l) => l.event === name).length;
    const ad = (id) => M((i) => ({ clicks: window.mock.clicks[i] || 0, eff: window.mock.effective[i] || 0, lat: window.mock.latency[i], s: window.mock.state() }), id);

    let d = await getDiag();
    check('skip diag: autoSkip/fastForward prefs + engine state exposed', d.autoSkip === true && d.fastForward === false && d.skip && d.skip.candidates === 0, JSON.stringify(d.skip));

    // (1) modern markup revealed after a delay by an inline-style display flip; fastForward off
    await M(() => window.mock.skippableAd({ id: 'modern', variant: 'modern', revealMs: 900 }));
    await sleep(500);
    let r = await ad('modern');
    check('skip: hidden (countdown) button is not clicked', r.clicks === 0, JSON.stringify(r));
    check('fastForward=false: ad never muted / sped up / seeked', /ad\.webm/.test(r.s.src) && !r.s.muted && r.s.rate === 1.5 && r.s.time < 3, JSON.stringify(r.s));
    await sleep(1500);
    r = await ad('modern');
    check('skip (modern .ytp-skip-ad-button, delayed style reveal): auto-clicked exactly once', r.clicks === 1 && r.eff === 1, JSON.stringify({ clicks: r.clicks, lat: r.lat }));
    check('skip: ad ended and content resumed after the auto-skip', /content\.webm/.test(r.s.src), r.s.src);
    check('skip: reveal-to-click latency < 1000 ms', r.lat && r.lat[0] < 1000, 'latencyMs=' + (r.lat && r.lat[0]));

    // (2) legacy markup revealed by a class change
    await sleep(500);
    await M(() => window.mock.skippableAd({ id: 'legacy', variant: 'legacy', revealMs: 800 }));
    await sleep(2200);
    r = await ad('legacy');
    check('skip (legacy .ytp-ad-skip-button-modern, class reveal): auto-clicked exactly once', r.clicks === 1 && r.eff === 1 && /content\.webm/.test(r.s.src), JSON.stringify({ clicks: r.clicks, lat: r.lat }));

    // Skip control revealed with NO ad evidence at all (no class markers, no ad-only element): a stale
    // element in the always-present .video-ads container must never be clicked.
    await sleep(500);
    await M(() => window.mock.skippableAd({ id: 'noevidence', variant: 'modern', revealMs: 400, classes: false, weak: false }));
    await sleep(2200);
    r = await ad('noevidence');
    check('skip: visible Skip control with no ad evidence is NOT clicked', r.clicks === 0, JSON.stringify({ clicks: r.clicks }));
    await M(() => window.mock.abortAd({ classes: false }));
    await sleep(500);

    // One ad-only element (class markers renamed, fewer signals than fast-forward needs): no ad tick runs,
    // so only the observers can find the revealed control.
    await M(() => window.mock.skippableAd({ id: 'nomark', variant: 'modern', revealMs: 700, classes: false, weak: false }));
    await M(() => window.mock.singleWeakSignal());
    await sleep(400);
    d = await getDiag();
    const noAdLoop = d.adShowing === false;
    await sleep(1600);
    r = await ad('nomark');
    check('skip: observer-driven (no class markers, no poll) reveal is clicked', noAdLoop && r.clicks === 1 && r.eff === 1, JSON.stringify({ adShowing: d.adShowing, clicks: r.clicks, lat: r.lat }));
    await M(() => { window.mock.abortAd({ classes: false }); });

    // (3) + (4) invalid / non-skip controls inside the ad UI
    await sleep(500);
    const ids = await M(() => { window.mock.startAd(); return window.mock.invalidButtons(); });
    await sleep(1800);
    r = await M(() => window.mock.totalClicks('inv-'));
    d = await getDiag();
    check('skip: disabled / aria-disabled / hidden / display:none / 0-size / invisible / off-player buttons never clicked', r === 0, 'clicks=' + r + ' of ' + ids.length + ' controls; diag=' + JSON.stringify(d.skip));
    check('skip: visit-advertiser and overlay-close controls never clicked', (await M(() => (window.mock.clicks['inv-visit'] || 0) + (window.mock.clicks['inv-close'] || 0))) === 0);
    check('skip: invalid buttons seen as candidates but none available', d.skip.candidates >= 5 && d.skip.available === 0, JSON.stringify(d.skip));
    await M(() => { window.mock.removeInvalid(); window.mock.endAd(); });

    // (5) handler that only reacts to the full pointer/mouse sequence -> ladder escalates
    await sleep(800);
    await M(() => window.mock.skippableAd({ id: 'seq', behavior: 'sequence', revealMs: 400 }));
    await sleep(2400);
    r = await ad('seq');
    check('skip: ignored .click() escalates to pointer/mouse sequence (2 clicks, 1 accepted)', r.clicks === 2 && r.eff === 1 && /content\.webm/.test(r.s.src), JSON.stringify({ clicks: r.clicks, eff: r.eff }));

    // (6) button that never reacts -> bounded attempts, skip-failed, no loop
    await sleep(500);
    await M(() => window.mock.skippableAd({ id: 'never', behavior: 'never', revealMs: 300 }));
    await sleep(5000);
    r = await ad('never');
    d = await getDiag();
    check('skip: unresponsive button gets exactly 4 attempts then skip-failed', r.clicks === 4 && events(d, 'skip-failed') === 1 && d.skip.exhausted === 1, JSON.stringify({ clicks: r.clicks, skip: d.skip }));
    await sleep(2000);
    const r2 = await ad('never');
    check('skip: no further clicks on an exhausted button (no loop)', r2.clicks === 4, 'clicks=' + r2.clicks);
    await M(() => window.mock.abortAd());

    // (7) ad pod re-using the same button element
    await sleep(800);
    await M(() => window.mock.skippableAd({ id: 'pod', pod: 2, revealMs: 600 }));
    await sleep(3500);
    r = await ad('pod');
    check('skip: 2-ad pod re-using one button -> both skipped, one click each', r.clicks === 2 && r.eff === 2 && /content\.webm/.test(r.s.src), JSON.stringify({ clicks: r.clicks, eff: r.eff, lat: r.lat }));

    // (8) non-skippable ad: nothing to click, video left alone (fastForward off), monitoring continues
    await sleep(500);
    const before8 = await M(() => window.mock.totalClicks());
    await M(() => window.mock.startAd());
    await sleep(2000);
    d = await getDiag();
    r = await M(() => ({ total: window.mock.totalClicks(), s: window.mock.state() }));
    check('non-skippable ad: no click, no candidates, ad still detected', r.total === before8 && d.adShowing && d.skip.candidates === 0 && !r.s.muted && r.s.rate === 1.5, JSON.stringify({ total: r.total - before8, adShowing: d.adShowing, skip: d.skip, s: r.s }));
    await M(() => window.mock.endAd());

    // (9) autoSkip=false -> zero clicks; turning it back on live clicks the waiting button
    await sleep(800);
    await sw.evaluate(() => chrome.storage.local.set({ autoSkip: false }));
    await sleep(300);
    await M(() => window.mock.skippableAd({ id: 'off', revealMs: 300 }));
    await sleep(2000);
    r = await ad('off');
    d = await getDiag();
    check('autoSkip=false: available Skip button is never clicked', r.clicks === 0 && d.autoSkip === false, 'clicks=' + r.clicks);
    await sw.evaluate(() => chrome.storage.local.set({ autoSkip: true }));
    await sleep(1500);
    r = await ad('off');
    check('autoSkip re-enabled live: waiting Skip button clicked once', r.clicks === 1 && r.eff === 1, 'clicks=' + r.clicks);

    // enabled=false (master switch) -> zero clicks
    await sleep(500);
    await sw.evaluate(() => chrome.storage.local.set({ enabled: false }));
    await sleep(300);
    await M(() => window.mock.skippableAd({ id: 'master', revealMs: 300 }));
    await sleep(1500);
    r = await ad('master');
    check('enabled=false: no automatic skip', r.clicks === 0, 'clicks=' + r.clicks);
    await M(() => window.mock.abortAd());
    await sw.evaluate(() => chrome.storage.local.set({ enabled: true }));
    await sleep(800);

    // Player replacement: detection recovers on the new player
    await M(() => window.mock.replacePlayer());
    await sleep(1200);
    await M(() => window.mock.skippableAd({ id: 'replaced', revealMs: 500 }));
    await sleep(1800);
    r = await ad('replaced');
    check('player replaced: skip still auto-clicked on the new player', r.clicks === 1 && r.eff === 1, 'clicks=' + r.clicks);

    // SPA navigation: detection continues
    await sleep(500);
    await M(() => window.mock.spaNavigate('ttt'));
    await sleep(1200);
    await M(() => window.mock.skippableAd({ id: 'nav', revealMs: 500 }));
    await sleep(1800);
    r = await ad('nav');
    check('SPA navigation: skip still auto-clicked afterwards', r.clicks === 1 && r.eff === 1, 'clicks=' + r.clicks);

    // Normal playback: engine idle, nothing watched, no clicks
    await sleep(800);
    const idle0 = await getDiag();
    const clicks0 = await M(() => window.mock.totalClicks());
    await sleep(3000);
    const idle1 = await getDiag();
    const clicks1 = await M(() => window.mock.totalClicks());
    check('normal playback: skip engine idle (no clicks, no candidates, no attribute watchers)',
      clicks1 === clicks0 && idle1.skip.clicks === idle0.skip.clicks && idle1.skip.candidates === 0 && idle1.skip.watched === 0 && !idle1.adShowing,
      JSON.stringify(idle1.skip));
    check('skip-intro and masthead "Skip navigation" never clicked', (await M(() => (window.mock.clicks.intro || 0) + (window.mock.clicks.masthead || 0))) === 0);
    check('skip stats: verified successes counted, one failure', idle1.skip.skipped >= 8 && idle1.skip.failed === 1, JSON.stringify(idle1.skip));
    await sleep(300);
    const st = await sw.evaluate(() => chrome.storage.local.get(['skipped', 'activity', 'sessionBase']));
    check('storage: skipped counter == verified successes reported by the engine', st.skipped === idle1.skip.skipped, `storage=${st.skipped} engine=${idle1.skip.skipped}`);
    const kinds = (st.activity || []).map((a) => a.kind);
    check('storage: activity feed capped at 12 and only holds known kinds',
      kinds.length > 0 && kinds.length <= 12 && kinds.every((k) => ['ad-detected', 'skip-detected', 'skipped', 'skip-failed', 'fast-forwarded', 'ad-ended', 'tab-closed'].includes(k)), kinds.join(','));
    check('storage: sessionBase snapshot exists', st.sessionBase && typeof st.sessionBase.skipped === 'number');
    check('skip engine: no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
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
