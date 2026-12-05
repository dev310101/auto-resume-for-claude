# Claude Auto-Resume

A Chrome extension (Manifest V3) that notices when Claude.ai stops because you hit a usage/session limit, counts down to the reset time Claude shows, and then sends a configurable "please continue" message for you.

It automates exactly what you would do by hand: wait, click the message box, type, press Send. It does **not** bypass limits, touch Claude's API, read your conversation, or send anything anywhere.

> **Read this first: tested against a mock, not the live site.** Everything here was tested in real Chromium with the real extension, but against a mock Claude page, because I cannot reach claude.ai or hit a real limit from the build environment. The wording of Claude's limit notice and the structure of its page are inferred, so the first time a real limit appears, press **Test detection** in the popup. If it says "not found", use **Schedule manually** (it always works) and see [Troubleshooting](#troubleshooting).

---

## Install (Developer Mode)

1. Unzip the folder somewhere permanent (Chrome loads it from there; don't delete it afterwards).
2. Open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and choose the `claude-auto-resume` folder (the one containing `manifest.json`).
5. Pin the extension from the puzzle-piece menu so its icon and countdown badge are visible.
6. Already-open Claude tabs are attached automatically. If **Test detection** says it cannot reach the tab, reload the tab once.

Requires Chrome 116 or newer.

## Using it

Leave it on. When Claude shows a limit notice, the popup switches to a countdown:

| Popup state | Meaning |
|---|---|
| **Monitoring Claude.ai** | Watching; no limit active |
| **Waiting for reset** | Limit found; countdown to the reset time, then your safety delay |
| **Attempting to resume** | Typing and submitting the continuation prompt |
| **Prompt submitted** | Sent; waiting for Claude to start responding |
| **Successfully resumed** | Claude responded |
| **Needs your attention** | Something prevented a safe automatic resume; the reason is shown |

Controls: header switch (master on/off), **Resume now** (manual override), **Cancel scheduled resume**, **Start/Stop monitoring**, **Test detection**, **Reset status**, and **Schedule manually** (type `3:45pm` or `in 45 minutes` on the current Claude tab). The toolbar badge shows time left (`24m`, `2h`), `…` while sending, `✓` after success, `!` when attention is needed.

Settings (click **Settings**): continuation prompt, safety delay (0 to 300 s, default 30), maximum automatic resumes (1 to 10, default 3), automatic retry, notification toggles, theme (system, light, dark).

## How it works

```
 claude.ai tab                       background service worker                popup / options
┌─────────────────────┐  limit,    ┌──────────────────────────────┐  storage  ┌──────────────┐
│ claude-monitor.js   │  activity  │ service-worker.js            │◄─────────►│ popup.js     │
│  MutationObserver   │──────────► │  state-machine.js (pure)     │  changes  │ options.js   │
│ limit-detector.js   │            │  chrome.storage = the truth  │           └──────────────┘
│ reset-time-parser.js│ ◄───────── │  chrome.alarms = wake-ups    │
│ conversation-       │  "resume"  │  notifications, tab lookup   │
│   resumer.js        │  result    └──────────────────────────────┘
└─────────────────────┘
```

* **Content script** finds the notice, parses the reset time, and later performs the resume. It reports events; it owns no schedule.
* **Service worker** owns scheduling. It keeps nothing important in memory: every wake-up (alarm, message, browser start, or Chrome restarting a killed worker) loads persisted state, feeds one event to the pure state machine in `background/state-machine.js`, saves the result, and carries out the returned effects. A one-minute watchdog alarm repairs any missed or cleared alarm (sleep, restart).
* **Countdown** is computed from stored timestamps every second in the popup, so it is correct after closing the popup, refreshing the tab or restarting the browser.

### Detection (avoiding false alarms)

The detector does not rely on a CSS class. It finds text, climbs to the smallest element holding the whole notice, and **scores** it: a limit phrase is required ("You've hit your session limit", "You've reached the maximum usage", …), plus a reset phrase, short text, `role=alert/status`, an Upgrade button nearby, placement near the message box. It subtracts for text inside assistant messages, code blocks, quotes, user messages or the message box, and for conditional or quoted wording ("if you hit your limit…"). A bare sentence with no structural evidence never reaches the threshold. Weights and phrases live in `DEFAULT_CONFIG` at the top of `content/limit-detector.js`.

### Reset-time parsing

Supports `3:45pm`, `3pm`, `15:45`, `12:00 AM`/`PM`, midnight/noon, `in 2 hours`, `in 1 hour 30 minutes`, `in 45 min`, weekday and date forms (`Fri 9:00 AM`, `Nov 17 at 9 AM`) and the phrasings seen on the live site: `until 3:00 PM`, `usage returns at 3:00 PM`. It picks the next occurrence in your local time zone, handles midnight and month/year rollover, and **refuses** to guess when it can't be sure: a time with no am/pm that isn't unmistakably 24-hour, an explicit time zone different from your browser's, an invalid time, or a clock-only time more than 6 hours away (likely a stale message). In those cases nothing is sent automatically and you are told.

### Safety rules (all enforced in code and covered by tests)

* One schedule at a time; the same notice seen repeatedly never creates a second one.
* The prompt is submitted at most once per attempt: a unique attempt id, a phase guard in the state machine, and a `sessionStorage` marker written before Send is pressed. If anything about a send is ambiguous (worker killed mid-send, no confirmation), it stops in **Needs your attention** and never retries by itself.
* It will not type into a conversation other than the original (matched by URL path). Closed tab, different conversation, or the same conversation in several tabs → manual intervention.
* It never overwrites a draft in the message box, and does nothing if Claude is already generating.
* If you send a message yourself while it is waiting, the schedule is cancelled.
* If a newer, later reset time is shown when it tries to send, it re-schedules instead of sending.
* Anything overdue by more than 12 hours is treated as stale and not sent.

## Edge cases

| # | Scenario | Behaviour |
|---|---|---|
| 1 | Tab closed before reset | Schedule kept; at reset it asks you to reopen the conversation (**Resume now**). Reopening before then re-attaches it. |
| 2 | Tab refreshed | Notice re-detected, recognised as the same, no duplicate. |
| 3 | Browser restarted | State persists; alarms are recreated at startup; the restored tab is found by its URL. |
| 4 | Computer asleep | Overdue alarm fires on wake; the watchdog also checks. Up to 12 h late it still sends. |
| 5 | Offline | Retries at 30 s, 1, 2, 4, 5 min, then asks for attention. Attempts are not consumed. |
| 6 | Reset after midnight | Next-day rollover, tested across month and year ends. |
| 7 | Reset time unreadable | Notified; nothing sent. Use **Schedule manually**. |
| 8 | Claude changes its DOM | Several independent signals, configurable; **Test detection** and **Schedule manually** as fallbacks. |
| 9 | Several Claude tabs | First schedule wins; the prompt only goes to its original tab and conversation. |
| 10 | You continue manually | Schedule cancelled. |
| 11 | You switch conversation | At reset: attention, nothing sent. |
| 12 | Notice still showing after reset | Same notice → treated as stale and attempts the send; a different, later time → re-scheduled; if Claude blocks the send, the text is left in the box and you're told. |
| 13 | Sent but Claude silent | After 60 s: attention. Never re-sent automatically. |
| 14 | Extension disabled mid-countdown | Switch off → cancelled. Disabled in `chrome://extensions` → nothing runs; on re-enable an overdue schedule is not sent after 12 h. |
| 15 | Worker terminated | Recovered from storage and alarms. |
| 16 | Same notice detected repeatedly | De-duplicated in the page and again in the worker. |

## Testing

```bash
npm install          # REQUIRED once before `npm test`: installs jsdom (dev-only; the extension has no dependencies)
npm test             # 87 unit tests: parser, detector, state machine, resumer (the DOM tests need jsdom)
npm run test:tz      # same suite under New York, Kolkata and Auckland time zones
npm run check        # syntax check of every file + manifest/permission/remote-code validation
```

**End-to-end (real Chromium + the real extension + a mock Claude page):**

```bash
pip install playwright && playwright install chromium
npm run e2e          # ~5 minutes; some scenarios wait on real timers
npm run e2e -- happy retry   # only scenarios whose name contains these words
```

`https://claude.ai/**` is intercepted and answered with `tests/mock/mock-claude.html`, so no real account or quota is involved. Scenarios: decoy text ignored, full detect-to-resume path with popup, duplicate suppression, manual message cancels, retry chain and maximum attempts, conversation changed, tab closed, worker termination, browser restart, offline then online, multiple tabs, inline/unreadable notices and manual schedule, disabling mid-countdown, a notice that keeps blocking, and no response after submit.

### Manual testing with the mock page (no real quota needed)

```bash
npm run dev-build    # writes dist-dev/, which also runs on http://localhost:8765
npm run mock         # serves the mock page
```

Load `dist-dev/` via **Load unpacked**, then open <http://localhost:8765/chat/mock-1234>. The side panel simulates Claude. Never publish `dist-dev/`.

- [ ] Page loads with the decoy text about limits: popup stays on **Monitoring**.
- [ ] Click **resets in 20 seconds**: popup shows a live countdown; badge shows `1m`; a notification appears.
- [ ] Close and reopen the popup mid-countdown: countdown continues from the right value.
- [ ] Wait: the continuation prompt appears once in the thread and the popup ends on **Successfully resumed**.
- [ ] Reset status, then **Test detection** with no notice: reports "not found" and the closest ignored text.
- [ ] Click **resets 20 seconds**, type your own message and press Enter: schedule cancels, nothing extra is sent.
- [ ] Click **resets 20 seconds**, then **Navigate to another conversation**: at reset you get **Needs your attention**, nothing is typed.
- [ ] Type a draft in the box, trigger a limit: at reset it refuses to overwrite your draft.
- [ ] Set **Next replies hit the limit again** to `in 9 seconds, in 10 seconds, in 11 seconds` with max attempts 2: it resumes twice, then stops at **Needs your attention**.
- [ ] **no reset time shown**: notification and attention; **Schedule manually** with `in 8 seconds` works.
- [ ] Tick **Claude never responds**: after about a minute, attention; the prompt was sent exactly once.
- [ ] Refresh the tab during a countdown: still one schedule.
- [ ] On `chrome://extensions`, **Service worker → Inspect → Stop**, wait: it still resumes at the right time.
- [ ] Settings: change the prompt, delay, theme; confirm they persist.

## Verify it on the real Claude.ai (5 minutes, uses almost no quota)

The mock page cannot prove that Claude's real editor accepts the extension's typing and Send click. This does, without waiting for a limit:

1. Load the extension, open a **throwaway** chat on claude.ai, and click the toolbar icon → **Check message box**. Expected: message box found, Send button found, text accepted, **Send button reacted: yes (disabled to enabled)**, character removed, "Nothing was sent". **No** means the editor ignores programmatic typing here: do not rely on auto-resume and report it. **Inconclusive** (Send was already enabled before typing) proves nothing either way, so step 3 below is then the real test.
2. In Settings, set the continuation prompt to something harmless, such as `Reply with just the word OK`.
3. Send any short message in that chat and let Claude answer. Then popup → **Schedule manually** → `in 1 minute` → **Schedule on this tab**.
4. After a minute the prompt should be typed and sent once, Claude should answer, and the popup should end on **Successfully resumed**. This exercises the real insert, Send, confirmation and response-detection path with no limit involved.
5. The next time a real limit appears, open the popup → **Test detection**. If it says "not found", copy its output (it lists the closest ignored text and its score) and adjust `DEFAULT_CONFIG` in `content/limit-detector.js`.

## Privacy and permissions

* `https://claude.ai/*` only: to see the notice and use the message box. No other site.
* `storage`: your settings and the single scheduled resume.
* `alarms`: wake-ups at reset time.
* `notifications`: the five alerts.
* `scripting`: attach to Claude tabs that were open before install/update.

No analytics, no network requests, no remote code, no `eval` (checked by `npm run check`). Conversation text is never read or stored. What is stored: your settings, the notice's reset text, the conversation's URL **path**, and timestamps. A small activity log (state names and reason codes) is kept locally and can be cleared in Settings.

## Known limitations

1. **A new limit with exactly the same reset text** as the one just resumed from, in the same conversation, is treated as the old notice still on screen and ignored (it fails safe; use **Resume now** or **Schedule manually**).
3. **A stale limit notice kept in the page** (if Claude leaves it in the conversation) could be re-detected after a refresh. Clock-only times more than 6 hours away are rejected, and you can turn off "Also schedule when a limit notice is already on screen as the page loads".
4. **One schedule at a time.** A limit seen in another conversation or tab while one is waiting is ignored.
5. **Chrome must be running** at reset time. If the tab was closed, you are asked to reopen it. A tab Chrome discarded to save memory is reloaded automatically before sending.
6. **It sends a normal new message** ("Please continue…"). It cannot make Claude resume the exact interrupted token stream, and a wording change in your prompt can change how well Claude continues.
7. Notifications may be hidden by your OS focus/do-not-disturb mode; the popup and badge always reflect the real state.
8. Explicit time-zone abbreviations that differ from your browser's are refused rather than converted.
9. Using automation on a consumer service may be restricted by its terms. This tool only sends an ordinary message at the displayed reset time, but that decision is yours.

## Troubleshooting

* **"Test detection" says not found while a limit is showing:** copy the popup's result (it lists the closest ignored text and score) and the notice's wording. Adjust `strongLimit`/`resetPhrase` or `threshold` in `DEFAULT_CONFIG` in `content/limit-detector.js`, reload the extension, and reload the Claude tab. Meanwhile use **Schedule manually**.
* **"Needs your attention: …typed but could not be sent":** Claude's Send button changed or the limit is still active. The text is in the box; press Enter.
* **Check what happened:** Settings → Recent activity.
* **After editing code:** `chrome://extensions` → reload the extension, then reload Claude tabs.

## Project layout

```
manifest.json
background/   service-worker.js (alarms, tabs, notifications)   state-machine.js (all scheduling rules, pure)
content/      claude-monitor.js  limit-detector.js  reset-time-parser.js  conversation-resumer.js  dom-utils.js
popup/        popup.html/css/js          options/  options.html/css/js
shared/       constants.js  storage.js  theme.js
assets/icons/ tests/unit  tests/e2e  tests/mock    scripts/ (icons, checks, dev build)
```

## Ideas for later

* A recorded real-world fixture of Claude's notice (once captured) to pin the detector.
* Per-conversation schedules instead of one global schedule.
* Edit the detector phrases from the Settings page instead of the source.
* Optional "confirm before sending" mode with a notification button.
* Firefox build (MV3 service worker differences are small).

<img width="440" height="750" alt="2026-12-05 18 36 39" src="https://github.com/user-attachments/assets/0df40fee-8057-417d-a630-d06426686dcc" />
<img width="813" height="1494" alt="2026-12-05 18 38 55" src="https://github.com/user-attachments/assets/ef694e02-ce66-4fe7-90a2-ab34d77c6d35" />
<img width="451" height="641" alt="2026-12-05 18 35 41" src="https://github.com/user-attachments/assets/c97eabb7-5bda-4635-b277-99728257b23c" />

## Chrome Extensions URL: https://chromewebstore.google.com/detail/nalfldhagemliegeldagklhjmejgbhkl?utm_source=item-share-cb

## Unofficial, not affiliated with Anthropic
