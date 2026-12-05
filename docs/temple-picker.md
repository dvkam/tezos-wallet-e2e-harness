# Temple through Beacon's default picker

For each of `stable` and `candidate`, run the signing smoke in a fresh visible browser and check `result.json`, `picker.json` and the post-onboarding trace under the printed report directory:

```sh
DISPLAY=:0 TEMPLE_STORE_CHROME=/absolute/path/to/chrome npm run temple:picker -- --lane stable
DISPLAY=:0 TEMPLE_STORE_CHROME=/absolute/path/to/chrome npm run temple:picker -- --lane candidate
```

Click **Add to Chrome** on the listing and confirm **Add extension** in Chrome's native prompt. Do not import a wallet yourself. If Chrome for Testing shows a Chrome promotion over the listing, dismiss it before clicking Add to Chrome. The runner waits for the official Temple extension (`ookjlbkiijinhpmnjffcofjonbfbgaoc`) and verifies Chrome recorded an internal Web Store installation before importing the public signing fixture. It records the observed browser and extension versions.

Without `TEMPLE_STORE_CHROME`, first run `npm run wallet:acquire` and use `xvfb-run -a npm run temple:picker -- --lane stable` (then candidate). This is a **release archive loaded unpacked**, not a Store install. The GitHub release archive has no manifest key and gets an unpacked extension ID; Beacon may offer **Install extension** instead of **Use Extension**. This is a picker failure, not a reason to substitute custom pairing. A Store-derived archive loaded unpacked would also not qualify as a Store installation.

Only an independently verified signature of the exact challenge with a rejected changed-payload control qualifies. A failure captures the picker, approval prompt if present, and trace after onboarding; inspect raw evidence before sharing.
