# Temple through Beacon default picker

For each of `stable` and `candidate`, run the signing check in a fresh visible browser and inspect `result.json`, `picker.json`, and the post-onboarding trace under the printed report directory:

```sh
DISPLAY=:0 TEMPLE_STORE_CHROME=/absolute/path/to/chrome npm run temple:picker -- --lane stable
DISPLAY=:0 TEMPLE_STORE_CHROME=/absolute/path/to/chrome npm run temple:picker -- --lane candidate
```

Click Add to Chrome on the listing and confirm Add extension in Chrome's native prompt. Do not import a wallet yourself. If Chrome for Testing shows a promotion over the listing, dismiss it before clicking Add to Chrome. The runner waits for the official Temple extension `ookjlbkiijinhpmnjffcofjonbfbgaoc` and verifies that Chrome recorded an internal Web Store installation before importing the public signing fixture. It records the observed browser and extension versions.

Without `TEMPLE_STORE_CHROME`, first run `npm run wallet:acquire` and run `xvfb-run -a npm run temple:picker -- --lane stable`, then repeat for `candidate`. That mode loads a release archive unpacked, not a Chrome Web Store install. The GitHub release archive has no manifest key and receives an unpacked extension ID, so Beacon may offer Install extension instead of Use Extension. Treat that as a picker failure instead of substituting custom pairing. A Chrome Web Store archive loaded unpacked also does not qualify as a Store installation.

Only an independently verified signature of the exact challenge with a rejected changed-payload control qualifies. A failure captures the picker, the approval prompt when present, and the trace after onboarding. Inspect raw evidence for secrets before sharing.
