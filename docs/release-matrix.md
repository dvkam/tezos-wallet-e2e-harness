# Temple release matrix

The matrix is local release evidence, not CI status. Declare it before collecting acceptance runs. For each declared platform, **both** locked graphs (stable and candidate) require:

| Distribution | Required workflow | Attempts |
| --- | --- | ---: |
| Pinned unpacked Temple | Lifecycle | 3 |
| Genuine Chrome Web Store installation | Default-picker signing smoke | 1 |
| Pinned unpacked Temple | Tezbox network proof | 1 |
| Pinned unpacked Temple | Transfer on a separate, fresh Tezbox chain | 1 |
| Pinned unpacked Temple | Shadownet read-only network proof | 1 |
| Pinned unpacked Temple | Bounded Shadownet transfer | 1 |

The lifecycle command's three-attempt bundle is a single row; none of its attempts may be skipped or retried. You may also declare the Temple request-type suite as optional or diagnostic on each platform. Those results remain visible but cannot change the release status. Hosted deployments do not attest the local lock. Kukai and Umami are not part of this matrix before their qualification gates; WalletConnect under the audit override is not a qualified lane.

## Declare, run and evaluate

1. From a clean checkout, use `npm run consumer:check -- --lane stable` and `npm run consumer:check -- --lane candidate` on each platform to collect preflight identities; these are not acceptance evidence. Use each `result.json` for `harnessCommit`, `sourceSha256`, `os`, and `node`; its `installed-graph.json` supplies `npm`, `manifestSha256`, and `lockSha256`. Compute `installedSha256` with `node scripts/release-matrix.ts graph-hash <installed-graph.json>`. Record the exact output of Playwright Chromium's `--version` and the intended Chrome Store browser and Temple version/extension ID. Declare every platform you intend to claim; a second contributor/physical host is a separate qualification gate ([#19](https://github.com/dvkam/tezos-wallet-e2e-harness/issues/19)).
2. Prepare a private plan JSON with these keys (angle-bracket values are placeholders):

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

   Run `node scripts/release-matrix.ts declare plan.json > declared.json` and set the declaration aside unchanged. Keep these files under the ignored `reports/` directory or outside the checkout; a dirty source tree is not an attested run. The command checks the declaration against the current checkout's locks and pinned archive.
3. Run the applicable Temple npm commands on each graph. Use an evidence manifest (a JSON array) mapping declared IDs to **one** result each. For a native runner report, give the report directory relative to the manifest or as an absolute path; the evaluator reads its saved result, installed graph, source and lock evidence and selects its own matching artifact. For non-runner outcomes, record a reason and any evidence/reconciliation references:

   ```json
   [
     {"row": "linux-x64/stable/lifecycle", "status": "reported", "directory": "temple-lifecycle-EXAMPLE", "evidence": ["temple-lifecycle-EXAMPLE/result.json"], "inspection": "private"},
     {"row": "linux-x64/stable/store-signing", "status": "unsupported", "reason": "Genuine Store provisioning is not available on this platform"},
     {"row": "linux-x64/stable/shadownet-transfer", "status": "blocked", "reason": "Dedicated funded credentials and reconciliation runner are not ready"}
   ]
   ```

   `failed`, `blocked`, `unsupported`, and `unrun` entries take a reason and optionally an `evidence` and/or `reconciliation` list. An absent row is unrun with a reason, not ignored. A Store-derived unpacked copy cannot replace the genuine Store row. Store/default-picker and live-transfer rows cannot accept a report until their qualification runners exist ([#13](https://github.com/dvkam/tezos-wallet-e2e-harness/issues/13), [#10](https://github.com/dvkam/tezos-wallet-e2e-harness/issues/10)); keep them non-green until then.
4. Run `node scripts/release-matrix.ts evaluate declared.json evidence.json > verdict.json`. Exit `0` means every required row passed; `1` means non-green; `2` means invalid command, declaration or manifest. For evaluated reports, protocol, operation, wallet health, dApp health and RPC are separate. An applied operation does not turn degraded health green. The evaluator reuses workflow-specific verdicts; the bounded unit check enumerates all five outcomes and three priorities on matrices of zero through three rows. It does not prove the capture runners, Store provenance or live transfer behavior.

## Retain and inspect evidence

- Use a private, release-owned report workspace. Set a size budget before capture (for example, 2 GiB for working copies), check usage before another run, and stop accepting new captures if pending reconciliation prevents staying within budget. The evaluator bounds its inputs and retains nothing itself; write at most one current verdict per declaration.
- Archive the declared inputs, final report and referenced evidence in private storage; verify the archive before removing any local copies. Remove only explicitly identified, completed runs you own. Do not glob-delete `reports/`, touch other runs, or remove pending submission/receipt evidence before reconciliation and durable archive. Never retry an uncertain live submission; block account reuse until reconciled.
- Keep raw traces, screenshots, logs and reports private until manually inspected for secrets. `scripts/scan-wallet-evidence.py` can check a private run against expected secret strings supplied as a JSON array on stdin, never in command arguments. A scan is useful but not proof of absence. Mark an evidence reference `reviewed` only after inspection, and share only the inspected/sanitized material; the field does not sanitize output or authorize uploads.
