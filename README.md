# YouTube Ad Skipper

A small Manifest V3 Chrome extension for **personal use** (loaded unpacked) that skips YouTube video ads, hides display ads and blocks ad-network requests, while trying not to break normal playback or trip YouTube's ad-blocker detection.

> Detection avoidance can't be guaranteed. YouTube changes its markup and anti-adblock logic regularly, so this project is built to be easy to patch (see [Maintenance](#maintenance)). Use it at your own risk and in line with YouTube's Terms of Service.

## Features

- **Fast-forward auto-skip** – when an ad plays, the video is muted, sped up to 16x and seeked to its end (once the duration is known). Skip buttons are clicked the moment they mount.
- **Safe restoration** – your original `muted` and `playbackRate` are saved once per ad cycle and restored when the ad ends, so ad pods don't overwrite them.
- **Strict ad detection** – an ad counts only when `#movie_player` has `ad-showing` or `ad-interrupting`. The always-present `.video-ads` / `.ytp-ad-module` containers are ignored.
- **Display ad hiding** – one injected `<style>` hides banners, companion ads, sponsored shelves, in-feed ads and merch shelves.
- **Network blocking** – declarative net request rules block ad and ad-telemetry endpoints (scoped to YouTube initiators). `googlevideo.com` and `youtubei` are never blocked.
- **Anti-adblock popup cleanup** – only dialogs containing `ytd-enforcement-message-view-model` are removed (plus backdrop and scroll lock), then playback resumes. Share / Save / Report dialogs are untouched.
- **SPA-aware** – survives player replacement and `yt-navigate-finish` soft navigations.
- **Live toggle** – a popup switch enables/disables everything without reloading tabs, and shows a live ads-skipped counter with a reset button.

## Project structure

| File | Purpose |
| --- | --- |
| `manifest.json` | MV3 manifest. Permissions: `declarativeNetRequest`, `storage` only. |
| `background.js` | Service worker: initializes defaults, enables/disables the DNR ruleset on toggle. |
| `content.js` | Ad detection, fast-forward, display-ad CSS, enforcement-dialog cleanup. All selectors live in the `CONFIG` object at the top. |
| `rules.json` | Declarative net request block rules for ad domains and trackers. |
| `popup.html` / `popup.js` | Toggle switch, live counter, "Reset counter". |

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
- **Skip button not clicked** → inspect the button during an ad and add its class to `skipButtonSelectors`.
- **Display ads reappear** → add the new element/selector to `hiddenSelectors`.
- **Anti-adblock popup not removed** → update `enforcement.messageSelector` (the element that identifies the modal), plus `dialogSelector`, `backdropSelector` and `scrollLockProps` if needed.
- **Speed / timing** → tune `adPlaybackRate`, `adTickMs`, `checkThrottleMs`, `counterFlushMs`.

Network rules are in `rules.json` (standard `urlFilter` syntax). If something on YouTube breaks, first try disabling the extension via the popup to see whether a rule is responsible.

## Limitations

- Server-side ad insertion and YouTube's detection can change at any time and may require selector or logic updates.
- Pending counter increments in an open tab may be lost if you press "Reset counter" at the exact moment they flush.
- Only tested as an unpacked extension in Chrome (Manifest V3, Chrome 110+).
