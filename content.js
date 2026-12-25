// content.js — ad detection (multi-signal), safe instant skip (seek to end), display-ad hiding,
// anti-adblock dialog cleanup, auto-play engine, diagnostics.
// Design rules: never throw into the page, never leave the video muted, never change the
// playback speed, every observer is
// narrow and is disconnected when it is not needed.
(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // CONFIG — every selector, class name and tunable value lives here.
  // When YouTube changes its markup, this is the only place to edit.
  // ---------------------------------------------------------------------------
  const CONFIG = {
    storageKeys: {
      enabled: 'enabled', counter: 'counter', autoplay: 'autoplay', redirectGuard: 'redirectGuard',
      autoSkip: 'autoSkip', fastForward: 'fastForward',
    },

    player: {
      selector: '#movie_player',
      // Container that hosts all ad UI (small subtree). Observed for the weak-signal fallback.
      adZoneSelector: '.video-ads',
      // Fallbacks tried in order if the primary selector finds nothing.
      fallbackSelectors: ['.html5-video-player', '#shorts-player', 'ytd-player .html5-video-player'],
      videoSelector: 'video.html5-main-video, video',
      // STRONG signal: the player carries one of these classes while an ad plays.
      // (.video-ads / .ytp-ad-module exist in the DOM even with no ad, so they are NOT signals.)
      adClasses: ['ad-showing', 'ad-interrupting'],
      // WEAK signals: elements that only exist while an ad is on screen (inside the player).
      // Two weak signals together count as an ad even if the class markers change.
      adSignalSelectors: [
        '.ytp-ad-player-overlay',
        '.ytp-ad-player-overlay-layout',
        '.ytp-ad-text',
        '.ytp-ad-preview-text',
        '.ytp-ad-simple-ad-badge',
        '.ytp-ad-badge',
        '.ytp-ad-skip-button-container',
        '.ytp-ad-persistent-progress-bar-container',
        '.ytp-ad-visit-advertiser-button',
      ],
      adSignalThreshold: 2,
    },

    // Automatic Skip-button engine. Discovery is language-independent (classes / ids / aria),
    // every hit is normalised to its real button, and only buttons that sit inside the ad UI of the
    // attached player AND are genuinely clickable (visible, enabled, on-screen) are ever clicked.
    skip: {
      candidateSelectors: [
        '[class*="skip-button"]',              // ytp-ad-skip-button, ytp-skip-ad-button, ...-container/-slot wrappers
        '[class*="skip-ad"]',                  // ytp-skip-ad wrapper (modern), ytp-skip-ad-button
        '[class*="ad-skip"]',                  // ytp-ad-skip-button-modern / -container / -slot
        '[id^="skip-button"]',                 // <button id="skip-button:N">
        'button[aria-label*="skip" i]',
        '[role="button"][aria-label*="skip" i]',
      ],
      buttonSelector: 'button, [role="button"]',
      // A wrapper without a button inside is only clicked itself if one of its class tokens looks like a skip button.
      buttonClassToken: /^[\w-]*skip[\w-]*-button$/i,
      // The button's parent chain must contain one of these (and it must be inside the attached player).
      adContainerSelector: '.video-ads, .ytp-ad-module, .ytp-ad-player-overlay, .ytp-ad-player-overlay-layout, [class*="ytp-ad-"]',
      // Matched against the button's own id / class / aria-label / title / text: never click these.
      excludePattern: /visit|advertiser|close|mute|\binfo\b|survey|why[\s_-]*this|report|feedback|menu|intro|recap|navigation|chapter/i,
      maxTextLen: 80,
      minSizePx: 4,
      styleWalkDepth: 10,      // getComputedStyle walk from the button towards the player
      minOpacity: 0.1,
      scheduleDelayMs: 0,      // coalesce observer bursts into one scan (next task)
      frameFallbackMs: 100,    // rAF may never fire in a background tab
      maxAttempts: 4,          // per button appearance; attempts alternate .click() / full pointer+mouse sequence
      backoffMs: [0, 300, 800, 1500],
      minClickGapMs: 250,
      verifyMs: 400,           // look again this long after a click
      maxClicksPerMinute: 24,  // global safety valve
      backstopMs: 250,         // ad-tick backstop scan interval (observers are the primary trigger)
      pauseMs: 30000,          // ...after which skipping pauses this long
      watchDepth: 10,          // attribute-watch the candidate and its ancestors up to the player
      maxWatched: 30,
      watchAttributes: ['class', 'style', 'hidden', 'aria-hidden', 'aria-disabled', 'disabled'],
    },

    // Display ads hidden through one injected <style>.
    hiddenSelectors: [
      'ytd-action-companion-ad-renderer',
      '#player-ads',
      '#masthead-ad',
      'ytd-ad-slot-renderer',
      'ytd-display-ad-renderer',
      'ytd-promoted-sparkles-web-renderer',
      'ytd-promoted-sparkles-text-search-renderer',
      'ytd-promoted-video-renderer',
      'ytd-compact-promoted-video-renderer',
      'ytd-in-feed-ad-layout-renderer',
      'ytd-banner-promo-renderer',
      'ytd-statement-banner-renderer',
      'ytd-primetime-promo-renderer',
      'ytd-rich-item-renderer:has(> #content > ytd-ad-slot-renderer)',
      'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-ads"]',
      '.ytp-ad-overlay-container',
      '.ytp-ad-overlay-slot',
      '.ytd-merch-shelf-renderer',
      'ytd-merch-shelf-renderer',
    ],
    styleId: 'yt-ad-skipper-style',

    // Anti-adblock modal. Matched ONLY via the enforcement message element so that
    // ordinary tp-yt-paper-dialog popups (Share, Save, Report...) are never touched.
    enforcement: {
      messageSelector: 'ytd-enforcement-message-view-model',
      dialogSelector: 'tp-yt-paper-dialog',
      backdropSelector: 'tp-yt-iron-overlay-backdrop',
      popupHostSelector: 'ytd-popup-container',
      scrollLockTargets: ['html', 'body'],
      scrollLockProps: ['overflow', 'overflow-x', 'overflow-y'],
    },

    navigationEvents: ['yt-navigate-finish', 'yt-page-data-updated'],

    // Pages where auto-play is attempted (everything else — home, channel trailers, search — is left alone).
    autoplayPathPrefixes: ['/watch', '/shorts/', '/live/'],

    // Tunables
    adTickMs: 200,             // re-assert ad handling while an ad is showing
    maxAdLoopMs: 60000,        // watchdog: an "ad" that lasts longer than this is treated as a false positive
    watchdogCooldownMs: 15000, // after the watchdog fires, leave the player alone this long
    checkThrottleMs: 250,      // throttle for observer work
    counterFlushMs: 2000,      // batch counter writes
    seekEpsilonSec: 0.05,
    seekGraceMs: 150,          // no seeking right after an ad starts or the media changes
    maxAdElapsedSec: 180,      // never seek media already this far in (resumed content / live edge)
    contentLengthToleranceSec: 2,
    contentSettleMs: 2000,     // after an ad, wait this long before trusting a duration as content
    maxContentLengths: 10,
    lengthsAttr: 'data-ytas-len',   // written by prune.js (MAIN world)
    pruneAttr: 'data-ytas-prune',   // read by prune.js
    pruneKey: 'ytas-prune',         // localStorage copy, readable at document_start
    // Video events (they do not bubble: captured on the player) that can make a skip possible.
    mediaEvents: ['emptied', 'loadstart', 'loadedmetadata', 'durationchange', 'canplay', 'playing', 'timeupdate'],
    maxAdDurationSec: 900,     // never seek media longer than this (real content, not an ad)
    maxErrorsPerMinute: 10,    // above this the extension goes "degraded" (hands the player back)
    degradedCooldownMs: 60000,
    diagMax: 60,

    autoplay: {
      maxAttempts: 3,          // per navigation
      retryDelaysMs: [0, 800, 2500],
      stuckAfterMs: 5000,      // buffering/waiting this long (not paused) => one nudge
      maxNudges: 2,            // per navigation
    },
  };

  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  // autoSkip: click verified Skip buttons. fastForward ("Instant skip"): mute + seek-to-end during ads.
  const prefs = { enabled: true, autoplay: true, redirectGuard: true, autoSkip: true, fastForward: true };
  let started = false;
  let rootObserver = null;      // only alive while the player or popup host has not been found yet
  let playerObserver = null;    // #movie_player class attribute only
  let parentObserver = null;    // direct children of the player's parent (detects player replacement)
  let popupObserver = null;     // direct children of ytd-popup-container (anti-adblock dialog)
  let adObserver = null;        // only active during an ad: catches skip buttons as they mount
  let zoneEl = null;            // the .video-ads element currently observed by adZoneObserver
  let adZoneObserver = null;    // the small .video-ads subtree: catches ad DOM mounting even if class markers change
  let zoneTimer = null;
  let player = null;
  let popupHost = null;
  let adShowing = false;
  let adSince = 0;
  let adCooldownUntil = 0;
  let adTimer = null;
  let checkTimer = null;
  let saved = null;             // { video, muted, wasPlaying }
  let seekTimer = null;         // fires when the seek grace period ends
  let mediaChangedAt = 0;
  let mediaDuration = NaN;
  let adEndedAt = 0;
  let seekedDuration = NaN;     // length of the last ad we seeked
  const contentLengths = [];    // durations seen playing outside ads: never seek these
  let pendingCount = 0;
  let flushTimer = null;
  let degradedUntil = 0;
  let errorStamps = [];
  let lastBackstopAt = 0;       // last time the ad tick ran the skip-scan backstop
  let lastSeekAt = 0;           // last time seekAd seeked (makes a skip outcome ambiguous)
  let ffSentThisCycle = false;  // 'fast-forwarded' activity sent once per ad cycle
  const diag = [];

  // ---------------------------------------------------------------------------
  // Diagnostics + error containment
  // ---------------------------------------------------------------------------
  function log(event, detail) {
    diag.push({ t: Date.now(), event, detail: detail === undefined ? undefined : String(detail).slice(0, 200) });
    if (diag.length > CONFIG.diagMax) diag.shift();
  }

  function isDegraded() { return Date.now() < degradedUntil; }

  // Run fn; on error log it and, if errors pile up, hand the player back for a while.
  function safe(label, fn) {
    try {
      return fn();
    } catch (err) {
      const now = Date.now();
      errorStamps = errorStamps.filter((s) => now - s < 60000);
      errorStamps.push(now);
      log('error:' + label, err && err.message);
      if (errorStamps.length > CONFIG.maxErrorsPerMinute && !isDegraded()) {
        degradedUntil = now + CONFIG.degradedCooldownMs;
        log('degraded', 'too many errors; player handed back');
        enterDegraded();
        setTimeout(() => { if (started) { scheduleCheck(); evaluateAdState(); skipEngine.schedule(); } }, CONFIG.degradedCooldownMs + 100);
      }
      return undefined;
    }
  }

  function enterDegraded() {
    try {
      if (adShowing) { adShowing = false; stopAdLoop(); }
      skipEngine.reset('degraded');
      restorePlayback();
      removeStyle();
    } catch (_) { /* nothing left to do */ }
  }

  function send(msg) {
    try {
      const p = chrome.runtime.sendMessage(msg);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) { /* extension context invalidated or no listener */ }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  function getVideo() {
    try {
      return (player && player.querySelector(CONFIG.player.videoSelector)) || null;
    } catch (_) {
      return null;
    }
  }

  function findPlayer() {
    const c = CONFIG.player;
    for (const sel of [c.selector, ...c.fallbackSelectors]) {
      const el = document.querySelector(sel);
      if (el && el.querySelector('video')) return el;
      if (el && sel === c.selector) return el; // primary selector is trusted even before <video> mounts
    }
    return null;
  }

  // Multi-signal ad detection. Returns { ad, strong, weak }.
  function detectAd() {
    if (!player || !player.isConnected) return { ad: false, strong: false, weak: 0 };
    const c = CONFIG.player;
    const strong = c.adClasses.some((cls) => player.classList.contains(cls));
    let weak = 0;
    if (!strong) {
      for (const sel of c.adSignalSelectors) {
        if (player.querySelector(sel)) weak += 1;
        if (weak >= c.adSignalThreshold) break;
      }
    }
    return { ad: strong || weak >= c.adSignalThreshold, strong, weak };
  }

  // ---------------------------------------------------------------------------
  // Display-ad CSS
  // ---------------------------------------------------------------------------
  function injectStyle() {
    try {
      if (document.getElementById(CONFIG.styleId)) return;
      const style = document.createElement('style');
      style.id = CONFIG.styleId;
      // One rule per selector so an unsupported selector can't invalidate the rest.
      style.textContent = CONFIG.hiddenSelectors.map((s) => s + ' { display: none !important; }').join('\n');
      (document.head || document.documentElement).appendChild(style);
    } catch (_) { /* never throw */ }
  }

  function removeStyle() {
    try {
      const style = document.getElementById(CONFIG.styleId);
      if (style) style.remove();
    } catch (_) { /* never throw */ }
  }

  // ---------------------------------------------------------------------------
  // Instant skip: mute and jump to the end of the ad. The playback speed is never touched.
  // ---------------------------------------------------------------------------
  // Runs on ad start, on video events and every adTickMs while the ad is showing.
  function handleAd() {
    safe('ad', () => {
      // Re-verify every time: if the signals vanished we must give the video back immediately.
      if (!detectAd().ad) { evaluateAdState(); return; }
      // Backstop only (the engine is observer-driven).
      if (Date.now() - lastBackstopAt >= CONFIG.skip.backstopMs) { lastBackstopAt = Date.now(); skipEngine.scan(); }
      if (Date.now() - adSince > CONFIG.maxAdLoopMs) { watchdogRelease(); return; }
      if (!prefs.fastForward) return;

      const video = getVideo();
      if (!video) return;
      // Save the user's value only once per ad cycle, so a second ad in a pod
      // can't overwrite it with our own muted value.
      if (!saved) saved = { video, muted: video.muted, wasPlaying: !video.paused };
      video.muted = true;
      seekAd(video);
    });
  }

  function isContentLength(d) {
    const published = (document.documentElement.getAttribute(CONFIG.lengthsAttr) || '').split(',').map(Number);
    return contentLengths.concat(published)
      .some((n) => n > 0 && Math.abs(n - d) <= CONFIG.contentLengthToleranceSec);
  }

  // Seeking the user's real video to the end is the worst thing this extension could do, so every
  // condition here must hold. Live streams report Infinity and are never seeked.
  function seekAd(video) {
    const d = video.duration;
    if (video.readyState < 1 || !Number.isFinite(d) || d <= 0 || d > CONFIG.maxAdDurationSec) return;
    if (video.currentTime >= d - CONFIG.seekEpsilonSec || video.currentTime > CONFIG.maxAdElapsedSec) return;
    if (isContentLength(d)) return;
    // The ad class can appear before the source swaps to the ad, or linger after it swaps back:
    // wait until both the ad state and this media have been stable for the grace period.
    const wait = Math.max(adSince, mediaChangedAt) + CONFIG.seekGraceMs - Date.now();
    if (wait > 0) {
      if (!seekTimer) seekTimer = setTimeout(() => { seekTimer = null; if (adShowing) handleAd(); }, wait);
      return;
    }
    video.currentTime = d;
    seekedDuration = d;
    lastSeekAt = Date.now();
    if (!ffSentThisCycle) { ffSentThisCycle = true; send({ type: 'activity', kind: 'fast-forwarded' }); }
  }

  // Learn the real video's length while it plays with no sign of an ad.
  function noteContentLength(video) {
    const d = video.duration;
    if (adShowing || !Number.isFinite(d) || d <= 0 || d === seekedDuration) return;
    if (video.ended || video.currentTime < 1 || video.currentTime > d - 1) return;
    if (Date.now() - adEndedAt < CONFIG.contentSettleMs) return;
    if (contentLengths.includes(d)) return;
    const a = detectAd();
    if (a.strong || a.weak > 0) return;
    contentLengths.push(d);
    if (contentLengths.length > CONFIG.maxContentLengths) contentLengths.shift();
  }

  function onMediaEvent(e) {
    safe('media', () => {
      const video = e.target;
      if (!video || video !== getVideo()) return;
      if (e.type === 'timeupdate') { if (!adShowing) noteContentLength(video); return; }
      // YouTube may reuse one blob src for ad and content, so changes are detected by events.
      if (e.type === 'emptied' || e.type === 'loadstart' ||
          (e.type === 'durationchange' && !(Math.abs(video.duration - mediaDuration) <= 0.5))) {
        mediaChangedAt = Date.now();
      }
      if (e.type === 'durationchange') mediaDuration = video.duration;
      if (adShowing) handleAd(); else evaluateAdState();
    });
  }

  // A Skip button that fades in produces no mutation when it becomes visible.
  function onRevealEnd() { if (adShowing) skipEngine.schedule(); }

  function listenPlayer(el, on) {
    if (!el) return;
    const fn = on ? 'addEventListener' : 'removeEventListener';
    CONFIG.mediaEvents.forEach((t) => el[fn](t, onMediaEvent, true));
    ['transitionend', 'animationend'].forEach((t) => el[fn](t, onRevealEnd, true));
  }

  // ---------------------------------------------------------------------------
  // Skip engine — clicks YouTube's Skip button as soon as it is genuinely available.
  //  - discovery: CONFIG.skip.candidateSelectors inside the attached player, normalised to the real
  //    button, deduped, exclusion pattern, must live inside ad UI
  //  - availability: connected, enabled, not hidden, real size, centre inside the player, visible styles
  //  - triggers: ad-zone / ad observers + a narrow attribute observer on the candidates and their
  //    ancestors (reveal by class/style flip); the 200 ms ad tick is only a backstop
  //  - click ladder: .click() then a full pointer/mouse sequence on the same element, alternating,
  //    bounded attempts with backoff, each verified ~400 ms later; global rate valve
  //  - only a verified success counts; a success overlapping a fast-forward seek is "ambiguous"
  // ---------------------------------------------------------------------------
  const skipEngine = (() => {
    const S = CONFIG.skip;
    const states = new Map();   // button -> { attempts, lastAt, pending, verifyTimer, detectedSent, exhausted }
    const timers = new Set();
    let gen = 0;                // bumped on reset; stale frame callbacks compare against it
    let scheduled = null;
    let pauseTimer = null;
    let attrObserver = null;
    let watched = [];
    let lastCandidates = [];
    let clickStamps = [];
    let pausedUntil = 0;
    let candidateQuery = null;
    const stats = { clicks: 0, skipped: 0, failed: 0, ambiguous: 0 };

    function later(fn, ms) {
      const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
      timers.add(id);
      return id;
    }
    function cancel(id) { if (id) { clearTimeout(id); timers.delete(id); } }

    // Next animation frame (re-verification point before a click); timer fallback for hidden tabs.
    function nextFrame(fn) {
      const g = gen;
      let done = false;
      const run = () => { if (done) return; done = true; if (g === gen) fn(); };
      if (!document.hidden && typeof requestAnimationFrame === 'function') {
        try { requestAnimationFrame(run); } catch (_) { /* fall through to the timer */ }
        later(run, S.frameFallbackMs);
      } else {
        later(run, 0);
      }
    }

    function active() {
      return started && prefs.enabled && prefs.autoSkip && !isDegraded() && !!player && player.isConnected;
    }

    // Some evidence that an ad is on screen: the strong class markers, or at least one ad-only element.
    // (Fewer than the 2 needed to start fast-forwarding: a Skip control is itself ad-only UI, but a lone
    // leftover element in the always-present .video-ads container must never be clicked.)
    function adEvidence() {
      const d = detectAd();
      return d.ad || d.strong || d.weak >= 1;
    }

    // Validate each selector once so one unsupported selector can't disable discovery.
    function query() {
      if (candidateQuery === null) {
        candidateQuery = S.candidateSelectors.filter((sel) => {
          try { document.createDocumentFragment().querySelector(sel); return true; } catch (_) { log('skip-bad-selector', sel); return false; }
        }).join(', ');
      }
      return candidateQuery;
    }

    function classOf(el) {
      const c = el.getAttribute && el.getAttribute('class');
      return c || '';
    }

    function normalise(hit) {
      let btn = hit.closest(S.buttonSelector);
      if (btn && !player.contains(btn)) btn = null;
      if (!btn) btn = hit.querySelector(S.buttonSelector);
      if (!btn && classOf(hit).split(/\s+/).some((t) => S.buttonClassToken.test(t))) btn = hit;
      return btn;
    }

    function excluded(btn) {
      const text = [btn.id, classOf(btn), btn.getAttribute('aria-label'), btn.getAttribute('title'),
        (btn.textContent || '').trim().slice(0, S.maxTextLen)].join(' ');
      return S.excludePattern.test(text);
    }

    function inAdContainer(btn) {
      const parent = btn.parentElement;
      const c = parent && parent.closest(S.adContainerSelector);
      return !!c && c !== player && player.contains(c);
    }

    function isCandidate(btn) {
      return !!player && btn.isConnected && player.contains(btn) && !excluded(btn) && inAdContainer(btn);
    }

    function discover() {
      const sel = query();
      if (!sel || !player) return [];
      const out = [];
      const seen = new Set();
      player.querySelectorAll(sel).forEach((hit) => {
        const btn = normalise(hit);
        if (!btn || seen.has(btn)) return;
        seen.add(btn);
        if (isCandidate(btn)) out.push(btn);
      });
      return out;
    }

    // "Genuinely available": enabled, not hidden, real size, centre on the player, visible styles.
    function isAvailable(btn) {
      if (!btn || !btn.isConnected || !player || !player.contains(btn)) return false;
      if (btn.disabled || btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true' ||
          btn.hidden || btn.getAttribute('aria-hidden') === 'true') return false;
      const r = btn.getBoundingClientRect();
      if (r.width < S.minSizePx || r.height < S.minSizePx) return false;
      const pr = player.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      if (cx < pr.left || cx > pr.right || cy < pr.top || cy > pr.bottom) return false;
      // Not covered by something else: the topmost element at its centre must be the button (or inside it).
      const top = document.elementFromPoint(cx, cy);
      if (top && top !== btn && !btn.contains(top)) return false;
      let opacity = 1;
      let el = btn;
      for (let i = 0; el && i < S.styleWalkDepth; i++) {
        const cs = getComputedStyle(el);
        if (cs.display === 'none') return false;
        opacity *= parseFloat(cs.opacity);
        if (opacity < S.minOpacity) return false;
        if (el === btn) {
          // visibility / pointer-events are inherited (and overridable by children): the button's
          // own computed value is the effective one.
          if (cs.visibility !== 'visible' || cs.pointerEvents === 'none') return false;
        }
        if (el === player) break;
        el = el.parentElement;
      }
      return true;
    }

    function describe(btn) {
      return (btn.tagName || '').toLowerCase() + (btn.id ? '#' + btn.id : '') + '.' + classOf(btn).trim().split(/\s+/).join('.');
    }

    function mediaSig() {
      const v = getVideo();
      return v ? (v.currentSrc || v.src || '') : '';
    }

    // Attribute-watch candidates + ancestors (not the player, not the ad progress bar) so a reveal by a
    // class/style/hidden flip triggers a scan without observing the whole ad subtree.
    function syncWatchers(cands) {
      const els = [];
      for (const btn of cands) {
        let el = btn;
        for (let n = 0; el && el !== player && n < S.watchDepth && els.length < S.maxWatched; n++) {
          if (!els.includes(el)) els.push(el);
          el = el.parentElement;
        }
        if (els.length >= S.maxWatched) break;
      }
      if (els.length === watched.length && els.every((e, i) => e === watched[i])) return;
      unwatch();
      if (!els.length) return;
      if (!attrObserver) attrObserver = new MutationObserver(schedule);
      for (const el of els) {
        try { attrObserver.observe(el, { attributes: true, attributeFilter: S.watchAttributes }); } catch (_) { /* never throw */ }
      }
      watched = els;
    }

    function unwatch() {
      if (attrObserver) attrObserver.disconnect();
      watched = [];
    }

    function schedule() {
      if (scheduled || !active()) return;
      scheduled = later(() => { scheduled = null; scan(); }, S.scheduleDelayMs);
    }

    function budgetOk() {
      const now = Date.now();
      if (now < pausedUntil) return false;
      clickStamps = clickStamps.filter((t) => now - t < 60000);
      if (clickStamps.length < S.maxClicksPerMinute) return true;
      pausedUntil = now + S.pauseMs;
      log('skip-paused', clickStamps.length + ' clicks in 60s; pausing ' + S.pauseMs + 'ms');
      cancel(pauseTimer);
      pauseTimer = later(() => { pauseTimer = null; schedule(); }, S.pauseMs + 50);
      return false;
    }

    function exhaust(btn, st) {
      st.exhausted = true;
      stats.failed += 1;
      log('skip-failed', describe(btn) + ' after ' + st.attempts + ' attempts');
      send({ type: 'activity', kind: 'skip-failed' });
    }

    function dispatchSequence(btn) {
      const r = btn.getBoundingClientRect();
      const base = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        const down = /down$/.test(type);
        const init = Object.assign({}, base, { buttons: down ? 1 : 0 });
        let ev;
        if (type.startsWith('pointer') && typeof PointerEvent === 'function') {
          ev = new PointerEvent(type, Object.assign(init, { pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        } else {
          ev = new MouseEvent(type, init);
        }
        btn.dispatchEvent(ev);
      }
    }

    function attempt(btn, st) {
      safe('skip-click', () => {
        st.pending = false;
        if (states.get(btn) !== st || !active() || !adEvidence()) return;
        // Re-verify right before clicking: never click something that is no longer a valid, available candidate.
        if (!isCandidate(btn) || !isAvailable(btn)) { states.delete(btn); return; }
        if (!budgetOk()) return;
        st.attempts += 1;
        st.lastAt = Date.now();
        clickStamps.push(st.lastAt);
        stats.clicks += 1;
        const ctx = { sig: mediaSig(), wasAd: detectAd().ad };
        const mode = st.attempts % 2 === 1 ? 'click' : 'sequence';
        log('skip-click', '#' + st.attempts + ' ' + mode + ' ' + describe(btn));
        if (mode === 'click') btn.click(); else dispatchSequence(btn);
        st.verifyTimer = later(() => { st.verifyTimer = null; verify(btn, st, ctx); }, S.verifyMs);
      });
    }

    function verify(btn, st, ctx) {
      safe('skip-verify', () => {
        if (states.get(btn) !== st) return;
        const gone = !btn.isConnected || !isAvailable(btn);
        const adEnded = ctx.wasAd && !detectAd().ad;
        const newAd = !!ctx.sig && mediaSig() !== ctx.sig;
        if (gone || adEnded || newAd) {
          states.delete(btn); // a reused element (ad pod) can be clicked again for the next ad
          if (lastSeekAt && lastSeekAt >= st.lastAt - S.verifyMs) {
            stats.ambiguous += 1;
            log('skip-ambiguous', 'fast-forward seek overlapped attempt #' + st.attempts);
          } else {
            stats.skipped += 1;
            log('skip-ok', '#' + st.attempts + (gone ? ' button-gone' : adEnded ? ' ad-ended' : ' new-ad'));
            send({ type: 'activity', kind: 'skipped' });
          }
        } else if (st.attempts >= S.maxAttempts) {
          exhaust(btn, st);
        }
        schedule(); // next attempt (with backoff) or the next ad's button
      });
    }

    function consider(btn, now) {
      let st = states.get(btn);
      if (!isAvailable(btn)) {
        // Became / still unavailable: forget it (also lifts "exhausted"), unless a click is in flight.
        if (st && !st.pending && !st.verifyTimer) states.delete(btn);
        return;
      }
      if (!st) {
        st = { attempts: 0, lastAt: 0, pending: false, verifyTimer: null, detectedSent: false, exhausted: false };
        states.set(btn, st);
      }
      if (!st.detectedSent) {
        st.detectedSent = true;
        log('skip-detected', describe(btn));
        send({ type: 'activity', kind: 'skip-detected' });
      }
      if (st.exhausted || st.pending || st.verifyTimer) return;
      if (st.attempts >= S.maxAttempts) { exhaust(btn, st); return; }
      const backoff = S.backoffMs[Math.min(st.attempts, S.backoffMs.length - 1)];
      const due = st.attempts === 0 ? now : Math.max(st.lastAt + backoff, st.lastAt + S.minClickGapMs);
      st.pending = true;
      later(() => nextFrame(() => attempt(btn, st)), Math.max(0, due - now));
    }

    function scan() {
      if (!active()) return;
      if (!adEvidence()) {            // no ad on screen: nothing to watch, nothing to click
        if (lastCandidates.length || watched.length) { lastCandidates = []; unwatch(); }
        return;
      }
      safe('skip-scan', () => {
        const now = Date.now();
        if (now < pausedUntil) return;
        const cands = discover();
        lastCandidates = cands;
        syncWatchers(cands);
        const set = new Set(cands);
        for (const [btn, st] of states) {
          if (!set.has(btn) && !st.pending && !st.verifyTimer) states.delete(btn);
        }
        for (const btn of cands) consider(btn, now);
      });
    }

    // Drop all per-button state, timers and the attribute observer.
    function reset(reason) {
      gen += 1;
      timers.forEach(clearTimeout);
      timers.clear();
      scheduled = null;
      pauseTimer = null;
      states.clear();
      lastCandidates = [];
      unwatch();
      if (reason) log('skip-reset', reason);
    }

    return {
      schedule,
      scan,
      reset,
      onAdStart() { schedule(); },
      // Ad over: stop attribute-watching (re-armed by the next scan if skip markup remains);
      // in-flight verifications are kept so the click that ended the ad is still counted.
      onAdEnd() {
        unwatch();
        for (const [btn, st] of states) if (!st.pending && !st.verifyTimer) states.delete(btn);
      },
      diag() {
        let available = 0, exhausted = 0;
        try {
          lastCandidates.forEach((b) => { if (isAvailable(b)) available += 1; });
          states.forEach((st) => { if (st.exhausted) exhausted += 1; });
        } catch (_) { /* never throw */ }
        return {
          candidates: lastCandidates.length, available, exhausted,
          pausedUntil: pausedUntil > Date.now() ? pausedUntil : 0,
          watched: watched.length, ...stats,
        };
      },
    };
  })();

  function watchdogRelease() {
    log('watchdog', 'ad state lasted > ' + CONFIG.maxAdLoopMs + 'ms; treating as false positive');
    adCooldownUntil = Date.now() + CONFIG.watchdogCooldownMs;
    setTimeout(() => { if (started) evaluateAdState(); }, CONFIG.watchdogCooldownMs + 100);
    if (adShowing) { adShowing = false; stopAdLoop(); }
    restorePlayback();
  }

  function restorePlayback() {
    try {
      if (!saved) return;
      const video = saved.video && saved.video.isConnected ? saved.video : getVideo();
      if (video) video.muted = saved.muted;
    } catch (_) { /* never throw */ }
    saved = null;
  }

  function startAdLoop() {
    handleAd();
    if (!adTimer) adTimer = setInterval(handleAd, CONFIG.adTickMs);
    try {
      if (adObserver && player) adObserver.observe(player, { childList: true, subtree: true });
    } catch (_) { /* never throw */ }
  }

  function stopAdLoop() {
    if (adTimer) { clearInterval(adTimer); adTimer = null; }
    if (seekTimer) { clearTimeout(seekTimer); seekTimer = null; }
    adEndedAt = Date.now();
    if (adObserver) adObserver.disconnect();
  }

  // Called whenever the player's class attribute (or its ad DOM) may have changed.
  function evaluateAdState() {
    safe('evaluate', () => {
      ensureZone();
      const blocked = isDegraded() || Date.now() < adCooldownUntil;
      const showing = !blocked && detectAd().ad;
      if (showing && !adShowing) {            // not-showing -> showing: one new ad cycle
        adShowing = true;
        adSince = Date.now();
        ffSentThisCycle = false;
        countSkip();
        log('ad-start');
        send({ type: 'ad-state', active: true });
        send({ type: 'activity', kind: 'ad-detected' });
        startAdLoop();
        skipEngine.onAdStart();
      } else if (!showing && adShowing) {     // showing -> not-showing: give the video back
        adShowing = false;
        stopAdLoop();
        const wasPlaying = saved ? saved.wasPlaying : false;
        restorePlayback();
        skipEngine.onAdEnd();
        log('ad-end');
        send({ type: 'ad-state', active: false });
        send({ type: 'activity', kind: 'ad-ended' });
        if (wasPlaying) autoplay.afterAd();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Counter (batched)
  // ---------------------------------------------------------------------------
  function countSkip() {
    pendingCount += 1;
    if (!flushTimer) flushTimer = setTimeout(flushCounter, CONFIG.counterFlushMs);
  }

  function flushCounter() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!pendingCount) return;
    const n = pendingCount;
    pendingCount = 0;
    try {
      const key = CONFIG.storageKeys.counter;
      chrome.storage.local.get({ [key]: 0 })
        .then((res) => chrome.storage.local.set({ [key]: (Number(res[key]) || 0) + n }))
        .catch(() => {});
    } catch (_) { /* extension context invalidated (e.g. reloaded) */ }
  }

  // ---------------------------------------------------------------------------
  // Anti-adblock dialog
  // ---------------------------------------------------------------------------
  function handleEnforcement() {
    safe('enforcement', () => {
      const cfg = CONFIG.enforcement;
      const message = document.querySelector(cfg.messageSelector);
      if (!message) return;

      const dialog = message.closest(cfg.dialogSelector) || message;
      dialog.remove();
      document.querySelectorAll(cfg.backdropSelector).forEach((el) => el.remove());
      log('enforcement-removed');

      // Remove only inline scroll locks (overflow: hidden) that the dialog added.
      for (const sel of cfg.scrollLockTargets) {
        const el = document.querySelector(sel);
        if (!el) continue;
        for (const prop of cfg.scrollLockProps) {
          if (el.style.getPropertyValue(prop) === 'hidden') el.style.removeProperty(prop);
        }
      }

      autoplay.requestPlay('enforcement');
    });
  }

  // ---------------------------------------------------------------------------
  // Auto-play engine
  //  - runs once per navigation, event-driven (no polling), hard attempt cap
  //  - plain video.play() only: NotAllowedError ends the engine for that navigation;
  //    it never mutes, simulates clicks or otherwise bypasses the browser's autoplay policy
  //  - any trusted user input (click / key) cancels it: the user is in control
  // ---------------------------------------------------------------------------
  const autoplay = (() => {
    let token = 0;            // incremented per navigation; stale callbacks compare against it
    let attempts = 0;
    let nudges = 0;
    let done = true;
    let video = null;
    let timers = [];
    let stuckTimer = null;

    const clearTimers = () => { timers.forEach(clearTimeout); timers = []; };
    const clearStuck = () => { if (stuckTimer) { clearTimeout(stuckTimer); stuckTimer = null; } };

    function eligiblePage() {
      const p = location.pathname;
      if (!CONFIG.autoplayPathPrefixes.some((x) => p.startsWith(x))) return false;
      try { if (new URLSearchParams(location.search).get('autoplay') === '0') return false; } catch (_) { /* ignore */ }
      return true;
    }

    function canPlayNow(v) {
      return !!v && v.isConnected && v.paused && !v.ended && v.readyState >= 2 &&
        document.visibilityState === 'visible' && !adShowing && !isDegraded();
    }

    function attempt(myToken, reason) {
      if (myToken !== token || done || !prefs.autoplay) return;
      const v = getVideo() || video;
      if (!canPlayNow(v)) return;
      if (attempts >= CONFIG.autoplay.maxAttempts) { done = true; log('autoplay-gave-up'); return; }
      attempts += 1;
      log('autoplay-try', reason + '#' + attempts);
      let p;
      try { p = v.play(); } catch (_) { return; }
      if (p && typeof p.then === 'function') {
        p.then(() => { if (myToken === token) { done = true; log('autoplay-ok'); } })
          .catch((err) => {
            if (myToken !== token) return;
            if (err && err.name === 'NotAllowedError') {
              done = true; // browser policy says no: respect it, do not retry or work around
              log('autoplay-blocked-by-browser');
            } else if (err && err.name === 'AbortError') {
              // interrupted by a new load; the next canplay / retry timer handles it
            } else {
              log('autoplay-error', err && err.name);
            }
          });
      }
    }

    function scheduleAttempts(myToken, reason) {
      clearTimers();
      CONFIG.autoplay.retryDelaysMs.forEach((delay) => {
        timers.push(setTimeout(() => attempt(myToken, reason), delay));
      });
    }

    const onCanPlay = () => { if (!done) scheduleAttempts(token, 'canplay'); };
    const onWaiting = () => {
      clearStuck();
      const myToken = token;
      stuckTimer = setTimeout(() => {
        stuckTimer = null;
        if (myToken !== token) return;
        const v = getVideo() || video;
        if (!v || v.paused || v.ended || v.readyState >= 3 || adShowing || isDegraded()) return;
        if (nudges >= CONFIG.autoplay.maxNudges) return;
        nudges += 1;
        log('stuck-nudge', '#' + nudges);
        safe('nudge', () => { v.currentTime = v.currentTime; }); // re-seek in place: kicks a stalled buffer
      }, CONFIG.autoplay.stuckAfterMs);
    };
    // Already playing (e.g. YouTube started it): nothing left to do, and a later pause is the user's.
    const onPlaying = () => { clearStuck(); if (!done) { done = true; clearTimers(); } };
    const onTrustedInput = (e) => {
      if (!e.isTrusted || done) return;
      done = true; // the user took over for this navigation
      clearTimers();
      log('autoplay-cancelled-by-user');
    };

    function bindVideo(v) {
      if (video === v) return;
      unbindVideo();
      video = v;
      if (!v) return;
      v.addEventListener('canplay', onCanPlay);
      v.addEventListener('loadeddata', onCanPlay);
      v.addEventListener('waiting', onWaiting);
      v.addEventListener('stalled', onWaiting);
      v.addEventListener('playing', onPlaying);
    }

    function unbindVideo() {
      if (!video) return;
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('loadeddata', onCanPlay);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('stalled', onWaiting);
      video.removeEventListener('playing', onPlaying);
      video = null;
    }

    return {
      // New navigation / new player: reset counters and arm.
      arm() {
        token += 1;
        attempts = 0; nudges = 0;
        clearTimers(); clearStuck();
        done = !(prefs.autoplay && eligiblePage());
        bindVideo(getVideo());
        if (!done) scheduleAttempts(token, 'arm');
      },
      // After an ad we put the video back; if it was playing before and stalled paused, resume it once.
      afterAd() {
        const myToken = token;
        const t = setTimeout(() => {
          if (myToken !== token) return;
          const v = getVideo();
          if (canPlayNow(v)) {
            try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (_) { /* ignore */ }
            log('resume-after-ad');
          }
        }, 600);
        timers.push(t);
      },
      requestPlay(reason) {
        if (!prefs.autoplay) return;
        const v = getVideo() || document.querySelector('video');
        if (canPlayNow(v)) { try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (_) { /* ignore */ } log('play-after', reason); }
      },
      rebind() { bindVideo(getVideo()); },
      onTrustedInput,
      disarm() {
        token += 1; done = true;
        clearTimers(); clearStuck(); unbindVideo();
      },
    };
  })();

  // ---------------------------------------------------------------------------
  // Player / popup-host attachment (observers kept narrow, root observer is temporary)
  // ---------------------------------------------------------------------------
  function attachPlayer(found) {
    // The old player is gone or replaced: end any ad cycle that belonged to it.
    playerObserver.disconnect();
    parentObserver.disconnect();
    adZoneObserver.disconnect();
    zoneEl = null;
    skipEngine.reset(found ? 'player-attached' : 'player-lost');
    if (adShowing) {
      adShowing = false; stopAdLoop();
      send({ type: 'ad-state', active: false });
      send({ type: 'activity', kind: 'ad-ended' });
    }
    restorePlayback();
    listenPlayer(player, false);
    player = found;
    if (!player) return;
    try {
      playerObserver.observe(player, { attributes: true, attributeFilter: ['class'] });
      if (player.parentElement) parentObserver.observe(player.parentElement, { childList: true });
    } catch (_) { /* never throw */ }
    zoneEl = null;
    listenPlayer(player, true);
    ensureZone();
    log('player-attached', player.id || player.className);
    evaluateAdState();
    skipEngine.schedule();
    autoplay.arm();
  }

  // YouTube mounts (and sometimes replaces) the .video-ads container after the player itself:
  // (re)attach the zone observer lazily, cheaply, whenever the ad state is evaluated.
  function ensureZone() {
    try {
      if (!player || !adZoneObserver) return;
      if (zoneEl && zoneEl.isConnected && player.contains(zoneEl)) return;
      adZoneObserver.disconnect();
      zoneEl = player.querySelector(CONFIG.player.adZoneSelector);
      if (zoneEl) { adZoneObserver.observe(zoneEl, { childList: true, subtree: true }); log('ad-zone-attached'); }
    } catch (_) { zoneEl = null; }
  }

  function attachPopupHost(found) {
    popupObserver.disconnect();
    popupHost = found;
    if (!popupHost) return;
    try { popupObserver.observe(popupHost, { childList: true, subtree: true }); } catch (_) { /* never throw */ }
  }

  function check() {
    checkTimer = null;
    if (!started || isDegraded()) return;
    safe('check', () => {
      injectStyle(); // re-add if YouTube dropped it
      const found = findPlayer();
      if (found !== player) attachPlayer(found);
      else if (player) autoplay.rebind();   // <video> element can be swapped inside the same player
      const host = document.querySelector(CONFIG.enforcement.popupHostSelector);
      if (host !== popupHost) attachPopupHost(host);
      handleEnforcement();

      // Expected elements missing -> keep the (temporary) root observer alive as a fallback;
      // once both are found it is no longer needed.
      if (!player || !popupHost) {
        if (!rootObserver) armRootObserver();
      } else if (rootObserver) {
        rootObserver.disconnect(); rootObserver = null;
      }
    });
  }

  function scheduleCheck() {
    if (checkTimer) return;
    checkTimer = setTimeout(check, CONFIG.checkThrottleMs);
  }

  function armRootObserver() {
    rootObserver = new MutationObserver(scheduleCheck);
    rootObserver.observe(document.documentElement, { childList: true, subtree: true });
  }

  function onNavigate() {
    // A soft navigation: re-check right away (cheap) and re-arm autoplay for the new video.
    scheduleCheck();
    skipEngine.reset('navigate');
    skipEngine.schedule();
    if (player) autoplay.arm();
  }

  // ---------------------------------------------------------------------------
  // Enable / disable (applied live from storage)
  // ---------------------------------------------------------------------------
  function start() {
    if (started || !document.documentElement) return;
    started = true;
    playerObserver = new MutationObserver(evaluateAdState);
    parentObserver = new MutationObserver(scheduleCheck);
    adZoneObserver = new MutationObserver(() => {
      skipEngine.schedule();               // a skip button may have mounted (coalesced inside the engine)
      if (zoneTimer) return;               // coalesce bursts of ad-DOM mutations
      zoneTimer = setTimeout(() => { zoneTimer = null; evaluateAdState(); }, 16);
    });
    popupObserver = new MutationObserver(handleEnforcement);
    adObserver = new MutationObserver(() => { skipEngine.schedule(); evaluateAdState(); });
    armRootObserver();
    CONFIG.navigationEvents.forEach((ev) => document.addEventListener(ev, onNavigate));
    document.addEventListener('pointerdown', autoplay.onTrustedInput, true);
    document.addEventListener('keydown', autoplay.onTrustedInput, true);
    ['click', 'auxclick', 'contextmenu', 'keydown'].forEach((ev) => document.addEventListener(ev, onLinkClick, true));
    check();
  }

  function stop() {
    if (!started) return;
    started = false;
    if (checkTimer) { clearTimeout(checkTimer); checkTimer = null; }
    if (zoneTimer) { clearTimeout(zoneTimer); zoneTimer = null; }
    [rootObserver, playerObserver, parentObserver, adZoneObserver, popupObserver, adObserver].forEach((o) => o && o.disconnect());
    rootObserver = null;
    zoneEl = null;
    CONFIG.navigationEvents.forEach((ev) => document.removeEventListener(ev, onNavigate));
    document.removeEventListener('pointerdown', autoplay.onTrustedInput, true);
    document.removeEventListener('keydown', autoplay.onTrustedInput, true);
    ['click', 'auxclick', 'contextmenu', 'keydown'].forEach((ev) => document.removeEventListener(ev, onLinkClick, true));
    if (adShowing) {
      send({ type: 'ad-state', active: false });
      send({ type: 'activity', kind: 'ad-ended' });
    }
    adShowing = false;
    stopAdLoop();
    skipEngine.reset();
    restorePlayback();
    autoplay.disarm();
    listenPlayer(player, false);
    player = null;
    popupHost = null;
    removeStyle();
    flushCounter();
  }

  // Tell the background worker about a genuine, trusted click on an ordinary link so that
  // the redirect guard never treats the resulting tab as an ad popup.
  // Any trusted click / middle-click / context-menu / Enter outside the ad UI counts as user intent
  // (covers new-tab links, share-dialog popups, "open in new tab" from the context menu).
  let lastIntentSent = 0;
  function onLinkClick(e) {
    if (!e.isTrusted) return;
    if (e.type === 'keydown' && e.key !== 'Enter') return;
    const t = e.target;
    if (adShowing && player && t && player.contains && player.contains(t)) return; // clicks on the ad itself are not intent
    const now = Date.now();
    if (now - lastIntentSent < 300) return;
    lastIntentSent = now;
    send({ type: 'user-link' });
  }

  // Hand the master switch to prune.js, which runs in the page's world without chrome.storage.
  function publishPruneFlag() {
    const v = prefs.enabled ? 'on' : 'off';
    try { document.documentElement.setAttribute(CONFIG.pruneAttr, v); } catch (_) { /* never throw */ }
    try { localStorage.setItem(CONFIG.pruneKey, v); } catch (_) { /* storage blocked */ }
  }

  function apply() {
    publishPruneFlag();
    if (prefs.enabled) start(); else stop();
  }

  // ---------------------------------------------------------------------------
  // Boot: preferences from storage, live updates, diagnostics endpoint
  // ---------------------------------------------------------------------------
  try {
    const K = CONFIG.storageKeys;
    chrome.storage.local.get({
      [K.enabled]: true, [K.autoplay]: true, [K.redirectGuard]: true, [K.autoSkip]: true, [K.fastForward]: true,
    })
      .then((res) => {
        prefs.enabled = res[K.enabled] !== false;
        prefs.autoplay = res[K.autoplay] !== false;
        prefs.redirectGuard = res[K.redirectGuard] !== false;
        prefs.autoSkip = res[K.autoSkip] !== false;
        prefs.fastForward = res[K.fastForward] !== false;
        apply();
      })
      .catch(() => apply());
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes[K.autoplay]) prefs.autoplay = changes[K.autoplay].newValue !== false;
      if (changes[K.redirectGuard]) prefs.redirectGuard = changes[K.redirectGuard].newValue !== false;
      if (changes[K.autoSkip]) {
        prefs.autoSkip = changes[K.autoSkip].newValue !== false;
        safe('pref-autoskip', () => { if (prefs.autoSkip) skipEngine.schedule(); else skipEngine.reset('auto-skip off'); });
      }
      if (changes[K.fastForward]) {
        prefs.fastForward = changes[K.fastForward].newValue !== false;
        // Turned off mid-ad: hand the user's mute / speed back right away.
        if (!prefs.fastForward) restorePlayback();
      }
      if (changes[K.enabled]) { prefs.enabled = changes[K.enabled].newValue !== false; apply(); }
    });
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg && msg.type === 'get-diag') {
        sendResponse({
          url: location.pathname,
          started, adShowing, degraded: isDegraded(), player: !!player,
          autoSkip: prefs.autoSkip, fastForward: prefs.fastForward, skip: skipEngine.diag(),
          errors: errorStamps.length, log: diag.slice(-CONFIG.diagMax),
        });
      }
    });
  } catch (_) { /* extension context invalidated */ }

  // Don't lose batched counts when the tab goes away.
  window.addEventListener('pagehide', flushCounter);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushCounter();
  });
})();
