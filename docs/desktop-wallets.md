# Maroni and Amami

Maroni and Amami are Electron desktop wallets that descend from Umami. The harness drives both with one adapter, `e2e/adapters/desktop-adapter.ts`. A wallet is one name in `lib/desktop-wallets.ts`, one pin in `fixtures/<wallet>.json`, one UI profile in `e2e/desktop/profiles.ts` and two three-line spec files. The lifecycle and Tezbox workflows, the driver, the verdicts and the cleanup are shared.

## Pins

| | Maroni | Amami |
| --- | --- | --- |
| Source | `dvkam/maroni` at `095405bcf773cbb3415eb6db9ce7f049f1a1a948` | `melon-dog/amami` tag `v0.20.0`, commit `c2ac5a6817e36d2132005b148a8d3a9342bc1c6583433733550209846d261a83` |
| Package | `maroni_0.1.0_amd64.deb` | `amami_0.20.0_amd64.deb` |
| Archive SHA-256 | `4c7643e38b60307b73fce3ae5cbe0f7dcac8cf1e4c0fb0bb28f09333f0c4b0b7` | `c4d86537efeefebfb684954d4a1f63361ec4188e66b239d43706bcf1ccefa5ef` |
| Where the bytes come from | Asset of the `test-build-095405b` prerelease, or `MARONI_DEB` | GitHub release asset, or `AMAMI_DEB` |
| Executable | `opt/Maroni/@maronidesktop` | `opt/Amami/amami` |
| Chromium reported over CDP | `130.0.6723.137` | `156.0.8078.157` (Electron `45.8.1`) |
| Pairing link | `maroni://?type=tzip10&data=` (the build also accepts `umami://`) | `amami://?type=tzip10&data=` |

The Amami repository uses SHA-256 Git object names, so its commit has 64 hexadecimal digits. The pin check accepts 40 or 64.

GitHub reports the Amami release as not immutable. The pin therefore trusts the SHA-256, not the URL. GitHub's own digest for the asset is the same value.

## Embedded Taquito and Beacon releases

The consumer lane picks the dApp's Taquito and Beacon packages. The wallet side is whatever the packaged app was built with, so each pin records it under `embeddedSdk` and every verification reads it back out of the package.

| | Maroni | Amami |
| --- | --- | --- |
| Taquito | `25.2.0`, commit `e965b3c280d7cba0ab4556b64026719882514956` | `25.2.0`, commit `e965b3c280d7cba0ab4556b64026719882514956` |
| Beacon SDK | `@ecadlabs/beacon-wallet` `4.9.0-ecad` | `@tezos-x/octez.connect-wallet` `5.0.6` |
| Relay hosts in the bundle | `beacon-node-1.octez.io` to `beacon-node-8.octez.io` | the same eight |

That Taquito commit is the `v25.2.0` tag.

`scripts/desktop_artifact.py` reads `resources/app.asar` from the extracted tree, after it has compared that tree with the Debian archive, and scans every `build/**/*.js` file in it for three things:

- Taquito's generated `VERSION = { commitHash, version }` object
- the Beacon `SDK_VERSION` constant, which sits next to `NOTIFICATION_ORACLE_URL` in the SDK's constants module
- every `beacon-node-<n>.<domain>` host name

Verification fails unless the bundle holds exactly one Taquito release, exactly one Beacon SDK release and exactly the pinned relay hosts, all equal to the pin. A second copy of either SDK at another version fails it. The package name is checked too. Amami ships `node_modules/@tezos-x/octez.connect-wallet/package.json` inside the archive, and its version must match. Maroni ships only the bundle, which carries the app manifest's `"@ecadlabs/beacon-wallet": "4.9.0-ecad"` entry.

The verified values are part of the artifact record in `result.json` and every `measurement.json`. The verdict's artifact schema requires them to equal the pin, so evidence from a build with other SDKs cannot qualify a row.

The check runs before and after every wallet run and at every wallet launch. It reads the constants the SDKs compile in. It does not prove that no other code path bypasses them.

## Where the bytes come from

Each pin names a release asset in `url`. The pin check accepts only a download URL of a release in the repository the pin names as its source, ending in the pinned archive name. `<wallet>:acquire` looks for the archive in this order:

1. `MARONI_DEB` or `AMAMI_DEB`, a local copy.
2. `.artifacts/<wallet>/<archive SHA-256>/<archive>`, from an earlier acquire.
3. The `url`. The download is kept only when its SHA-256 equals the pin.

Maroni's asset is in the `test-build-095405b` prerelease of `dvkam/maroni`. Two CI builds of commit `095405b` produced different archives (`84d7cbe2…` and `4c7643e3…`), so a rebuild cannot stand in for the pinned bytes: the pin is the archive digest, and a new archive needs a new pin and a new ambient baseline review.

## How the harness reaches a packaged build

Both builds set `webPreferences.devTools: false`. Amami also flips the Electron fuses that turn off `--inspect` and `ELECTRON_RUN_AS_NODE`. Neither setting stops Chromium's own remote debugging switch. Started with a fresh `--user-data-dir` and `--remote-debugging-port=0`, each build prints `DevTools listening on ws://127.0.0.1:<port>/…` and lists its renderer page (`app://assets/index.html`). The driver reads the port from that line and attaches over CDP. It does not patch either wallet.

Both builds take the single-instance lock. A second process started with the same `--user-data-dir` hands its arguments to the first and exits with code `0`. The driver pairs that way: it starts a second process with the pairing link as its only argument. The first process forwards the link to the page as a `deeplinkURL` message.

Amami cancels every plain `http://` request in a packaged build, and its Add Network form rejects any RPC, TzKT API or TzKT explorer URL that does not start with `https://`. A local Tezbox chain therefore has to be reached over HTTPS, as it is for Maroni.

Amami's main process asks GitHub for a newer release at startup. The harness observes renderer traffic only, so that request is not in the evidence.

## Transport

The desktop wallet workflows use one transport: a Beacon P2P pairing request, handed to the wallet as a deep link and answered over a Matrix relay. Each attempt records it:

```json
"transport": { "kind": "matrix-p2p", "pairings": [{ "type": "p2p-pairing-request", "version": "3", "relayServer": "beacon-node-4.octez.io" }] }
```

The runner decodes each pairing descriptor the dApp publishes (Base58Check over JSON) itself and keeps only these public fields. A lifecycle attempt pairs four times, once for each permission request. A Tezbox transfer pairs once. The verdict requires that count, the `p2p-pairing-request` type, a relay from the pin, and at least one wallet request to a pinned relay's `/_matrix/client/` API. Relay discovery (`/_synapse/client/beacon/info`) alone does not count.

No workflow drives WalletConnect or postMessage:

- **WalletConnect.** Both packaged apps contain WalletConnect code (`wss://relay.walletconnect.org` is in the Maroni bundle, and Amami depends on `@reown/walletkit`). The harness has no workflow that pairs either wallet that way, and I have not established how either desktop UI starts such a pairing.
- **postMessage.** Beacon's postMessage transport links a page to a browser extension. A desktop wallet has no such channel.

The release matrix carries both as explicit `unsupported` rows for each wallet.
## Tezbox over HTTPS without a privileged port

Both wallets need an HTTPS RPC URL, and neither network form has a separate port field. Earlier the harness bound its HTTPS proxy to `127.0.0.1:443`, which needs `authbind` or root. It no longer does.

- The proxy listens on a loopback port the system picks.
- The wallet is given `https://tezbox.test/<wallet>`, with no port, in its own Add Network form.
- The wallet process starts with `--no-proxy-server --host-resolver-rules=MAP tezbox.test 127.0.0.1:<port>`. Chromium accepts a port in the replacement. The URL keeps the default HTTPS port and the connection goes to the proxy.
- The proxy's certificate is issued for `tezbox.test` by a CA created for the run. `certutil` adds that CA to an NSS store inside the test profile. Chromium verifies the chain and the host name as usual.

Nothing turns a certificate check off. `tests/desktop-https-proxy.test.ts` fails if any desktop wallet source contains a switch that would (`--ignore-certificate-errors`, `--allow-insecure-localhost`, `rejectUnauthorized`, `NODE_TLS_REJECT_UNAUTHORIZED`, `setCertificateVerifyProc`, a `certificate-error` handler and others), or mentions `authbind` or port 443. The same test connects to the real proxy and checks that a client without the run CA, or one asking for another host name, is refused.

Tezbox evidence records `httpsProxy: { host, address, port }`. The verdict rejects a port below 1024 and any address but `127.0.0.1`.

The harness relies on the resolver rule only for the requests the wallet page makes: its RPC calls and its TzKT reads.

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

## Why the Maroni profile uses locators and not `window.maroniApi`

Decision: the harness keeps driving Maroni with Playwright role, label and test ID locators over CDP. It does not call `window.maroniApi`.

What the API is, on the pinned build (probed over CDP on archive `4c7643e3…`, and read from source at `095405b`):

- It exists. Its methods are `list`, `target`, `invoke`, `setValue`, `press`, `pressKey`, `pressGlobalKey`, `hover`, `scroll`, `setFiles`, `commands`, `dispatch`, `state` and `subscribe`.
- `commands()` returns 12 commands: `nav.home`, `nav.tokens`, `nav.nfts`, `nav.activity`, `app.status`, `wallet.lock`, `receive.open`, `send.open`, `search.open`, `batch.open`, `activity.openExport` and `security.open`. Maroni's source says of them that none signs, sends, reveals a secret or changes a setting.
- `state()` returns counters and flags. Before onboarding it returned `isOnboarded: false, accountCount: 0, vaultLocked: true`. After, `isOnboarded: true, accountCount: 2, vaultLocked: false`. `dispatch('app.status')` returned `screen: "home", isLocked: false, network: "mainnet", accountCount: 2`.
- `list()` returns every interactive element on the page with a role, a label and an id. On the seed phrase screen it returned 20 controls.

Why it does not replace the locators:

1. **No command does what the workflows need.** Importing a seed phrase, allowing or closing a permission request, signing, closing a signing request and adding a network have no command. That is Maroni's design, so it will not change by accident.
2. **Control ids are not addresses.** An id is `control-<random 128-bit value>-<n>`. The random part is new on every page load and `n` follows the order in which `list()` first saw the element. A driver cannot name a control ahead of time. It has to search `list()` by role and label, which are the same two keys a Playwright locator uses. The API adds a step and no stability.
3. **The secret fields are not told apart.** `list()` reported the twelve seed phrase inputs as twelve controls with role `text` and the one label `Seed phrase word`. They can only be picked by position, as now.
4. **`invoke` and `setValue` send synthetic events.** A person's click is a trusted browser event, and so is a Playwright click over CDP. `invoke` calls `element.click()` and dispatches untrusted events. An untrusted `invoke` of `Submit` did complete onboarding in the probe, so it works today, but Maroni reads `event.isTrusted` in several places (form controls, command confirmation, the idle lock), and Maroni's own end-to-end driver uses `target(id)` only to find an element and then clicks it with Playwright. A release gate should send the input a person sends. Playwright also refuses to click a control that is hidden, disabled or covered by another element. `invoke` checks that the control is enabled and not hidden, and not whether a person could reach it.
5. **Amami has no such API.** One adapter drives both wallets through one mechanism. Using `maroniApi` would give Maroni a second mechanism that Amami cannot share, and a difference between the two wallets' results could then come from the driver.
6. **It would put Maroni's automation layer inside the thing under test.** A bug in `maroniApi` would look like a wallet failure, and a real UI fault could be bypassed.

What would change the decision: a command for each wallet-side step that goes through the same confirmation a person gives, or stable control names. Neither exists at `095405b`.

`state()` is a sound way to observe the app without reading its text. The workflows do not need it today: they already wait on the wallet's own headings and on the dApp's results. `tests/desktop-wallets.test.ts` fails if the desktop wallet sources start calling `maroniApi`, so a change here has to be deliberate.

## What each wallet does when a request is closed

Each pin declares this under `rejection`, with a link to the source lines. Every run checks the real wallet against the declaration and records the observed error code and account in `permissionRejectionContract`, `signingRejectionContract` and the Tezbox `rejection` record. The verdict fails if an observed code differs from the pin.

| Request closed | dApp receives | Connection afterwards | Maroni | Amami |
| --- | --- | --- | --- | --- |
| Permission | `NOT_GRANTED_ERROR` | No account. The wallet removes the peer | Observed | Observed |
| Sign payload | `ABORTED_ERROR` | Revoked. The wallet removes the peer, the dApp's active account becomes `null`, and the next request needs a new pairing and permission | Observed | Observed |
| Operation | `ABORTED_ERROR` | Kept. The next operation request reaches the wallet without a new permission | Read from source. Not run on this pin yet | Read from source. Not run yet |

Both wallets behave the same way for permission and signing requests. That is an observation of these two builds, not an assumption: the pin schema accepts only these outcomes, so a build that behaves differently fails its rejection step and cannot be declared without a workflow change.

## Amami findings

These come from four lifecycle attempts on the `candidate` lane: one exploratory attempt (`amami-lifecycle-A3xiVR`, which completed all nine steps) and run `amami-lifecycle-2II2LF` at harness commit `a7505fd` (before this branch was rebased), where none of the three attempts passed. They are wallet and relay results. The verdict is unchanged.

### A rejected signature can leave the dApp request pending for ever

Attempts 0 and 1 of `amami-lifecycle-2II2LF` stopped at `signing rejected; wallet revokes connection as declared`. The signing dialog was closed, and 45 seconds later the dApp's `requestSignPayload` was still pending. The wallet had no health finding in attempt 0.

Cause, from the wallet's network trace and the packaged SDK:

- Amami answers a closed signing dialog with `await WalletClient.respond({ errorType: ABORTED_ERROR })` and then `await removePeer(senderId)`, which sends a disconnect message.
- In `@tezos-x/octez.connect-wallet` 5.0.6, `respond` hands the message to `OutgoingResponseInterceptor`, which calls `interceptorCallback(response)` without awaiting it. `respond` therefore resolves before the message is sent.
- The error response and the disconnect leave as two Matrix `PUT …/send/m.room.message/…` requests that start 0 to 25 ms apart. The relay may order them either way.
- When the disconnect is ordered first, the dApp drops the peer and never settles the request.

Measured start-to-start gaps between the two sends: 1 ms and 25 ms in the attempt that passed, 0 ms and 13 ms in the two that failed. In the two Maroni attempts examined (`maroni-lifecycle-0kSbpo`, attempts 0 and 1) the smallest gap between two consecutive wallet sends was 135 ms and 149 ms, because `@ecadlabs/beacon-wallet` 4.9.0-ecad awaits `interceptorCallback` at every call site.

The same pair of calls follows a closed permission dialog. Every dApp permission request in these attempts did receive `NOT_GRANTED_ERROR`.

To reproduce: pair a dApp with Amami 0.20.0 over Matrix P2P, grant permission, request a signature, close the `Signature request` dialog. `xvfb-run -a npm run amami:lifecycle -- --lane candidate` does this in step 8.

Two things could each fix it: the wallet SDK awaiting the send inside `respond`, and the dApp SDK rejecting its open requests when the peer disconnects. The second is worth checking on the `remote` lane, which has not been run against Amami.

### A second room invite is refused

After creating a pairing room, which already invites the dApp, octez.connect 5.0.6 invites the dApp again whenever its local room state does not yet list the dApp as a member (`sendPairingResponse` in `octez.connect-transport-matrix`). If the dApp has joined in the meantime the relay answers `403`. The SDK logs the error and carries on, and pairing completes.

The harness records the `POST …/invite` `403` and the matching Chromium console error as wallet request-handling findings. Only wallet `GET` failures can be baselined, so one such finding makes the attempt `workflow-passed-with-wallet-findings`. It happened in one of four pairings in `amami-lifecycle-A3xiVR` and once in attempt 1 of `amami-lifecycle-2II2LF`. `@ecadlabs/beacon-wallet` 4.9.0-ecad has no second invite.

### A relay that fails a room request stops the pairing

In attempt 2 of `amami-lifecycle-2II2LF`, `beacon-node-4.octez.io` failed two wallet requests with `net::ERR_FAILED` and no CORS headers: the second invite after 5.8 s and, in the next pairing, `createRoom` after 6.9 s. The wallet did not try again, sent no pairing response, and the dApp's permission request timed out after 90 s in step 9. This is a relay failure. The wallet's part is that one failed `createRoom` ends the pairing.
