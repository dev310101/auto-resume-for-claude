# Changelog

## 1.0.4
- **Detection now matches Claude's real wording**, taken from a screenshot of the live site: `You are out of free messages until 3:00 PM` (above the message box) and `Paused: Your free usage returns at 3:00 PM. Continue then.` (in the thread). Earlier versions only knew "resets …" and never detected these.
- The reset-time parser understands `until …`, `returns at …` and `renews …`.
- A notice that sits in an editable-looking box other than the message box is no longer rejected, and typing mutations are only skipped inside the real message box.
- **Check message box** now treats a Send button that only appears after typing (the live site shows voice buttons while the box is empty) as a valid reaction.
- 7 more unit tests (87 total).

## 1.0.3
- Popup: the header on/off switch (and the countdown ring) no longer visibly slide from their default position every time the popup opens. The switch is hidden and transitions are off until the saved state has been drawn once; clicking it still animates normally.

## 1.0.2
- Fixed a false positive in **Check message box**: it now requires Send to change from disabled to enabled after typing. If Send was already enabled (or missing) the result is reported as inconclusive instead of a pass.
- Package and lockfile versions now match the manifest.
- 2 more unit tests (80 total).

## 1.0.1
- Stricter submit verification: success now requires Claude to start generating **or** the prompt to appear in the conversation. A message box that merely clears is reported as `unconfirmed` and stops for the user instead of counting as sent.
- Added a per-schedule send cooldown (120 s) in the page, as a second guard against a duplicate submit; Resume now and new schedules are unaffected.
- New popup button **Check message box**: types one character, confirms the page's Send button reacts, removes it. Never sends. Reports when the editor ignores programmatic typing.
- `npm test` now stops with a clear message if `npm install` has not been run (jsdom is a dev dependency).
- 4 new unit tests (78 total).

## 1.0.0
- First release.
