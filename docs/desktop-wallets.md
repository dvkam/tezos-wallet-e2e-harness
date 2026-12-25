# Maroni and Amami

Maroni and Amami are Electron desktop wallets that descend from Umami. The harness drives both with one adapter, `e2e/adapters/desktop-adapter.ts`. A wallet is one name in `lib/desktop-wallets.ts`, one pin in `fixtures/<wallet>.json`, one UI profile in `e2e/desktop/profiles.ts` and two three-line spec files. The lifecycle and Tezbox workflows, the driver, the verdicts and the cleanup are shared.

## Pins

| | Maroni | Amami |
| --- | --- | --- |
| Source | `dvkam/maroni` at `095405bcf773cbb3415eb6db9ce7f049f1a1a948` | `melon-dog/amami` tag `v0.20.0`, commit `c2ac5a6817e36d2132005b148a8d3a9342bc1c6583433733550209846d261a83` |
| Package | `maroni_0.1.0_amd64.deb` | `amami_0.20.0_amd64.deb` |
| Archive SHA-256 | `4c7643e38b60307b73fce3ae5cbe0f7dcac8cf1e4c0fb0bb28f09333f0c4b0b7` | `c4d86537efeefebfb684954d4a1f63361ec4188e66b239d43706bcf1ccefa5ef` |
| Where the bytes come from | GitHub Actions artifact of desktop-deb run `51747385570`, or `MARONI_DEB` | GitHub release asset, or `AMAMI_DEB` |
| Executable | `opt/Maroni/@maronidesktop` | `opt/Amami/amami` |
| Chromium reported over CDP | `130.0.6723.137` | `156.0.8078.157` (Electron `45.8.1`) |
| Pairing link | `maroni://?type=tzip10&data=` (the build also accepts `umami://`) | `amami://?type=tzip10&data=` |

The Amami repository uses SHA-256 Git object names, so its commit has 64 hexadecimal digits. The pin check accepts 40 or 64.

GitHub reports the Amami release as not immutable. The pin therefore trusts the SHA-256, not the URL. GitHub's own digest for the asset is the same value.

## How the harness reaches a packaged build

Both builds set `webPreferences.devTools: false`. Amami also flips the Electron fuses that turn off `--inspect` and `ELECTRON_RUN_AS_NODE`. Neither setting stops Chromium's own remote debugging switch. Started with a fresh `--user-data-dir` and `--remote-debugging-port=0`, each build prints `DevTools listening on ws://127.0.0.1:<port>/…` and lists its renderer page (`app://assets/index.html`). The driver reads the port from that line and attaches over CDP. It does not patch either wallet.

Both builds take the single-instance lock. A second process started with the same `--user-data-dir` hands its arguments to the first and exits with code `0`. The driver pairs that way: it starts a second process with the pairing link as its only argument. The first process forwards the link to the page as a `deeplinkURL` message.

Amami cancels every plain `http://` request in a packaged build, and its Add Network form rejects any RPC, TzKT API or TzKT explorer URL that does not start with `https://`. A local Tezbox chain therefore has to be reached over HTTPS, as it is for Maroni.

Amami's main process asks GitHub for a newer release at startup. The harness observes renderer traffic only, so that request is not in the evidence.

## Screens

| Step | Maroni | Amami |
| --- | --- | --- |
| Terms checkbox | Visible checkbox | Hidden input. It still takes focus and toggles on Space |
| Seed phrase words | The dialog's text boxes | `mnemonic-input` test IDs |
| Derivation step | Heading `Derivation Path` | Heading `Derivation Path & Curve`. The default path `m/44'/1729'/?'/0'` and curve `Ed25519 (tz1)` are preselected, and the profile checks that both are shown |
| End of onboarding | Heading `Accounts` | Heading `Accounts` |
| Permission dialog | Text `Permission Request` | Heading `Permission Request` |
| Account field | Text box `address` or `Select Account` | Text box `address` |
| Signing dialog | Header starting `Sign Payload Request` | Heading `Signature request` |
| Operation dialog | Heading `Confirm Transaction` | `TezSignPage` test ID, button `Confirm Transaction` |
| Reject a request | Button `Close` | Button `Close` |
| Network settings | Text `Settings`, then `Network Settings` | Link `Settings`, then button `Network Settings`. The drawer closes with `Close drawer` |

On first start Amami restored two accounts for the public test mnemonic, the fixture address and its second derived address. The permission step selects the fixture address by typing it.

## What each wallet does when a request is closed

Each pin declares this under `rejection`, with a link to the source lines. Every run checks the real wallet against the declaration and records the observed error code and account in `permissionRejectionContract`, `signingRejectionContract` and the Tezbox `rejection` record. The verdict fails if an observed code differs from the pin.

| Request closed | dApp receives | Connection afterwards | Maroni | Amami |
| --- | --- | --- | --- | --- |
| Permission | `NOT_GRANTED_ERROR` | No account. The wallet removes the peer | Observed | Observed |
| Sign payload | `ABORTED_ERROR` | Revoked. The wallet removes the peer, the dApp's active account becomes `null`, and the next request needs a new pairing and permission | Observed | Observed |
| Operation | `ABORTED_ERROR` | Kept. The next operation request reaches the wallet without a new permission | Read from source. Not run on this pin yet | Read from source. Not run yet |

Both wallets behave the same way for permission and signing requests. That is an observation of these two builds, not an assumption: the pin schema accepts only these outcomes, so a build that behaves differently fails its rejection step and cannot be declared without a workflow change.
