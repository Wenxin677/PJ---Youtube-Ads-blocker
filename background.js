// background.js — MV3 service worker.
// Keeps NO state in variables (the worker is shut down when idle): preferences live in
// chrome.storage.local, short-lived per-tab facts in chrome.storage.session.
// All listeners are registered synchronously at top level so the worker wakes for them.

const RULESET_ID = 'youtube_ad_rules';
const DEFAULTS = { enabled: true, counter: 0, autoplay: true, redirectGuard: true, blockedTabs: 0 };

const AD_RECENT_MS = 6000;        // an ad that ended this recently still counts as "ad active"
const USER_LINK_MS = 2500;        // a trusted link click this close to a tab opening => user intent
const CANDIDATE_TTL_MS = 15000;   // how long a freshly opened tab is evaluated before we give up
const MAX_CLOSES_PER_MIN = 6;     // safety valve against any runaway closing
const LOG_MAX = 30;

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
});

chrome.runtime.onStartup.addListener(async () => {
  const { enabled } = await chrome.storage.local.get({ enabled: DEFAULTS.enabled });
  await syncRuleset(enabled !== false);
});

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
  return /(^|\.)google\.[a-z.]+$/i.test(host) && AD_PATH.test(url);
}

// Returns 'close' | 'wait' | 'keep'.
function decide({ url, createdAt, now, openerState }) {
  if (!url || url === 'about:blank' || url.startsWith('chrome://newtab')) return 'wait';
  if (!/^https?:/i.test(url)) return 'keep';
  const host = hostOf(url);
  if (!host || SAFE_HOST.test(host) && !AD_PATH.test(url)) return 'keep';
  const s = openerState || {};
  const userLinkNear = s.linkAt && Math.abs(createdAt - s.linkAt) <= USER_LINK_MS;
  if (isAdUrl(url)) return 'close';                       // unambiguous ad click-through
  const adRecent = s.adActive || (s.adEnd && now - s.adEnd <= AD_RECENT_MS);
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
async function patchTabState(tabId, patch) {
  const key = 't' + tabId;
  const cur = await getTabState(tabId);
  await chrome.storage.session.set({ [key]: { ...cur, ...patch } });
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId === undefined || !msg) return;
  if (msg.type === 'ad-state') {
    patchTabState(tabId, msg.active ? { adActive: true } : { adActive: false, adEnd: Date.now() });
  } else if (msg.type === 'user-link') {
    patchTabState(tabId, { linkAt: Date.now() });
  }
});

async function addLog(entry) {
  const { redirectLog = [] } = await chrome.storage.local.get('redirectLog');
  redirectLog.push({ t: Date.now(), ...entry });
  await chrome.storage.local.set({ redirectLog: redirectLog.slice(-LOG_MAX) });
}

async function evaluateCandidate(tabId, url) {
  const ckey = 'c' + tabId;
  const got = await chrome.storage.session.get(ckey);
  const cand = got[ckey];
  if (!cand) return;
  const now = Date.now();
  if (now - cand.createdAt > CANDIDATE_TTL_MS) { await chrome.storage.session.remove(ckey); return; }

  const { redirectGuard = true } = await chrome.storage.local.get('redirectGuard');
  if (redirectGuard === false) { await chrome.storage.session.remove(ckey); return; }

  const openerState = await getTabState(cand.opener);
  const verdict = decide({ url, createdAt: cand.createdAt, now, openerState });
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
  if (changeInfo.url || changeInfo.status) evaluateCandidate(tabId, changeInfo.url || tab.pendingUrl || tab.url).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(['t' + tabId, 'c' + tabId]).catch(() => {});
});
