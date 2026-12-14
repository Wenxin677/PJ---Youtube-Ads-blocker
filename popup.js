// popup.js — toggles, live counters, diagnostics. All state lives in chrome.storage.local.
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const toggles = ['enabled', 'autoplay', 'redirectGuard'];
  const defaults = { enabled: true, autoplay: true, redirectGuard: true, counter: 0, blockedTabs: 0 };

  const renderCount = (id, v) => { $(id).textContent = String(Number(v) || 0); };

  chrome.storage.local.get(defaults).then((res) => {
    toggles.forEach((k) => { $(k).checked = res[k] !== false; });
    renderCount('counter', res.counter);
    renderCount('blocked', res.blockedTabs);
  });

  toggles.forEach((k) => {
    $(k).addEventListener('change', () => chrome.storage.local.set({ [k]: $(k).checked }));
  });

  $('reset').addEventListener('click', () => chrome.storage.local.set({ counter: 0, blockedTabs: 0 }));

  // Copies content-script diagnostics from the active tab plus the redirect log.
  $('diag').addEventListener('click', async () => {
    const out = { redirectLog: (await chrome.storage.local.get('redirectLog')).redirectLog || [] };
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      out.page = await chrome.tabs.sendMessage(tab.id, { type: 'get-diag' });
    } catch (_) { out.page = 'no YouTube content script in the active tab'; }
    try {
      await navigator.clipboard.writeText(JSON.stringify(out, null, 2));
      $('diag').textContent = 'Copied';
    } catch (_) { $('diag').textContent = 'Copy failed'; }
    setTimeout(() => { $('diag').textContent = 'Copy diagnostics'; }, 1500);
  });

  // Live updates while the popup is open.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    toggles.forEach((k) => { if (changes[k]) $(k).checked = changes[k].newValue !== false; });
    if (changes.counter) renderCount('counter', changes.counter.newValue);
    if (changes.blockedTabs) renderCount('blocked', changes.blockedTabs.newValue);
  });
})();
