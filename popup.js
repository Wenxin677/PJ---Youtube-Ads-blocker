// popup.js — dashboard: status, statistics, settings, activity, diagnostics.
// All state lives in chrome.storage.local; the active tab is queried once on open and again on activity changes.
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const SWITCHES = ['enabled', 'autoSkip', 'fastForward', 'autoplay', 'redirectGuard'];
  const STATS = ['counter', 'skipped', 'fastForwarded', 'blockedTabs'];
  const DEFAULTS = {
    enabled: true, autoSkip: true, fastForward: true, autoplay: true, redirectGuard: true,
    counter: 0, skipped: 0, fastForwarded: 0, blockedTabs: 0, sessionBase: {}, activity: [],
  };
  const KINDS = {
    'ad-detected': ['Advertisement detected', 'i-eye', '--warn'],
    'skip-detected': ['Skip button detected', 'i-skip', '--warn'],
    'skipped': ['Ad skipped automatically', 'i-check', '--ok'],
    'skip-failed': ['Skip click not confirmed', 'i-warn', '--accent'],
    'fast-forwarded': ['Ad fast-forwarded', 'i-ff', '--ok'],
    'ad-ended': ['Ad ended — playback restored', 'i-play', '--muted'],
    'tab-closed': ['Ad popup tab closed', 'i-tab', '--muted'],
  };
  const MAX_ACTIVITY = 5;
  const state = { ...DEFAULTS };
  let diag = null;           // last get-diag response, null when unavailable
  let diagKnown = false;
  let tabTimer = 0, relTimer = 0, resetTimer = 0, diagTimer = 0, lastQuery = 0;

  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const fmt = (n) => num(n).toLocaleString();

  function renderStats() {
    const base = state.sessionBase && typeof state.sessionBase === 'object' ? state.sessionBase : {};
    for (const k of STATS) {
      $('n-' + k).textContent = fmt(state[k]);
      const d = Math.max(0, num(state[k]) - num(base[k]));
      $('s-' + k).textContent = '+' + fmt(d) + ' this session';
    }
  }

  function renderStatus() {
    const pill = $('pill'), line = $('tabLine');
    const on = state.enabled !== false;
    let st = on ? 'active' : 'paused', text = on ? 'Protection active' : 'Paused';
    if (on && diag && diag.adShowing) { st = 'ad'; text = 'Ad detected on this tab'; }
    pill.dataset.state = st;
    if ($('pillText').textContent !== text) $('pillText').textContent = text;
    let msg;
    if (!on) msg = 'Paused — ads will play normally.';
    else if (!diagKnown) msg = 'Checking this tab…';
    else if (!diag) msg = 'Open a YouTube video to start.';
    else if (diag.adShowing) msg = diag.skip ? 'Skip button available — clicking it now.' : (diag.fastForward ? 'Unskippable ad — fast-forwarding.' : 'An ad is playing on this tab.');
    else msg = 'Watching this YouTube tab — no ad right now.';
    if (line.textContent !== msg) line.textContent = msg;
  }

  function relTime(t) {
    const s = Math.max(0, Math.round((Date.now() - num(t)) / 1000));
    if (s < 5) return 'just now';
    if (s < 60) return s + ' s ago';
    const m = Math.floor(s / 60);
    if (m < 60) return m + ' min ago';
    const h = Math.floor(m / 60);
    return h < 24 ? h + ' h ago' : Math.floor(h / 24) + ' d ago';
  }

  function renderActivity() {
    const list = $('acts');
    const items = (Array.isArray(state.activity) ? state.activity : [])
      .filter((a) => a && typeof a === 'object' && Number.isFinite(Number(a.t)))
      .slice(-MAX_ACTIVITY).reverse();
    $('empty').hidden = items.length > 0;
    list.replaceChildren();
    for (const a of items) {
      const [label, icon, color] = KINDS[a.kind] || ['Ad activity', 'i-dot', '--muted'];
      const li = document.createElement('li'); li.className = 'act';
      const ic = document.createElement('span'); ic.className = 'ai'; ic.style.setProperty('--c', 'var(' + color + ')');
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('class', 'ico');
      svg.setAttribute('aria-hidden', 'true');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use'); use.setAttribute('href', '#' + icon);
      svg.appendChild(use); ic.appendChild(svg);
      const l = document.createElement('span'); l.className = 'al'; l.textContent = label;
      const t = document.createElement('span'); t.className = 'at'; t.textContent = relTime(a.t); t.dataset.t = String(a.t);
      li.append(ic, l, t); list.appendChild(li);
    }
  }

  function renderRelTimes() {
    document.querySelectorAll('.at').forEach((el) => { el.textContent = relTime(el.dataset.t); });
  }

  function renderSwitches() {
    for (const k of SWITCHES) $(k).checked = state[k] !== false;
  }

  async function queryTab() {
    lastQuery = Date.now();
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const res = tab && tab.id != null ? await chrome.tabs.sendMessage(tab.id, { type: 'get-diag' }, { frameId: 0 }) : null;
      diag = res && typeof res === 'object' ? res : null;
    } catch (_) { diag = null; }
    diagKnown = true;
    renderStatus();
  }

  function scheduleQuery() {
    if (tabTimer) return;
    const wait = Math.max(300, 2000 - (Date.now() - lastQuery));
    tabTimer = setTimeout(() => { tabTimer = 0; queryTab(); }, wait);
  }

  // ---- init: ONE storage read ----
  chrome.storage.local.get(DEFAULTS).then((res) => {
    Object.assign(state, res);
    renderSwitches(); renderStats(); renderStatus(); renderActivity();
  });
  queryTab();
  $('ver').textContent = 'v' + chrome.runtime.getManifest().version;

  for (const k of SWITCHES) {
    $(k).addEventListener('change', () => {
      state[k] = $(k).checked;
      chrome.storage.local.set({ [k]: state[k] });
      if (k === 'enabled') renderStatus();
    });
  }

  // Reset statistics: first click arms (3 s), second click confirms.
  const resetBtn = $('reset');
  const disarm = () => {
    clearTimeout(resetTimer); resetTimer = 0;
    delete resetBtn.dataset.confirm; $('resetText').textContent = 'Reset statistics';
  };
  resetBtn.addEventListener('click', () => {
    if (!resetBtn.dataset.confirm) {
      resetBtn.dataset.confirm = '1'; $('resetText').textContent = 'Click again to confirm';
      resetTimer = setTimeout(disarm, 3000);
      return;
    }
    disarm();
    const zero = { counter: 0, skipped: 0, fastForwarded: 0, blockedTabs: 0 };
    chrome.storage.local.set({ ...zero, activity: [], sessionBase: { ...zero } });
  });
  resetBtn.addEventListener('blur', disarm);

  // Copies content-script diagnostics from the active tab plus the redirect log.
  $('diag').addEventListener('click', async () => {
    const out = { redirectLog: (await chrome.storage.local.get('redirectLog')).redirectLog || [] };
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      out.page = await chrome.tabs.sendMessage(tab.id, { type: 'get-diag' }, { frameId: 0 });
    } catch (_) { out.page = 'no YouTube content script in the active tab'; }
    try {
      await navigator.clipboard.writeText(JSON.stringify(out, null, 2));
      $('diagText').textContent = 'Copied';
    } catch (_) { $('diagText').textContent = 'Copy failed'; }
    clearTimeout(diagTimer);
    diagTimer = setTimeout(() => { $('diagText').textContent = 'Copy diagnostics'; }, 1500);
  });

  // Live updates while the popup is open.
  const onChanged = (changes, area) => {
    if (area !== 'local') return;
    let stats = false;
    for (const k of Object.keys(changes)) {
      if (k in DEFAULTS) state[k] = changes[k].newValue === undefined ? DEFAULTS[k] : changes[k].newValue;
    }
    for (const k of SWITCHES) if (changes[k]) $(k).checked = state[k] !== false;
    for (const k of STATS) if (changes[k]) stats = true;
    if (stats || changes.sessionBase) renderStats();
    if (changes.activity) { renderActivity(); scheduleQuery(); }
    if (changes.enabled) renderStatus();
  };
  chrome.storage.onChanged.addListener(onChanged);

  relTimer = setInterval(renderRelTimes, 5000);
  addEventListener('pagehide', () => {
    clearInterval(relTimer); clearTimeout(tabTimer); clearTimeout(resetTimer); clearTimeout(diagTimer);
    chrome.storage.onChanged.removeListener(onChanged);
  });
})();
