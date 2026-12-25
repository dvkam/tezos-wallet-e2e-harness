# Wallet release matrix

Declare the matrix before collecting local acceptance evidence. Each platform needs the following rows on both the `stable` and `candidate` consumer locks. CI does not qualify a wallet.

| Distribution | Required workflow | Attempts |
| --- | --- | ---: |
| Pinned unpacked Temple | Lifecycle | 3 |
| Genuine Chrome Web Store installation | Default-picker signing check | 1 |
| Pinned unpacked Temple | Tezbox network proof | 1 |
| Pinned unpacked Temple | Transfer on a separate fresh Tezbox chain | 1 |
| Pinned unpacked Temple | Shadownet read-only network proof | 1 |
| Pinned unpacked Temple | Bounded Shadownet transfer | 1 |
| Pinned Kukai production source build | Lifecycle | 3 |
| Pinned Kukai production source build | Tezbox transfer | 1 |
| Pinned Kukai production source build | Bounded Shadownet transfer | 1 |
| Pinned Maroni Linux amd64 package, Matrix P2P | Permission, signing, disconnect and rejection recovery | 3 |
| Pinned Maroni Linux amd64 package, Matrix P2P | Tezbox transfer | 1 |
| Pinned Maroni Linux amd64 package, Matrix P2P | Bounded Shadownet transfer | 1 |
| Pinned Amami Linux amd64 package, Matrix P2P | Permission, signing, disconnect and rejection recovery | 3 |
| Pinned Amami Linux amd64 package, Matrix P2P | Tezbox transfer | 1 |
| Pinned Amami Linux amd64 package, Matrix P2P | Bounded Shadownet transfer | 1 |

Maroni and Amami rows name their transport. Each wallet also has one row for WalletConnect and one for postMessage. No workflow drives those transports, so the evaluator reports both rows as `unsupported` with the reason, whatever the manifest says. They are `diagnostic` rows: every verdict lists them and none decides it. Temple and Kukai rows do not record a transport yet.

A lifecycle bundle counts as one row. It requires three attempts with no skips or retries. You can declare the Temple request-type suite as optional or diagnostic. The report includes its result, but it cannot change the release verdict. Hosted deployments and WalletConnect under the audit override do not qualify these rows.

## Soak evidence

Three attempts qualify a row. They say little about how often it fails. For that, run a larger sample and summarize it:

```bash
xvfb-run -a npm run temple:lifecycle -- --lane candidate --repeats 20
node scripts/soak-report.ts reports/temple-lifecycle-EXAMPLE --out soak-temple-candidate.json
```

`soak-report.ts` takes one or more lifecycle run directories of the same wallet and lane, with any attempt counts. Give each run once. The totals follow the counts Playwright recorded, so an attempt that hit its time limit and left no measurement is a failure, and so is one that failed after its last step. A run that ended before its first attempt has no lifecycle result and is refused. A passed attempt is a passed workflow: it can still carry blocking findings, which the report lists apart. The command exits 0 whatever the pass rate is, and 2 when it cannot read the runs. It never replaces an existing `--out` file. The report gives the pass rate, duration percentiles for each step, failure fingerprints with their rates, and ambient drift: which background service failures appear in every attempt and which come and go, by origin. Percentiles are observed values by nearest rank. Runs from different source snapshots or wallet artifacts are allowed and flagged with `sameSource: false`.

A soak report carries `kind: "soak"` and `qualifies: false`. You may link it under `evidence` of a row. The evaluator never reads it. A run directory with any attempt count other than three fails its lifecycle row, and so does a directory that holds only a soak report. `tests/soak-report.test.ts` pins both.

## Qualification state

The table records known blockers, not verdicts for a new declaration. Without evidence, a row evaluates as `unrun`.

| Wallet | Stable | Candidate |
| --- | --- | --- |
| Temple | No clean lifecycle qualification. The recorded run stopped at disconnect. | All lifecycle attempts completed in the recorded comparison. Signing metadata and wallet findings still block qualification. |
| Kukai | The pinned build completed the lifecycle in the documented comparison. Beacon request handling findings still block qualification. | The same build completed the lifecycle. The same class of findings still blocks qualification. |
| Maroni | Not run. | No qualifying bundle. `maroni-lifecycle-0kSbpo` completed three clean attempts before its baseline entry existed. `maroni-lifecycle-HXJA9A`, the one run since, completed three attempts with one wallet console error on a heavily loaded host. |
| Amami | Not run. | No qualifying bundle. None of the three attempts in `amami-lifecycle-2II2LF` passed. See [the Amami findings](desktop-wallets.md#amami-findings). |

The release evaluator does not yet accept qualification reports from `temple:picker` for `store-signing` or from `temple:shadownet:transfer` for `shadownet-transfer`. A Store-derived unpacked copy cannot qualify the Store row.

The [Kukai Tezbox variant](kukai.md#local-tezbox-source-variant) has a different build manifest and does not qualify the pinned production build. Kukai has no bounded Shadownet transfer runner. Neither Maroni nor Amami has one either, so the evaluator reports their Shadownet rows as blocked. It does evaluate their Tezbox transfer rows. Record these rows as blocked or unsupported with a reason. The [ambient baseline](ambient-baseline.md) lists reviewed findings by artifact hash. Findings outside that list still block qualification.

## Declare, run, and evaluate

1. Run `npm run consumer:check -- --lane stable` and `npm run consumer:check -- --lane candidate` from a clean checkout on each platform. These checks identify the inputs. They do not count as acceptance evidence. Read `harnessCommit`, `sourceSha256`, `os` and `node` from `result.json`. Read `npm`, `manifestSha256` and `lockSha256` from `installed-graph.json`. Compute `installedSha256` with `node scripts/release-matrix.ts graph-hash <installed-graph.json>`. Compute `adapterSourceSha256` with `node scripts/release-matrix.ts adapter-source-hashes <source-files.json>` using the same checkout. Each adapter snapshot includes its Playwright config. Maroni and Amami share `playwright.desktop.config.ts`, so their two hashes are equal.

2. Record the exact output of Playwright Chromium's `--version` and the intended Chrome Store browser, Temple version and extension ID. Set `kukaiFilesSha256` to the `filesSha256` from `npm run --silent kukai:verify`. Use the same verified production build on both locks. A rebuild can change that digest. The Maroni and Amami pins come from `fixtures/maroni.json` and `fixtures/amami.json` and only qualify on Linux x64. Declare every platform you intend to claim. The [second physical host check](https://github.com/dvkam/tezos-wallet-e2e-harness/issues/19) is separate.

3. Prepare a private plan JSON. Replace the values in angle brackets:

   ```json
   {
     "harnessCommit": "<commit>",
     "sourceSha256": "<snapshot SHA-256>",
     "adapterSourceSha256": {"kukai": "<Kukai snapshot SHA-256>", "maroni": "<desktop snapshot SHA-256>", "amami": "<desktop snapshot SHA-256>"},
     "pinnedWallet": {"name": "Temple", "version": "<baseline version>", "sha256": "<baseline archive SHA-256>"},
     "storeWallet": {"name": "Temple", "version": "<intended Store version>", "extensionId": "<official extension ID>"},
     "targets": [{
       "id": "linux-x64",
       "os": {"type": "Linux", "release": "<kernel release>", "architecture": "x64"},
       "node": "<exact Node version>",
       "npm": "<exact npm version>",
       "chromium": "<Chromium --version output>",
       "storeBrowser": "<exact Chrome channel/version>",
       "kukaiFilesSha256": "<Kukai production build inventory SHA-256>",
       "graphs": {
         "stable": {"manifestSha256": "<hash>", "lockSha256": "<hash>", "installedSha256": "<hash>"},
         "candidate": {"manifestSha256": "<hash>", "lockSha256": "<hash>", "installedSha256": "<hash>"}
       },
       "requests": "diagnostic"
     }]
   }
   ```

   Run `node scripts/release-matrix.ts declare plan.json > declared.json`. The command checks the consumer locks and Temple pin against the checkout. Keep the declaration unchanged. Write these files inside the ignored `reports/` directory or outside the checkout. The evaluator rejects reports from a dirty checkout.

4. Run the applicable Temple commands and run `npm run kukai:lifecycle`, `npm run maroni:lifecycle`, `npm run amami:lifecycle`, `npm run maroni:tezbox` and `npm run amami:tezbox` on each lock. In the evidence manifest, give each row at most one result. Report directories can use absolute paths or paths relative to the manifest:

   ```json
   [
     {"row": "linux-x64/stable/lifecycle", "status": "reported", "directory": "temple-lifecycle-EXAMPLE", "evidence": ["temple-lifecycle-EXAMPLE/result.json"], "inspection": "private"},
     {"row": "linux-x64/stable/kukai/lifecycle", "status": "reported", "directory": "kukai-lifecycle-EXAMPLE", "evidence": ["kukai-lifecycle-EXAMPLE/result.json"], "inspection": "private"},
     {"row": "linux-x64/stable/maroni/lifecycle", "status": "reported", "directory": "maroni-lifecycle-EXAMPLE", "evidence": ["maroni-lifecycle-EXAMPLE/result.json"], "inspection": "private"},
     {"row": "linux-x64/stable/maroni/transfer", "status": "reported", "directory": "maroni-tezbox-transfer-EXAMPLE", "evidence": ["maroni-tezbox-transfer-EXAMPLE/result.json"], "inspection": "private"},
     {"row": "linux-x64/stable/store-signing", "status": "unsupported", "reason": "Genuine Store provisioning is not available on this platform"},
     {"row": "linux-x64/stable/shadownet-transfer", "status": "blocked", "reason": "Dedicated funded credentials and reconciliation runner are not ready"}
   ]
   ```

   For `failed`, `blocked`, `unsupported` and `unrun` entries, include a reason and any `evidence` or `reconciliation` links. A missing entry is `unrun`.

5. Run `node scripts/release-matrix.ts evaluate declared.json evidence.json > verdict.json`. Exit `0` means all required rows passed. Exit `1` means the matrix is `not-green`. Exit `2` means the command, declaration or manifest was invalid. The verdict reports protocol, operation, wallet health, dApp health and RPC separately. An applied operation does not override a health failure.

## What the evaluator checks

The evaluator reads the saved result, installed graph, source snapshot, and lockfile evidence from the report directory. It matches those inputs against the declaration and selects the raw workflow files. It does not accept a summary in place of a raw artifact. A missing file or a mismatch cannot yield a passing row.

- Temple uses the pinned archive identity recorded by the runner and recomputes the verdict from the raw workflow files.
- Kukai requires all three raw `measurement.json` and `artifact.json` pairs. The evaluator hashes each saved manifest and its file inventory. All three attempts must match the production build identity declared for the platform and the verification recorded before and after the run.
- Maroni and Amami lifecycle rows require all three raw `measurement.json` files. Each one must name the row's wallet and contain verification of that wallet's pinned archive and extracted files. Its archive, tree and executable identities must match the runner's verification before and after the run. A report from one desktop wallet cannot qualify the other's row.
- Maroni and Amami transfer rows require the one raw `measurement.json` of a Tezbox run. The evaluator recomputes the Tezbox verdict from it with the run's chain identity and verified artifact, and compares the result with what the runner reported. A pass needs one applied receipt, one wallet injection, the recipient balance delta and clean wallet and dApp RPC calls. Two rows cannot share a chain.
- Every Maroni and Amami row requires the evidence to show its transport. For Matrix P2P that means each pairing request the dApp published, decoded by the runner, is a `p2p-pairing-request` naming a relay host from the pin, there are as many as the workflow makes, and the wallet itself called a pinned relay's Matrix client API.

The evaluator recomputes each workflow verdict. The unit test covers all five outcomes and three priorities on matrices of up to three rows. The test does not establish Store provenance or live transfer behavior.

These checks verify the saved evidence against the declaration. They do not rebuild Kukai, re-extract any wallet archive or prove that a report from an untrusted source came from a real run.

## Bundle a run

A report directory is a set of loose local files. Bundle a run before you archive it or hand it to a reviewer:

```bash
jq -c '[.mnemonic]' fixtures/account.json | node scripts/evidence-bundle.ts create reports/temple-lifecycle-EXAMPLE --out bundles
node scripts/evidence-bundle.ts verify bundles/<sha256>.tar
```

`create` scans first. Pass every secret the run could have seen as a JSON array on standard input, never as arguments. The scan looks for those values, also as JSON and URLs write them, and for the shapes of Tezos secret keys, private key blocks, GitHub, npm, AWS and Slack tokens and bearer tokens. It covers every path, every file and every entry of a ZIP file such as a Playwright trace, also when ZIP files are nested. If anything matches, the command exits `1`, names the file, the ZIP entry and the pattern, never the value, and writes nothing.

A ZIP file must be complete. One that was cut off, such as the trace of a killed run, or that holds data its directory does not list, cannot be scanned in full. The command then exits `2` and writes nothing.

One bearer token is allowed: the session of a Beacon peer at its Matrix relay, which every trace of a relayed run holds. It belongs to an identity that Beacon creates for the run. The scan cannot check that. Bundle only runs that used the runner's fresh profiles, and treat a counted session as usable by whoever gets the bundle until the relay ends it. `secretScan.beaconSessions` in the manifest counts them.

The scan does not find text in images, encoded copies such as base64, gzip or UTF-16, a value split over lines, `Basic` credentials or cookies. Wallet traces hold cookies and `Basic` headers of the wallet's own services. Look at a bundle before you hand it to someone else.

The bundle is a plain tar file named after the SHA-256 of its bytes. It starts with `manifest.json`, which lists the path, SHA-256 and size of every file, the run identity from `result.json` and the scan that passed. Entries are sorted by path and have fixed metadata, so the same run directory always gives the same bundle. The run directory must hold only regular files, and the bundle must be written outside it.

`verify` recomputes the digest from the name, reads the tar, checks every file against the manifest, refuses extra, missing or reordered entries, compares the run identity with `result.json`, looks for the secret shapes again and rebuilds the archive to confirm its canonical form. It exits `0` only if all of that holds. That proves the archive is whole and consistent, not who made it: compare the digest with one you got from the author. Nothing is uploaded by either command.

## Retain and inspect evidence

- Use a private report directory for the release. Set a size budget before capture, such as 2 GiB for working copies, and check usage before each run. If pending reconciliation leaves no room, do not start another capture. The evaluator limits input size and retains no files. Keep one current verdict per declaration.
- Archive the declaration, verdict and referenced evidence in private storage. Verify the archive before removing any local copy. Remove only named, completed runs you own. Never delete `reports/` with a wildcard or modify other runs. Keep pending submission and receipt evidence until reconciliation and archival. Never retry an uncertain live submission or reuse its account before reconciliation.
- Inspect traces, screenshots, logs and reports for secrets before sharing. `scripts/scan-wallet-evidence.py` accepts a JSON array of expected secret strings on standard input. Never put them in command arguments. A scan does not prove that evidence contains no secrets. Mark evidence `reviewed` only after inspection and share only the inspected and sanitized material. The `reviewed` field does not sanitize files or authorize uploads.
