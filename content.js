// content.js — DOM observation, fast auto-skip, display-ad hiding, anti-adblock dialog cleanup.
(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // CONFIG — every selector, class name and tunable value lives here.
  // When YouTube changes its markup, this is the only place to edit.
  // ---------------------------------------------------------------------------
  const CONFIG = {
    storageKeys: { enabled: 'enabled', counter: 'counter' },

    player: {
      selector: '#movie_player',
      videoSelector: 'video.html5-main-video, video',
      // An ad is playing ONLY if the player carries one of these classes.
      // (.video-ads / .ytp-ad-module exist in the DOM even with no ad, so they are NOT used.)
      adClasses: ['ad-showing', 'ad-interrupting'],
    },

    skipButtonSelectors: [
      '.ytp-skip-ad-button',
      '.ytp-ad-skip-button-modern',
      '.ytp-ad-skip-button',
      '.ytp-ad-skip-button-container button',
      '.ytp-skip-ad button',
    ],

    // Display ads hidden through one injected <style>.
    hiddenSelectors: [
      'ytd-action-companion-ad-renderer',
      '#player-ads',
      'ytd-ad-slot-renderer',
      'ytd-promoted-sparkles-web-renderer',
      'ytd-in-feed-ad-layout-renderer',
      'ytd-banner-promo-renderer',
      'ytd-statement-banner-renderer',
      '.ytp-ad-overlay-container',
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
      scrollLockTargets: ['html', 'body'],
      scrollLockProps: ['overflow', 'overflow-x', 'overflow-y'],
    },

    navigationEvent: 'yt-navigate-finish',

    // Tunables
    adPlaybackRate: 16,        // Chrome's maximum
    fallbackPlaybackRate: 1,   // used if the "saved" rate looks like our own ad rate
    skipGraceMs: 150,          // wait this long for a skip click to work before seeking
    adTickMs: 100,             // re-assert ad handling while an ad is showing
    checkThrottleMs: 250,      // throttle for root-observer work
    counterFlushMs: 2000,      // batch counter writes
    seekEpsilonSec: 0.05,
  };

  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  let started = false;
  let rootObserver = null;    // watches the document for the player appearing / being replaced / dialogs
  let playerObserver = null;  // narrow: #movie_player class attribute only
  let adObserver = null;      // only active during an ad: catches skip buttons as they mount
  let player = null;
  let adShowing = false;
  let adTimer = null;
  let checkTimer = null;
  let firstSkipClickAt = 0;   // when we first clicked a skip button during the current ad
  let saved = null;           // { video, muted, rate } — saved once per ad cycle
  let pendingCount = 0;
  let flushTimer = null;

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

  function isAdState() {
    return !!(player && player.isConnected &&
      CONFIG.player.adClasses.some((cls) => player.classList.contains(cls)));
  }

  // ---------------------------------------------------------------------------
  // Display-ad CSS
  // ---------------------------------------------------------------------------
  function injectStyle() {
    try {
      if (document.getElementById(CONFIG.styleId)) return;
      const style = document.createElement('style');
      style.id = CONFIG.styleId;
      style.textContent = CONFIG.hiddenSelectors.join(',\n') + ' { display: none !important; }';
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
  // YouTube's newer skip button can ignore a bare .click(); send the full pointer sequence too.
  function realClick(el) {
    try {
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
        el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, composed: true, view: window }));
      }
      el.click();
    } catch (_) { /* never throw */ }
  }

  // Returns true if at least one skip button was clicked.
  function clickSkipButtons() {
    let clicked = false;
    try {
      if (!player) return false;
      for (const selector of CONFIG.skipButtonSelectors) {
        player.querySelectorAll(selector).forEach((btn) => { realClick(btn); clicked = true; });
      }
    } catch (_) { /* never throw */ }
    return clicked;
  }

  // Runs on ad start and then every adTickMs while the ad is showing.
  function fastForwardAd() {
    try {
      const video = getVideo();
      if (video) {
        // Save the user's values only once per ad cycle, so a second ad in a pod
        // can't overwrite them with our own muted / 16x values.
        if (!saved) saved = { video, muted: video.muted, rate: video.playbackRate };

        video.muted = true;
        if (video.playbackRate !== CONFIG.adPlaybackRate) video.playbackRate = CONFIG.adPlaybackRate;

        // Prefer the skip button, but never rely on it alone: if the ad is still showing
        // shortly after we clicked, fall through and seek to the end as well.
        if (clickSkipButtons()) {
          if (!firstSkipClickAt) firstSkipClickAt = Date.now();
          if (Date.now() - firstSkipClickAt < CONFIG.skipGraceMs) return;
        }

        // Seeking is only safe once the duration is a real, finite number.
        const d = video.duration;
        if (Number.isFinite(d) && d > 0 && video.currentTime < d - CONFIG.seekEpsilonSec) {
          video.currentTime = d;
        } else if (video.paused || video.ended) {
          // Ad is already at its end but still showing: nudge playback along.
          const p = video.play();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        }
        return;
      }
      clickSkipButtons();
    } catch (_) { /* never throw */ }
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

  // Called whenever the player's class attribute may have changed.
  function evaluateAdState() {
    const showing = isAdState();
    if (showing && !adShowing) {            // not-showing -> showing: one new ad cycle
      adShowing = true;
      firstSkipClickAt = 0;
      countSkip();
      startAdLoop();
    } else if (!showing && adShowing) {     // showing -> not-showing: give the video back
      adShowing = false;
      stopAdLoop();
      restorePlayback();
    }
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
    try {
      const cfg = CONFIG.enforcement;
      const message = document.querySelector(cfg.messageSelector);
      if (!message) return;

      const dialog = message.closest(cfg.dialogSelector) || message;
      dialog.remove();
      document.querySelectorAll(cfg.backdropSelector).forEach((el) => el.remove());

      // Remove only inline scroll locks (overflow: hidden) that the dialog added.
      for (const sel of cfg.scrollLockTargets) {
        const el = document.querySelector(sel);
        if (!el) continue;
        for (const prop of cfg.scrollLockProps) {
          if (el.style.getPropertyValue(prop) === 'hidden') el.style.removeProperty(prop);
        }
      }

      const video = getVideo() || document.querySelector('video');
      if (video && video.paused) {
        const p = video.play();
        if (p && typeof p.catch === 'function') p.catch(() => {}); // autoplay policy may reject
      }
    } catch (_) { /* never throw */ }
  }

  // ---------------------------------------------------------------------------
  // Player detection (root observer work, throttled)
  // ---------------------------------------------------------------------------
  function attachPlayer(found) {
    // The old player is gone or replaced: end any ad cycle that belonged to it.
    playerObserver.disconnect();
    if (adShowing) { adShowing = false; stopAdLoop(); }
    player = found;
    restorePlayback();
    if (!player) return;
    try {
      playerObserver.observe(player, { attributes: true, attributeFilter: ['class'] });
    } catch (_) { /* never throw */ }
    evaluateAdState();
  }

  function check() {
    checkTimer = null;
    if (!started) return;
    try {
      injectStyle(); // re-add if YouTube dropped it
      const found = document.querySelector(CONFIG.player.selector);
      if (found !== player) attachPlayer(found);
      handleEnforcement();
    } catch (_) { /* never throw */ }
  }

  function scheduleCheck() {
    if (checkTimer) return;
    checkTimer = setTimeout(check, CONFIG.checkThrottleMs);
  }

  // ---------------------------------------------------------------------------
  // Enable / disable (applied live from storage)
  // ---------------------------------------------------------------------------
  function start() {
    if (started || !document.documentElement) return;
    started = true;
    playerObserver = new MutationObserver(evaluateAdState);
    adObserver = new MutationObserver(clickSkipButtons);
    rootObserver = new MutationObserver(scheduleCheck);
    rootObserver.observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener(CONFIG.navigationEvent, scheduleCheck);
    check();
  }

  function stop() {
    if (!started) return;
    started = false;
    if (checkTimer) { clearTimeout(checkTimer); checkTimer = null; }
    if (rootObserver) rootObserver.disconnect();
    if (playerObserver) playerObserver.disconnect();
    document.removeEventListener(CONFIG.navigationEvent, scheduleCheck);
    adShowing = false;
    stopAdLoop();
    restorePlayback();
    player = null;
    removeStyle();
    flushCounter();
  }

  function apply(enabled) {
    if (enabled) start(); else stop();
  }

  try {
    const key = CONFIG.storageKeys.enabled;
    chrome.storage.local.get({ [key]: true })
      .then((res) => apply(res[key] !== false))
      .catch(() => apply(true));
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[key]) apply(changes[key].newValue !== false);
    });
  } catch (_) { /* extension context invalidated */ }

  // Don't lose batched counts when the tab goes away.
  window.addEventListener('pagehide', flushCounter);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushCounter();
  });
})();
