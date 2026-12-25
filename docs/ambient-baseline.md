# Ambient findings in lifecycle runs

The Temple and Kukai pinned lifecycle runners and the Umami diagnostics runner
require a reviewed baseline for the wallet artifact they test. A run can pass
with a matching ambient finding. A run fails if the artifact has no baseline,
even if the workflow passes and the run records no findings.

## What the verdict reports

The verdict groups findings by class and keeps their raw records:

- Protocol records Beacon errors such as `No matching request found!` and
  signing metadata mismatches. The independent identity, signature and
  workflow checks still apply.
- dApp records every finding attributed to the dApp, even if its endpoint
  appears in the wallet baseline.
- Wallet request handling records other wallet findings and unattributed
  findings that cannot qualify for the baseline.
- Ambient service records wallet HTTPS GET failures with an HTTP status or a
  DNS lookup failure. Only an exact match on endpoint, error kind and HTTP
  status can pass. An exact Chromium resource error also qualifies if the same
  attempt records the corresponding wallet GET failure. Other console errors
  stay blocking.

The verdict reports each ambient finding with a `baselined` flag. Raw health
can still be degraded on a passing run. Canceled requests stay in their own
evidence lists. The Temple release matrix recomputes the lifecycle verdict
from the raw attempts and reports the same four groups. Other Temple modes
and hosted Kukai do not use this policy.

## Review a baseline change

1. Run the pinned wallet and open the attempt's `measurement.json` and trace.
   Check the request initiator, method, endpoint and outcome. Confirm the
   request is background work and the rule cannot cover a protocol error or
   dApp finding.
2. Record the artifact digest and the evidence in the review. Temple and Umami
   use the verified archive SHA-256. Kukai uses the SHA-256 of the ordered
   distribution file inventory. The Kukai preparation manifest SHA-256 includes
   timestamps and is not an artifact digest.
3. Edit `fixtures/ambient-baseline.json` in a PR. Use the exact HTTPS origin and
   path, without query or fragment. Record the exact HTTP status or DNS
   failure. Do not copy the previous artifact's rules onto a new digest
   without checking a run of the new artifact. Use an empty rules list if the
   artifact is reviewed but no finding qualifies.
4. Run `npm test`, `npm run verify:publication` and `npm run verify:adapters`.
   Refresh the coverage hashes and ask the reviewer to compare the rules to
   the recorded findings.

## Evidence for the initial entries

- Temple candidate observation. Run `temple-lifecycle-8IimSi` completed all
  three attempts with the pinned Temple 2.0.34 archive. The traces record GET
  requests to the referral count endpoint with HTTP 400 and two IPFS gateways
  with HTTP 429. The signing metadata and other wallet findings remain
  blocking.
- Kukai. The [Build A observations](kukai.md) record DNS failures at four
  retired relay endpoints. The Beacon v3 disconnect error remains blocking.
  A fresh build may produce different distribution bytes and need review.
- Umami candidate observation. Run `umami-lifecycle-4QEMvo` recorded HTTP 400
  from TzKT delegates and DNS failures at the RPC constants endpoint and six
  relay endpoints. The wallet trace records GET for those requests. This
  review does not cover TLS certificate errors, the wallet's TzKT exception,
  or the incomplete workflow.
- Umami fork announcement observation. All three attempts in
  `umami-fork-lifecycle-ve5nx5` completed the lifecycle. Run
  `umami-fork-tezbox-transfer-siP6nL` applied a transfer. The only wallet
  finding in both workflows was a GET to the announcement file that returned
  HTTP 404, with its matching Chromium console error. The banner ignores
  non-success responses. It does not handle Beacon requests or transfers.
- Maroni announcement observation. The candidate attempt in
  `umami-fork-lifecycle-q4WnHY` completed all nine lifecycle steps with the
  Maroni `0.1.0` package from source `6ca3ee0ffb6461732fcb4167ff89580789c45430`.
  The wallet measurement recorded a GET to the announcement file during
  onboarding with HTTP 404 and the matching Chromium console error. The desktop
  banner fetches this file for display and ignores failed responses. The report recorded
  both verified signatures and zero protocol, dApp, or wallet request-handling
  findings. [Announcement banner source](https://github.com/dvkam/maroni/blob/6ca3ee0ffb6461732fcb4167ff89580789c45430/apps/desktop/src/components/AnnouncementBanner.tsx#L21-L35) · [Debian workflow run](https://github.com/dvkam/maroni/actions/runs/47922142183)
- Maroni 095405b clean observation. Run `maroni-lifecycle-DUTZau` completed all
  three attempts on the `remote` lane with the Maroni `0.1.0` package from
  source `095405bcf773cbb3415eb6db9ce7f049f1a1a948` (archive SHA-256
  `84d7cbe2b141e28be9a3e89931696ea0b001c9a7f860b9996ac24be1e03154be`). All
  attempts passed with clean dApp and wallet health and zero protocol, dApp,
  wallet request-handling, or ambient findings, so the baseline uses an empty
  rules list. [Debian workflow run](https://github.com/dvkam/maroni/actions/runs/50207856092)
- Maroni 095405b rebuilt package observation. The first package's workflow
  artifact expired and its build is not byte-reproducible, so the same source
  was packaged again (archive SHA-256
  `4c7643e38b60307b73fce3ae5cbe0f7dcac8cf1e4c0fb0bb28f09333f0c4b0b7`). Run
  `maroni-lifecycle-PaNFmS` completed all three attempts on the `remote` lane
  with Taquito `d2cba65d6618bda6990e5e35ab986470840b53e5` and Beacon
  `ffe3153e7b6464373e8676000582ea74a3f5a86d`. Every attempt passed all nine
  steps with zero protocol, dApp, wallet request-handling, or ambient findings,
  so the rules list is empty. That run still used the build-time rewrites of the
  SDK. Run `maroni-lifecycle-XLrJvR` repeated it on the same commits with the SDK
  bundled as built, with the same result. [Debian workflow run](https://github.com/dvkam/maroni/actions/runs/51747385570)
