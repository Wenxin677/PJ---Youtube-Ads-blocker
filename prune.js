// prune.js — MAIN world, document_start. Removes the ad fields from YouTube's player responses so
// ads are never scheduled. content.js (instant skip) is the fallback for anything that gets through.
// Rules: never throw into the page, only touch objects that are player responses, only delete ad keys.
// There is no chrome.* API here: the enabled toggle arrives from content.js as an <html> attribute,
// with a localStorage copy for the moment before that attribute is set.
(() => {
  'use strict';

  const AD_KEYS = ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams'];
  const FLAG_ATTR = 'data-ytas-prune';
  const FLAG_KEY = 'ytas-prune';
  const LENGTHS_ATTR = 'data-ytas-len';   // content durations (seconds), read by content.js
  const MAX_LENGTHS = 10;

  function enabled() {
    try {
      const attr = document.documentElement && document.documentElement.getAttribute(FLAG_ATTR);
      if (attr) return attr !== 'off';
      return localStorage.getItem(FLAG_KEY) !== 'off';
    } catch (_) {
      return true; // storage blocked (sandboxed frame): default is on
    }
  }

  const isObject = (o) => !!o && typeof o === 'object';
  const isPlayerResponse = (o) => isObject(o) && !!(o.playabilityStatus || o.videoDetails || o.streamingData);

  // Tell content.js how long the real video is, so it never seeks media of that length.
  function noteLength(o) {
    const n = Number(o.videoDetails && o.videoDetails.lengthSeconds);
    const root = document.documentElement;
    if (!(n > 0) || !root) return;
    const list = (root.getAttribute(LENGTHS_ATTR) || '').split(',').filter((x) => x && Number(x) !== n);
    list.push(n);
    root.setAttribute(LENGTHS_ATTR, list.slice(-MAX_LENGTHS).join(','));
  }

  function pruneOne(o) {
    if (!isPlayerResponse(o)) return;
    noteLength(o);
    if (!enabled()) return;
    for (const k of AD_KEYS) if (k in o) delete o[k];
  }

  // Accepts a player response, a wrapper with .playerResponse, or an array of those.
  function prune(data) {
    try {
      if (!isObject(data)) return data;
      for (const item of Array.isArray(data) ? data : [data]) {
        if (!isObject(item)) continue;
        pruneOne(item);
        pruneOne(item.playerResponse);
      }
    } catch (_) { /* never throw into the page */ }
    return data;
  }

  // 1. First page load: the inline script assigns window.ytInitialPlayerResponse.
  try {
    let initial = window.ytInitialPlayerResponse;
    prune(initial);
    Object.defineProperty(window, 'ytInitialPlayerResponse', {
      configurable: true,
      enumerable: true,
      get() { return initial; },
      set(v) { initial = prune(v); },
    });
  } catch (_) { /* property locked by someone else */ }

  // 2. SPA navigations: youtubei/v1/player responses, read as text + JSON.parse ...
  try {
    const parse = JSON.parse;
    JSON.parse = function (...args) { return prune(Reflect.apply(parse, this, args)); };
  } catch (_) { /* never throw */ }

  // 3. ... or through fetch().json(), which does not go through JSON.parse.
  try {
    const json = Response.prototype.json;
    Response.prototype.json = function (...args) { return Reflect.apply(json, this, args).then(prune); };
  } catch (_) { /* never throw */ }
})();
