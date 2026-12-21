// background.js — MV3 service worker.
// Keeps NO state in variables (the worker is shut down when idle): preferences live in
// chrome.storage.local, short-lived per-tab facts in chrome.storage.session.
// All listeners are registered synchronously at top level so the worker wakes for them.

const RULESET_ID = 'youtube_ad_rules';
const DEFAULTS = {
  enabled: true, autoplay: true, redirectGuard: true,
  autoSkip: true,        // click a verified, visible, enabled Skip Ad button
  fastForward: true,     // mute + 16x + seek-to-end for ads
  counter: 0,            // ads detected
  skipped: 0,            // verified Skip Ad button clicks
  fastForwarded: 0,      // ads that were fast-forwarded
  blockedTabs: 0,        // ad popup tabs closed
};
const STAT_KEYS = ['counter', 'skipped', 'fastForwarded', 'blockedTabs'];
const ACTIVITY_MAX = 12;
// Activity kinds the content script may report -> the stat (if any) each one increments.
const ACTIVITY_KINDS = {
  'ad-detected': null, 'skip-detected': null, 'skipped': 'skipped', 'skip-failed': null,
  'fast-forwarded': 'fastForwarded', 'ad-ended': null, 'tab-closed': null,
};

const AD_RECENT_MS = 6000;        // an ad that ended this recently still counts as "ad active"
const USER_LINK_MS = 2500;        // a trusted link click this close to a tab opening => user intent
const CANDIDATE_TTL_MS = 15000;   // how long a freshly opened tab is evaluated before we give up
const MAX_CLOSES_PER_MIN = 6;     // safety valve against any runaway closing
const LOG_MAX = 30;
const AD_ACTIVE_MAX_MS = 120000;  // an 'ad active' flag older than this is stale (content script died mid-ad)
const SETTLE_MS = 400;            // let a just-sent user-intent message land before using the timing heuristic

// Serialises storage read-modify-write sequences (the worker may handle events concurrently).
let lockChain = Promise.resolve();
function withLock(fn) {
  const run = lockChain.then(fn, fn);
  lockChain = run.catch(() => {});
  return run;
}

// Hosts that are never ad popups, whatever else is true.
const SAFE_HOST = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be|accounts\.google\.com|google\.com)$/i;
// URLs that are unambiguous ad click-throughs.
const AD_HOST = /(^|\.)(doubleclick\.net|googleadservices\.com|googlesyndication\.com|2mdn\.net|adservice\.google\.[a-z.]+)$/i;
const AD_PATH = /(\/pagead\/(aclk|adview|conversion)|\/aclk\?|\/pcs\/click|\/ads\/(click|redirect))/i;

// ---------------------------------------------------------------------------
// Ruleset sync
// ---------------------------------------------------------------------------
async function syncRuleset(enabled) {
  try {
    await chrome.declarativeNetRequest.updateEnabledRulesets(
      enabled ? { enableRulesetIds: [RULESET_ID] } : { disableRulesetIds: [RULESET_ID] }
    );
  } catch (err) {
    console.warn('[YT Ad Skipper] Could not update ruleset:', err);
  }
}

// Only fill in missing keys so an update never resets the user's counter/toggles.
chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  const missing = {};
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (stored[key] === undefined) missing[key] = value;
  }
  if (Object.keys(missing).length) await chrome.storage.local.set(missing);
  await syncRuleset(stored.enabled !== false);
  await markSessionStart();
});

chrome.runtime.onStartup.addListener(async () => {
  const { enabled } = await chrome.storage.local.get({ enabled: DEFAULTS.enabled });
  await syncRuleset(enabled !== false);
  await markSessionStart();
});

// "This session" statistics = current value minus this snapshot (taken when the browser starts
// or the extension is installed / updated / reloaded). Nothing is estimated.
function markSessionStart() {
  return withLock(async () => {
    const cur = await chrome.storage.local.get(STAT_KEYS);
    const sessionBase = {};
    for (const k of STAT_KEYS) sessionBase[k] = Number(cur[k]) || 0;
    await chrome.storage.local.set({ sessionBase });
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.enabled) syncRuleset(changes.enabled.newValue !== false);
});

// ---------------------------------------------------------------------------
// Redirect guard — pure decision logic (exported for tests via globalThis.__ytas)
// ---------------------------------------------------------------------------
function hostOf(url) {
  try { return new URL(url).hostname; } catch (_) { return ''; }
}

function isAdUrl(url) {
  const host = hostOf(url);
  if (!host) return false;
  if (AD_HOST.test(host)) return true;
  // Path patterns only count on Google ad infrastructure, never on arbitrary sites.
  let path = '';
  try { path = new URL(url).pathname + new URL(url).search; } catch (_) { return false; }
  return /(^|\.)google\.[a-z.]+$/i.test(host) && AD_PATH.test(path);
}

// Returns 'close' | 'wait' | 'keep'.
function decide({ url, createdAt, now, openerState }) {
  if (!url || url === 'about:blank' || url.startsWith('chrome://newtab')) return 'wait';
  if (!/^https?:/i.test(url)) return 'keep';
  const host = hostOf(url);
  if (!host) return 'keep';
  if (isAdUrl(url)) return 'close';                       // unambiguous ad click-through
  if (SAFE_HOST.test(host)) return 'keep';                // YouTube / Google pages are never closed by timing
  const s = openerState || {};
  const userLinkNear = s.linkAt && Math.abs(createdAt - s.linkAt) <= USER_LINK_MS;
  const adRecent = (s.adActive && s.adAt && now - s.adAt <= AD_ACTIVE_MAX_MS) ||
    (s.adEnd && now - s.adEnd <= AD_RECENT_MS);
  if (adRecent && !userLinkNear) return 'close';          // opened by the page while an ad was playing
  return 'keep';
}
globalThis.__ytas = { decide, isAdUrl, hostOf };

// ---------------------------------------------------------------------------
// Per-tab facts (session storage) and candidates
// ---------------------------------------------------------------------------
async function getTabState(tabId) {
  const key = 't' + tabId;
  const r = await chrome.storage.session.get(key);
  return r[key] || {};
}
function patchTabState(tabId, patch) {
  return withLock(async () => {
    const key = 't' + tabId;
    const cur = await getTabState(tabId);
    await chrome.storage.session.set({ [key]: { ...cur, ...patch } });
  });
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId === undefined || !msg) return;
  if (msg.type === 'ad-state') {
    patchTabState(tabId, msg.active ? { adActive: true, adAt: Date.now() } : { adActive: false, adEnd: Date.now() });
  } else if (msg.type === 'user-link') {
    patchTabState(tabId, { linkAt: Date.now() });
  } else if (msg.type === 'activity') {
    recordActivity(msg.kind).catch(() => {});
  } else if (msg.type === 'trusted-click') {
    // Only the top frame of a YouTube tab, only coordinates, only while an ad is active.
    if (sender.frameId !== 0 || !/^https:\/\/([^/]*\.)?youtube\.com\//i.test(sender.url || '')) return;
    trustedClick(tabId, Number(msg.x), Number(msg.y)).catch(() => {});
  }
});

// Real (isTrusted) left click through the debugger protocol. YouTube ignores synthetic clicks on some
// Skip buttons. Attach -> click -> detach immediately (Chrome shows its "debugging" bar only meanwhile).
const trustedStamps = [];
const trustedBusy = new Set();
async function trustedClick(tabId, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 10000 || y > 10000) return;
  const now = Date.now();
  while (trustedStamps.length && now - trustedStamps[0] > 60000) trustedStamps.shift();
  if (trustedStamps.length >= 12 || trustedBusy.has(tabId)) return;
  const prefs = await chrome.storage.local.get({ enabled: true, autoSkip: true });
  const st = await getTabState(tabId);
  if (!prefs.enabled || !prefs.autoSkip || !st.adActive) return;
  trustedStamps.push(now);
  trustedBusy.add(tabId);
  const target = { tabId };
  let attached = false;
  try {
    await chrome.debugger.attach(target, '1.3');
    attached = true;
    const ev = (type, extra) => chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent',
      Object.assign({ type, x, y, button: 'left', clickCount: 1 }, extra));
    await ev('mouseMoved', { button: 'none', clickCount: 0 });
    await ev('mousePressed', { buttons: 1 });
    await ev('mouseReleased', { buttons: 0 });
  } finally {
    if (attached) { try { await chrome.debugger.detach(target); } catch (_) { /* already detached */ } }
    trustedBusy.delete(tabId);
  }
}

// Append to the capped activity feed and bump the matching statistic, atomically (one lock) so
// concurrent tabs never lose an update. Unknown kinds are ignored.
function recordActivity(kind) {
  if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(ACTIVITY_KINDS, kind)) return Promise.resolve();
  return withLock(async () => {
    const stat = ACTIVITY_KINDS[kind];
    const cur = await chrome.storage.local.get(['activity', ...(stat ? [stat] : [])]);
    const activity = Array.isArray(cur.activity) ? cur.activity : [];
    activity.push({ t: Date.now(), kind });
    const patch = { activity: activity.slice(-ACTIVITY_MAX) };
    if (stat) patch[stat] = (Number(cur[stat]) || 0) + 1;
    await chrome.storage.local.set(patch);
  });
}

async function addLog(entry) {
  const { redirectLog = [] } = await chrome.storage.local.get('redirectLog');
  redirectLog.push({ t: Date.now(), ...entry });
  await chrome.storage.local.set({ redirectLog: redirectLog.slice(-LOG_MAX) });
}

function evaluateCandidate(tabId, url) { return withLock(() => evaluateCandidateLocked(tabId, url)); }

async function evaluateCandidateLocked(tabId, url) {
  const ckey = 'c' + tabId;
  const got = await chrome.storage.session.get(ckey);
  const cand = got[ckey];
  if (!cand) return;
  const now = Date.now();
  if (now - cand.createdAt > CANDIDATE_TTL_MS) { await chrome.storage.session.remove(ckey); return; }

  const { redirectGuard = true } = await chrome.storage.local.get('redirectGuard');
  if (redirectGuard === false) { await chrome.storage.session.remove(ckey); return; }

  // Non-ad-host URLs rely on timing: give a just-sent user-intent message time to be stored.
  if (!isAdUrl(url || '') && now - cand.createdAt < SETTLE_MS) await new Promise((r) => setTimeout(r, SETTLE_MS));
  const openerState = await getTabState(cand.opener);
  const verdict = decide({ url, createdAt: cand.createdAt, now: Date.now(), openerState });
  if (verdict === 'wait') return;
  await chrome.storage.session.remove(ckey);
  if (verdict !== 'close') return;

  // Safety valve.
  const { closeStamps = [] } = await chrome.storage.session.get('closeStamps');
  const recent = closeStamps.filter((s) => now - s < 60000);
  if (recent.length >= MAX_CLOSES_PER_MIN) {
    await addLog({ action: 'skipped-rate-limit', host: hostOf(url) });
    return;
  }
  recent.push(now);
  await chrome.storage.session.set({ closeStamps: recent });

  try {
    await chrome.tabs.remove(tabId);
    const { blockedTabs = 0 } = await chrome.storage.local.get('blockedTabs');
    await chrome.storage.local.set({ blockedTabs: blockedTabs + 1 });
    await addLog({ action: 'closed', host: hostOf(url) });
    recordActivity('tab-closed').catch(() => {});
    try { await chrome.tabs.update(cand.opener, { active: true }); } catch (_) { /* opener gone */ }
  } catch (_) { /* tab already closed */ }
}

chrome.tabs.onCreated.addListener(async (tab) => {
  try {
    if (tab.openerTabId === undefined) return;               // typed / bookmarked / new-tab: never touched
    const opener = await chrome.tabs.get(tab.openerTabId);
    if (!opener.url || !/^https?:\/\/([^/]*\.)?youtube(-nocookie)?\.com\//i.test(opener.url)) return;
    await chrome.storage.session.set({ ['c' + tab.id]: { opener: tab.openerTabId, createdAt: Date.now() } });
    await evaluateCandidate(tab.id, tab.pendingUrl || tab.url);
  } catch (_) { /* opener vanished */ }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // A navigating opener has lost its content script: its "ad active" flag is stale.
  if (changeInfo.status === 'loading') patchTabState(tabId, { adActive: false }).catch(() => {});
  if (changeInfo.url || changeInfo.status) evaluateCandidate(tabId, changeInfo.url || tab.pendingUrl || tab.url).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(['t' + tabId, 'c' + tabId]).catch(() => {});
});
