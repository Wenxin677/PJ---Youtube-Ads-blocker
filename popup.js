// popup.js — toggle, live counter, reset. All state lives in chrome.storage.local.
(() => {
  'use strict';

  const toggle = document.getElementById('toggle');
  const counter = document.getElementById('counter');
  const reset = document.getElementById('reset');

  const renderEnabled = (v) => { toggle.checked = v !== false; };
  const renderCounter = (v) => { counter.textContent = String(Number(v) || 0); };

  chrome.storage.local.get({ enabled: true, counter: 0 }).then((res) => {
    renderEnabled(res.enabled);
    renderCounter(res.counter);
  });

  toggle.addEventListener('change', () => {
    chrome.storage.local.set({ enabled: toggle.checked });
  });

  reset.addEventListener('click', () => {
    chrome.storage.local.set({ counter: 0 });
  });

  // Live updates while the popup is open.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.enabled) renderEnabled(changes.enabled.newValue);
    if (changes.counter) renderCounter(changes.counter.newValue);
  });
})();
