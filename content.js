// content.js — ad detection (multi-signal), safe fast-forward, display-ad hiding,
// anti-adblock dialog cleanup, auto-play engine, diagnostics.
// Design rules: never throw into the page, never leave the video muted/16x, every observer is
// narrow and is disconnected when it is not needed.
(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // CONFIG — every selector, class name and tunable value lives here.
  // When YouTube changes its markup, this is the only place to edit.
  // ---------------------------------------------------------------------------
  const CONFIG = {
    storageKeys: { enabled: 'enabled', counter: 'counter', autoplay: 'autoplay', redirectGuard: 'redirectGuard' },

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

    skipButtonSelectors: [
      '.ytp-skip-ad-button',
      '.ytp-ad-skip-button-modern',
      '.ytp-ad-skip-button',
      '.ytp-ad-overlay-close-button', // banner / overlay ads
    ],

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
    adPlaybackRate: 16,        // Chrome's maximum
    fallbackPlaybackRate: 1,   // used if the "saved" rate looks like our own ad rate
    adTickMs: 200,             // re-assert ad handling while an ad is showing
    maxAdLoopMs: 60000,        // watchdog: an "ad" that lasts longer than this is treated as a false positive
    watchdogCooldownMs: 15000, // after the watchdog fires, leave the player alone this long
    checkThrottleMs: 250,      // throttle for observer work
    counterFlushMs: 2000,      // batch counter writes
    seekEpsilonSec: 0.05,
    seekGraceMs: 150,          // no seeking in the first moments of an ad cycle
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
  const prefs = { enabled: true, autoplay: true, redirectGuard: true };
  let started = false;
  let rootObserver = null;      // only alive while the player or popup host has not been found yet
  let playerObserver = null;    // #movie_player class attribute only
  let parentObserver = null;    // direct children of the player's parent (detects player replacement)
  let popupObserver = null;     // direct children of ytd-popup-container (anti-adblock dialog)
  let adObserver = null;        // only active during an ad: catches skip buttons as they mount
  let adZoneObserver = null;    // the small .video-ads subtree: catches ad DOM mounting even if class markers change
  let zoneTimer = null;
  let player = null;
  let popupHost = null;
  let adShowing = false;
  let adSince = 0;
  let adCooldownUntil = 0;
  let adTimer = null;
  let checkTimer = null;
  let saved = null;             // { video, muted, rate, wasPlaying }
  let pendingCount = 0;
  let flushTimer = null;
  let degradedUntil = 0;
  let errorStamps = [];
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
        setTimeout(() => { if (started) { scheduleCheck(); evaluateAdState(); } }, CONFIG.degradedCooldownMs + 100);
      }
      return undefined;
    }
  }

  function enterDegraded() {
    try {
      if (adShowing) { adShowing = false; stopAdLoop(); }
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
  // Ad fast-forward
  // ---------------------------------------------------------------------------
  function clickSkipButtons() {
    safe('skip', () => {
      if (!player) return;
      for (const selector of CONFIG.skipButtonSelectors) {
        player.querySelectorAll(selector).forEach((btn) => btn.click());
      }
    });
  }

  // Runs on ad start and then every adTickMs while the ad is showing.
  function fastForwardAd() {
    safe('ffwd', () => {
      // Re-verify on every tick: if the signals vanished we must give the video back immediately.
      if (!detectAd().ad) { evaluateAdState(); return; }
      if (Date.now() - adSince > CONFIG.maxAdLoopMs) { watchdogRelease(); return; }

      const video = getVideo();
      if (video) {
        // Save the user's values only once per ad cycle, so a second ad in a pod
        // can't overwrite them with our own muted / 16x values.
        if (!saved) saved = { video, muted: video.muted, rate: video.playbackRate, wasPlaying: !video.paused };

        video.muted = true;
        if (video.playbackRate !== CONFIG.adPlaybackRate) video.playbackRate = CONFIG.adPlaybackRate;

        // Seeking is only safe once the duration is a real, finite number (live streams report Infinity).
        // Skip the very first tick (the <video> may still hold real content while the ad source swaps in)
        // and anything too long to be an ad.
        const d = video.duration;
        if (Date.now() - adSince >= CONFIG.seekGraceMs && video.readyState >= 1 &&
            Number.isFinite(d) && d > 0 && d <= CONFIG.maxAdDurationSec &&
            video.currentTime < d - CONFIG.seekEpsilonSec) {
          video.currentTime = d;
        }
      }
      clickSkipButtons();
    });
  }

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
      if (video) {
        video.muted = saved.muted;
        video.playbackRate = saved.rate === CONFIG.adPlaybackRate
          ? CONFIG.fallbackPlaybackRate
          : saved.rate;
      }
    } catch (_) { /* never throw */ }
    saved = null;
  }

  function startAdLoop() {
    fastForwardAd();
    if (!adTimer) adTimer = setInterval(fastForwardAd, CONFIG.adTickMs);
    try {
      if (adObserver && player) adObserver.observe(player, { childList: true, subtree: true });
    } catch (_) { /* never throw */ }
  }

  function stopAdLoop() {
    if (adTimer) { clearInterval(adTimer); adTimer = null; }
    if (adObserver) adObserver.disconnect();
  }

  // Called whenever the player's class attribute (or its ad DOM) may have changed.
  function evaluateAdState() {
    safe('evaluate', () => {
      const blocked = isDegraded() || Date.now() < adCooldownUntil;
      const showing = !blocked && detectAd().ad;
      if (showing && !adShowing) {            // not-showing -> showing: one new ad cycle
        adShowing = true;
        adSince = Date.now();
        countSkip();
        log('ad-start');
        send({ type: 'ad-state', active: true });
        startAdLoop();
      } else if (!showing && adShowing) {     // showing -> not-showing: give the video back
        adShowing = false;
        stopAdLoop();
        const wasPlaying = saved ? saved.wasPlaying : false;
        restorePlayback();
        log('ad-end');
        send({ type: 'ad-state', active: false });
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
    if (adShowing) { adShowing = false; stopAdLoop(); send({ type: 'ad-state', active: false }); }
    restorePlayback();
    player = found;
    if (!player) return;
    try {
      playerObserver.observe(player, { attributes: true, attributeFilter: ['class'] });
      if (player.parentElement) parentObserver.observe(player.parentElement, { childList: true });
      const zone = player.querySelector(CONFIG.player.adZoneSelector);
      if (zone) adZoneObserver.observe(zone, { childList: true, subtree: true });
      else log('ad-zone-missing', 'weak-signal fallback unavailable; class signal still works');
    } catch (_) { /* never throw */ }
    log('player-attached', player.id || player.className);
    evaluateAdState();
    autoplay.arm();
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
      if (zoneTimer) return;               // coalesce bursts of ad-DOM mutations
      zoneTimer = setTimeout(() => { zoneTimer = null; evaluateAdState(); }, 100);
    });
    popupObserver = new MutationObserver(handleEnforcement);
    adObserver = new MutationObserver(() => { clickSkipButtons(); evaluateAdState(); });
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
    CONFIG.navigationEvents.forEach((ev) => document.removeEventListener(ev, onNavigate));
    document.removeEventListener('pointerdown', autoplay.onTrustedInput, true);
    document.removeEventListener('keydown', autoplay.onTrustedInput, true);
    ['click', 'auxclick', 'contextmenu', 'keydown'].forEach((ev) => document.removeEventListener(ev, onLinkClick, true));
    if (adShowing) send({ type: 'ad-state', active: false });
    adShowing = false;
    stopAdLoop();
    restorePlayback();
    autoplay.disarm();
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

  function apply() {
    if (prefs.enabled) start(); else stop();
  }

  // ---------------------------------------------------------------------------
  // Boot: preferences from storage, live updates, diagnostics endpoint
  // ---------------------------------------------------------------------------
  try {
    const K = CONFIG.storageKeys;
    chrome.storage.local.get({ [K.enabled]: true, [K.autoplay]: true, [K.redirectGuard]: true })
      .then((res) => {
        prefs.enabled = res[K.enabled] !== false;
        prefs.autoplay = res[K.autoplay] !== false;
        prefs.redirectGuard = res[K.redirectGuard] !== false;
        apply();
      })
      .catch(() => apply());
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes[K.autoplay]) prefs.autoplay = changes[K.autoplay].newValue !== false;
      if (changes[K.redirectGuard]) prefs.redirectGuard = changes[K.redirectGuard].newValue !== false;
      if (changes[K.enabled]) { prefs.enabled = changes[K.enabled].newValue !== false; apply(); }
    });
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg && msg.type === 'get-diag') {
        sendResponse({
          url: location.pathname,
          started, adShowing, degraded: isDegraded(), player: !!player,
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
