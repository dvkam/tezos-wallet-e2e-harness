# Temple release matrix

The release matrix records local release evidence, not CI status. Declare the matrix before collecting acceptance runs. For each declared platform, both `stable` and `candidate` locked graphs require these six rows:

| Distribution | Required workflow | Attempts |
| --- | --- | ---: |
| Pinned unpacked Temple | Lifecycle | 3 |
| Genuine Chrome Web Store installation | Default-picker signing check | 1 |
| Pinned unpacked Temple | Tezbox network proof | 1 |
| Pinned unpacked Temple | Transfer on a separate fresh Tezbox chain | 1 |
| Pinned unpacked Temple | Shadownet read-only network proof | 1 |
| Pinned unpacked Temple | Bounded Shadownet transfer | 1 |

The three-attempt lifecycle bundle counts as one row, and no attempt may be skipped or retried. You may also declare the Temple request-type suite as optional or diagnostic on each platform. Diagnostic results stay visible in the report without changing release status. Hosted deployments do not attest the local lockfile. Kukai and Umami remain outside this matrix until they pass their qualification gates, and WalletConnect under the audit override is not a qualified lane.

## Declare, run, and evaluate

1. From a clean checkout on each platform, run `npm run consumer:check -- --lane stable` and `npm run consumer:check -- --lane candidate` to collect preflight identities. Those runs are preflight data, not acceptance evidence. Read `harnessCommit`, `sourceSha256`, `os`, and `node` from `result.json`, and read `npm`, `manifestSha256`, and `lockSha256` from `installed-graph.json`. Compute `installedSha256` with `node scripts/release-matrix.ts graph-hash <installed-graph.json>`. Record the exact `--version` output of Playwright Chromium plus the intended Chrome Store browser and Temple version and extension ID. Declare every platform you intend to claim. Verification on a second contributor or physical host is a separate gate tracked in [#19](https://github.com/dvkam/tezos-wallet-e2e-harness/issues/19).

2. Prepare a private plan JSON file using this structure, replacing angle-bracket placeholders with real values:

   ```json
   {
     "harnessCommit": "<commit>",
     "sourceSha256": "<snapshot SHA-256>",
     "pinnedWallet": {"name": "Temple", "version": "<baseline version>", "sha256": "<baseline archive SHA-256>"},
     "storeWallet": {"name": "Temple", "version": "<intended Store version>", "extensionId": "<official extension ID>"},
     "targets": [{
       "id": "linux-x64",
       "os": {"type": "Linux", "release": "<kernel release>", "architecture": "x64"},
       "node": "<exact Node version>",
       "npm": "<exact npm version>",
       "chromium": "<Chromium --version output>",
       "storeBrowser": "<exact Chrome channel/version>",
       "graphs": {
         "stable": {"manifestSha256": "<hash>", "lockSha256": "<hash>", "installedSha256": "<hash>"},
         "candidate": {"manifestSha256": "<hash>", "lockSha256": "<hash>", "installedSha256": "<hash>"}
       },
       "requests": "diagnostic"
     }]
   }
   ```

   Run `node scripts/release-matrix.ts declare plan.json > declared.json` and leave `declared.json` unchanged. Keep these files under the ignored `reports/` directory or outside the checkout because a dirty source tree is not an attested run. The command checks the declaration against the current checkout lockfiles and pinned archive.

3. Run the Temple npm commands on each graph. Write an evidence manifest as a JSON array mapping each declared row ID to one result. For a native runner report, pass the report directory relative to the manifest or as an absolute path. The evaluator reads the saved result, installed graph, source snapshot, and lockfile evidence from that directory and selects the matching artifact. For non-runner outcomes, record a reason and any evidence or reconciliation references:

   ```json
   [
     {"row": "linux-x64/stable/lifecycle", "status": "reported", "directory": "temple-lifecycle-EXAMPLE", "evidence": ["temple-lifecycle-EXAMPLE/result.json"], "inspection": "private"},
     {"row": "linux-x64/stable/store-signing", "status": "unsupported", "reason": "Genuine Store provisioning is not available on this platform"},
     {"row": "linux-x64/stable/shadownet-transfer", "status": "blocked", "reason": "Dedicated funded credentials and reconciliation runner are not ready"}
   ]
   ```

   `failed`, `blocked`, `unsupported`, and `unrun` entries require a `reason` and accept optional `evidence` and `reconciliation` lists. An omitted row counts as `unrun` with a reason rather than being ignored. An unpacked copy derived from Chrome Web Store files cannot replace the genuine Store row. In `scripts/release-verdict.ts`, `store-signing` and `shadownet-transfer` rows remain non-green until the matrix evaluator accepts qualification reports from `temple:picker` and `temple:shadownet:transfer`.

4. Run `node scripts/release-matrix.ts evaluate declared.json evidence.json > verdict.json`. Exit `0` means every required row passed. Exit `1` means the matrix is `not-green`. Exit `2` means the command, declaration, or manifest is invalid. For evaluated reports, protocol, operation, wallet health, dApp health, and RPC status stay separate. An applied operation never turns degraded health green. The evaluator reuses workflow-specific verdicts, and its bounded unit check enumerates all five outcomes and three priorities across matrices of zero through three rows. That unit check does not prove the capture runners, Store provenance, or live transfer behavior.

## Retain and inspect evidence

- Use a private release-owned report workspace. Set a disk budget before capture, such as 2 GiB for working copies, check free space before each run, and stop capturing if pending reconciliation prevents staying within budget. The evaluator bounds its inputs and retains nothing itself. Write at most one current verdict per declaration.
- Archive the declared inputs, final verdict, and referenced evidence in private storage, and verify the archive before deleting local copies. Remove only explicitly named completed runs that you own. Never glob-delete `reports/`, modify other runs, or remove pending submission or receipt evidence before reconciliation and archiving finish. Never retry an uncertain live submission, and block account reuse until reconciliation completes.
- Keep raw traces, screenshots, logs, and reports private until you inspect them for secrets. `scripts/scan-wallet-evidence.py` checks a private run against expected secret strings passed as a JSON array on standard input, never in command arguments. A clean scan helps catch leaks without proving absence. Mark an evidence reference `reviewed` only after manual inspection, and share only inspected or sanitized files. The `reviewed` field does not sanitize output or authorize uploads.
