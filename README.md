# PJ Youtube Ads Blocker

A small Manifest V3 Chrome extension for **personal use** (loaded unpacked) that skips YouTube video ads, hides display ads and blocks ad-network requests, while trying not to break normal playback or trip YouTube's ad-blocker detection.

> Detection avoidance can't be guaranteed. YouTube changes its markup and anti-adblock logic regularly, so this project is built to be easy to patch (see [Maintenance](#maintenance)). Use it at your own risk and in line with YouTube's Terms of Service.

## v3.1 — instant skip, no speed-up

- **Ads are removed before they load.** `prune.js` runs in the page's own JavaScript world and deletes `adPlacements`, `playerAds`, `adSlots` and `adBreakHeartbeatParams` from `ytInitialPlayerResponse` and from `youtubei` player responses (including soft navigations). It only touches player responses and follows the **Enabled** switch. If the switch was turned off while no YouTube tab was open, the first page load afterwards may still be pruned.
- **Instant skip** (the `fastForward` setting) is the fallback: an ad that still plays is muted and jumped to its end about 150 ms after it starts. The playback speed is never changed.
- **The real video is protected**: nothing is seeked unless the ad state and the media have both been stable for 150 ms, and never when the duration matches the video's own length, is over 15 minutes or is infinite (live), or playback is already more than 3 minutes in. An ad exactly as long as your video (within 2 s) is therefore muted but not seeked.
- Requires Chrome 111 or newer.

## v3 — automatic Skip Ad engine and new popup

- **Auto-click Skip Ad** (`autoSkip` toggle). Discovery is not a single selector: several class/id/aria-label patterns inside the player are normalised to the real `<button>`, then filtered by an exclusion list (visit-advertiser, close, mute, survey, intro/recap, navigation…) and must sit inside ad UI in the attached player. A button is clicked only when it is *genuinely available*: connected, not disabled/hidden, real size, centre on the player, not `display:none`/transparent, and not covered by another element. Clicks also require some ad evidence (ad class marker or an ad-only element).
- **Event-driven**: the ad-zone and while-ad observers plus a narrow attribute observer on the candidate button and its ancestors (reveal by class/style flip) trigger a coalesced scan; the 200 ms ad tick also runs a full scan as a backstop.
- **Click ladder with verification**: `.click()`, then a full pointer/mouse event sequence on the same button; max 4 attempts with backoff; each attempt is verified (button gone, ad ended, or new ad). Per-button state prevents duplicate clicks, a reused button in an ad pod is clicked again for the next ad, an unresponsive button is abandoned after 4 attempts, and a global valve (24 clicks/60 s) pauses the engine for 30 s.
- **`fastForward` toggle**: the mute/seek-to-end behaviour for ads can be switched off independently of `autoSkip`.
- **Honest statistics**: *Auto-skipped* counts only verified skips (an outcome that overlaps a fast-forward seek is logged as ambiguous and not counted). The popup shows lifetime and "this session" numbers (session = since browser start / extension reload) and a capped activity feed, all written by the service worker under one lock.
- **Popup redesign** (`popup.html` / `popup.css` / `popup.js`) and toolbar icons.

## Features

- **Instant skip** – when an ad plays, the video is muted and seeked to the ad's end (once the duration is known). Skip buttons are clicked through the v3 skip engine below.
- **Safe restoration** – your original `muted` setting is saved once per ad cycle and restored when the ad ends, so ad pods don't overwrite them.
- **Strict ad detection** – an ad counts only when `#movie_player` has `ad-showing` or `ad-interrupting`. The always-present `.video-ads` / `.ytp-ad-module` containers are ignored.
- **Display ad hiding** – one injected `<style>` hides banners, companion ads, sponsored shelves, in-feed ads and merch shelves.
- **Network blocking** – declarative net request rules block ad and ad-telemetry endpoints (scoped to YouTube initiators). `googlevideo.com` and `youtubei` are never blocked.
- **Anti-adblock popup cleanup** – only dialogs containing `ytd-enforcement-message-view-model` are removed (plus backdrop and scroll lock), then playback resumes. Share / Save / Report dialogs are untouched.
- **SPA-aware** – survives player replacement and `yt-navigate-finish` soft navigations.
- **Live toggle** – a popup switch enables/disables everything without reloading tabs, and shows a live ads-skipped counter with a reset button.

## v2 additions

- **Multi-signal ad detection** – the `ad-showing` / `ad-interrupting` player classes (strong signal) *or* two corroborating ad-only DOM elements inside `.video-ads` (weak signals, survives class renames). A single stray element never triggers anything.
- **Watchdog + degraded mode** – an "ad" lasting > 60 s is treated as a false positive and the video is handed back (mute restored, 15 s cooldown). More than 10 caught errors/min makes the content script drop its CSS and stop touching the player for 60 s.
- **Auto-play engine** – event-driven (`canplay`), once per navigation, max 3 plain `video.play()` attempts, only on `/watch`, `/shorts/`, `/live/`. A `NotAllowedError` ends it (no muting/click tricks), `autoplay=0` and any trusted user click/key cancel it, an explicit pause is never overridden. Stalled buffering gets at most 2 in-place re-seeks per navigation; a video that was playing before an ad is resumed once after it.
- **Redirect guard** (service worker, needs `tabs`) – only tabs opened *from a YouTube tab* are examined. Closed when the URL is an unambiguous ad click-through (doubleclick / googleadservices / googlesyndication / `/aclk`…), or when the page opened it while an ad was playing (or ended < 6 s ago) and no trusted link click happened within 2.5 s. Typed/bookmarked tabs, YouTube/Google-account URLs and user-clicked links are never closed; max 6 closes/min; the opener tab is re-focused. Ad hosts are also blocked at the network layer for YouTube-initiated top-level navigations.
- **Narrower observers** – the document-wide observer is dropped once the player and popup container are found; afterwards only the player's class, its parent's children, `.video-ads` and `ytd-popup-container` are observed (≈30 % less script time under heavy DOM churn in `test/run.js --perf-only`).
- **Diagnostics** – popup → *Copy diagnostics* copies the content script's event log, error count and the redirect-guard log.
- Popup has toggles for auto-play and the redirect guard, plus an "ad tabs closed" counter.

## Testing

`node test/run.js [extensionDir] [--perf-only]` loads the unpacked extension into real Chromium (Playwright) against a mock YouTube page (`test/mock.html`, served for `www.youtube.com` via request interception; needs `ffmpeg` and `playwright`). It covers the skip engine (delayed/class-flip reveals, disabled/hidden/covered/non-ad buttons, escalation, bounded retries, ad pods, toggles, player replacement, SPA navigation, storage statistics), instant skip + restore, unchanged playback speed, real-video seek protection, ad-field pruning, DOM-signal-only ads, false-positive guard, anti-adblock dialog vs Share dialog, display-ad hiding, SPA navigation auto-play, user pause, `autoplay=0`, browser autoplay-policy capping, the redirect guard (ad popup closed / ad URL closed / no-ad popup kept / user link kept), toggle, diagnostics and a performance run. **It cannot exercise real YouTube** (not reachable from the dev sandbox): selectors for real ad markup, Shorts, playlists, fullscreen/theater/PiP/captions/quality/speed/shortcuts are preserved by design (nothing touches those controls) but were *not* verified on live YouTube.

## Project structure

| File | Purpose |
| --- | --- |
| `manifest.json` | MV3 manifest. Permissions: `declarativeNetRequest`, `storage`, `tabs` (redirect guard only). |
| `background.js` | Service worker: defaults, DNR ruleset toggle, redirect guard (decision logic is a pure function). |
| `prune.js` | Removes ad fields from player responses (page world). |
| `content.js` | Ad detection, instant skip, display-ad CSS, enforcement-dialog cleanup. All selectors live in the `CONFIG` object at the top. |
| `rules.json` | Declarative net request block rules for ad domains and trackers. |
| `popup.html` / `popup.css` / `popup.js` | Dashboard: status, statistics, settings, activity feed, diagnostics. |
| `icons/` | Toolbar / store icons. |

State (`enabled`, `counter`) is kept in `chrome.storage.local`, never in service worker variables. Counter writes from the content script are batched (every ~2 s, and on page hide).

## Installation

1. Download or clone this repository.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the project folder (the one containing `manifest.json`).
5. Optionally pin the extension from the puzzle-piece menu, then open YouTube.

After editing any file, click the reload icon on the extension's card in `chrome://extensions` and refresh open YouTube tabs.

## Usage

Click the toolbar icon to open the popup:

- **Enabled** switch – turns blocking on/off live (CSS removed, skipping stopped, playback values restored, network ruleset disabled).
- **ads skipped** – live count of ad cycles skipped (one per ad, not per frame).
- **Reset counter** – sets the count back to 0.

## Maintenance

When YouTube changes its markup, edit the `CONFIG` object at the top of `content.js`:

- **Ads no longer detected** → update `player.selector` and `player.adClasses` (inspect `#movie_player` during an ad and note which class marks the ad state).
- **Skip button not clicked** → inspect the button during an ad (`Copy diagnostics` in the popup shows `skip-*` events) and extend `CONFIG.skip.candidateSelectors` / `excludePattern` / `adContainerSelector`.
- **Display ads reappear** → add the new element/selector to `hiddenSelectors`.
- **Anti-adblock popup not removed** → update `enforcement.messageSelector` (the element that identifies the modal), plus `dialogSelector`, `backdropSelector` and `scrollLockProps` if needed.
- **Speed / timing** → tune `seekGraceMs`, `adTickMs`, `checkThrottleMs`, `counterFlushMs`.

Network rules are in `rules.json` (standard `urlFilter` syntax). If something on YouTube breaks, first try disabling the extension via the popup to see whether a rule is responsible.

## Limitations

- Shorts: ad slots are hidden by CSS but not auto-advanced; the Shorts player has no `ad-showing` class.
- A user who deliberately clicks "Visit advertiser" during an ad is treated like any ad popup only if the resulting URL is an ad click-through host or no ordinary link was clicked; this is a heuristic.
- Auto-play cannot override Chrome's autoplay policy (a tab with no prior user interaction may stay paused); that is intentional.
- Skip clicks are synthetic (`isTrusted=false`). If YouTube ever accepts only trusted clicks, the click cannot succeed from a content script; instant skip remains the fallback. The skip engine has been verified against a mock player and on the real YouTube page for attach/idle behaviour only — a real skippable ad could not be served in the dev sandbox.
- Server-side-inserted ads (no client-visible ad state) cannot be detected.

- Server-side ad insertion and YouTube's detection can change at any time and may require selector or logic updates.
- Pending counter increments in an open tab may be lost if you press "Reset counter" at the exact moment they flush.
- Only tested as an unpacked extension in Chrome (Manifest V3, Chrome 111+).
