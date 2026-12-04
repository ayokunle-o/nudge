# Nudge

Tap the mic, talk, and Nudge pulls out what you need to remember. It checks in with you
three times a day (morning, afternoon, night) with whatever is still open, and fires
exact reminders for anything you gave a time.

- Voice is sent to Gemini with your own API key (added on first run, or in Settings) and turned into notes.
- Everything is stored on the phone. Nothing else leaves the device.
- Every push to `main` builds a new APK and publishes it under Releases → `latest`.
  Pushes to `redesign` build an APK too, kept under that run's Artifacts in the Actions tab.

## Where things are
- `src/` — the app: `index.html` (markup and icons), `styles.css` (design tokens and components; the point of view is at the top), `app.js` (logic).
- `src/fonts/` — Nunito (variable, OFL licence), bundled so it works offline.
- `android-res/` — launcher icon, notification icon, launch screen and permissions, applied to the generated Android project by `apply.sh`.
- `brand/` — wordmark (ink, paper, yellow), mark and app icon files.

## Run it in a browser
`npm install`, then `npm run preview` and open `www-test/index.html` through any local server
(for example `npx serve www-test`). Calendar is mocked by `test/mock-calendar.js`; notifications only work on the phone.
