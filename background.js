// background.js — MV3 service worker.
// Keeps NO state in variables (the worker is shut down when idle); everything lives in chrome.storage.local.

const RULESET_ID = 'youtube_ad_rules';
const DEFAULTS = { enabled: true, counter: 0 };

// Enable/disable the static DNR ruleset to match the toggle.
async function syncRuleset(enabled) {
  try {
    await chrome.declarativeNetRequest.updateEnabledRulesets(
      enabled ? { enableRulesetIds: [RULESET_ID] } : { disableRulesetIds: [RULESET_ID] }
    );
  } catch (err) {
    console.warn('[YT Ad Skipper] Could not update ruleset:', err);
  }
}

// Only fill in missing keys so an extension update never resets the user's counter/toggle.
chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  const missing = {};
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (stored[key] === undefined) missing[key] = value;
  }
  if (Object.keys(missing).length) await chrome.storage.local.set(missing);
  await syncRuleset(stored.enabled !== false);
});

// Re-sync on browser start in case the ruleset state and the stored flag ever diverged.
chrome.runtime.onStartup.addListener(async () => {
  const { enabled } = await chrome.storage.local.get({ enabled: DEFAULTS.enabled });
  await syncRuleset(enabled !== false);
});

// Listeners must be registered synchronously at top level so the worker wakes for them.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.enabled) {
    syncRuleset(changes.enabled.newValue !== false);
  }
});
