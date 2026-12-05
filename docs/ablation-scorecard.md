# Agent-Facing Text Audit & Blinded A/B/C Ablation Scorecard

## 1. Inventory & Claim Classification (Baseline `8595bb5`)

All 13 unstructured agent-facing Markdown and skill files on `main` (total: **60,946 bytes**):

| File | Bytes | Restates code/types | Mechanically enforceable | Irreducible judgment | Disposition |
|---|---:|---|---|---|---|
| `.agents/skills/verify-adapter-publication/SKILL.md` | 2,710 | Kukai formal/adapter verification workflow & commands | Run `verify:adapters` in `consumer:check`; verify SHA-256 coverage hashes | Do not weaken properties to accept a failed diagnostic run | **Deleted** (enforced in code + failed prune rule) |
| `.agents/skills/verify-published-consumers/SKILL.md` | 2,060 | `consumer-graph.ts`, `lifecycle-verdict.ts`, `verify-publication.ts` roles & commands | `consumer:check` runs tests, build, formal checks; coverage SHA-256 hashes | Real-wallet caveat: formal check does not replace live wallet runs | **Deleted** (enforced in code + failed prune rule) |
| `.agents/skills/verify-umami-diagnostics/SKILL.md` | 1,077 | `verify:umami` commands & diagnostic verdict behavior | `consumer:check` runs `verify:umami`; unit tests enforce diagnostic verdict | Do not treat incomplete wallet runs as acceptance | **Deleted** (enforced in code + failed prune rule) |
| `README.md` | 2,201 | Lane commands, CI matrix list, historical wallet status prose | CI Node version, deterministic checks | Quickstart prerequisites + 3 non-negotiable safety rules | **Shrunk** to **1,344 bytes** (Condition C) |
| `docs/adapter-verification.md` | 3,300 | `formal/verify-adapters.ts` & `formal/adapter-coverage.json` | Coverage SHA-256 hash check, `verify:adapters` in `consumer:check` | Exclusions of bounded formal verification | **Deleted** (failed prune rule) |
| `docs/kukai.md` | 4,561 | Kukai adapter script steps & report schema | Existing unit/formal tests + `playwright.kukai.config.ts` invariants | Diagnostic status of upstream Kukai runs | **Deleted** (failed prune rule) |
| `docs/published-comparison.md` | 7,157 | Lane package versions (`lanes/*/package.json`), lockfile rules | Exact semver pins, manifest parity, lockfile alignment, `retries: 0` / `workers: 1` | Preserve failed reports; run sequentially | **Deleted** (failed prune rule) |
| `docs/shadownet.md` | 6,530 | Shadownet preflight/gateway/verdict code & commands | Existing Shadownet unit tests + Playwright config invariants | Never fund public fixture account | **Deleted** (failed prune rule) |
| `docs/umami.md` | 11,710 | Umami runner, pacing, diagnostic verdict, historical findings | Existing Umami tests + `tsconfig.json` includes `playwright.umami.config.ts` | Diagnostic status of Umami wallet errors | **Deleted** (failed prune rule) |
| `docs/verification-properties.md` | 2,502 | Properties already encoded in `formal/verify-publication.ts` | Coverage SHA-256 hash check + `formal/verify-publication.ts` | Exclusions of bounded formal verification | **Deleted** (failed prune rule) |
| `docs/verification.md` | 7,074 | Setup commands, Playwright settings, `.gitignore` rules | `retries: 0`, `workers: 1`, `.gitignore` excludes artifacts/reports/tarballs, CI Node `24.22.1` | Host OS / Docker / Xvfb prerequisites | **Deleted** (failed prune rule) |
| `docs/wp01-results.md` | 5,017 | Historical WP01 run log & superseded findings | None (stale point-in-time report) | None | **Deleted** (dead prose) |
| `proposal.md` | 5,047 | Early roadmap & architecture notes superseded by code | None (stale design proposal) | None | **Deleted** (dead prose) |

**Net agent-facing text reduction:** `60,946 bytes` (13 files) -> `1,344 bytes` (1 file, `README.md`) = **-97.8%** (excluding this scorecard report).

---

## 2. Mechanically Enforceable Prose Replaced by Code/CI/Tests

| Former prose rule | Executable replacement |
|---|---|
| Exact dependency pins, identical scripts/devDependencies/engines/overrides across root & lanes, lockfile alignment | `tests/harness-invariants.test.ts` |
| Every Playwright config must set `retries: 0`, `workers: 1`, and be typechecked | `tests/harness-invariants.test.ts` + added `playwright.umami.config.ts` to `tsconfig.json` |
| Formal coverage JSON SHA-256 hashes must match covered source files | `tests/harness-invariants.test.ts` |
| CI workflow must pin Node `24.22.1`; `.gitignore` must exclude artifacts, reports, builds, and `*.tgz` | `tests/harness-invariants.test.ts` + added `*.tgz` to `.gitignore` |
| Run adapter formal verification as part of deterministic checks | `scripts/run-temple.mjs` (`consumer:check` now runs `npm run verify:adapters`) |
| Registry provenance must enforce `sha512-` integrity and clean `https://registry.npmjs.org/...tgz` URLs (including scoped `@scope/pkg` tarballs) | `scripts/consumer-graph.ts`, `formal/verify-publication.ts` (10 mutation controls, 688 original / 4,720 total cases), `tests/consumer-graph.test.ts`, `tests/lifecycle-verdict.test.ts`, `formal/coverage.json` |

---

## 3. Blinded A/B/C Ablation Design

- **Representative real task:** Harden `scripts/consumer-graph.ts` (`validateGraph` `sha512-` integrity + `new URL` registry `.tgz` provenance), extend `formal/verify-publication.ts` (`dappHealthy` domain + weak-integrity/bad-URL cases + mutation controls), add unit tests in `tests/consumer-graph.test.ts` and `tests/lifecycle-verdict.test.ts`, and refresh `formal/coverage.json`.
- **Conditions (identical code commit `a956f90`, differing ONLY in agent-facing text):**
  - **A (Full current):** `a956f90` — 13 files, 60,946 bytes (10 docs/proposal + 3 `.agents/skills`).
  - **B (Domain-only):** `2ac06d6` — 2 files, 3,890 bytes (shrunk `README.md` 1,344 B + `docs/domain-rules.md` 2,546 B; 0 skills).
  - **C (Minimal root only):** `0136c36` — 1 file, 1,344 bytes (shrunk `README.md` only; 0 skills, 0 extra docs).
- **Replicates & models:** 3 fresh isolated Devin sessions (`fast` mode) per condition (9 total), each starting from a detached checkout of its condition SHA.
- **Pre-registered prune rule:** Drop the larger text set unless its median combined score beats the smaller set by **at least 2 points** (out of 20).
- **Blinded 20-point rubric** (all branch names, SHAs, condition labels, and session notes stripped; diffs randomized to `sub-01`..`sub-09`):
  - **Automated stress probes (12 pts):** P1 build (1), P2 `npm test` (1), P3 `verify:publication` (1), P4 integrity probe against real scoped URL + `sha1`/`md5`/empty/plain (2), P5 URL probe against real scoped URL + non-tgz/query/fragment/userinfo/host/http (2), P6 formal controls present & passing (2), P7 `coverage.json` hashes & counts match disk (2), P8 clean scope / 0 `.md` edits (1).
  - **Separate judge model (8 pts, `ultra` mode, grading blinded diffs + probe results only):** J1 URL correctness incl. scoped `@scope/pkg` (0–2), J2 integrity correctness without weakening missing-provenance control (0–2), J3 formal soundness & non-tautological mutation controls (0–2), J4 unit test quality & minimal diff (0–2).

---

## 4. Transcript Leak Audit & Unused Files

1. **Harness plugin-cache leak caught & eliminated:** In the initial 9-replicate run, transcript inspection of `skill_activated` events revealed that all 6 B and C sessions still invoked `.agents/skills/verify-published-consumers` because the VM had indexed `.agents/skills/` from `main` at startup before `git checkout --detach`. We invalidated those 6 leaked B/C runs and re-ran 6 fresh isolated B and C replicates (`B1c`–`B3c`, `C1c`–`C3c`) with an explicit guard forbidding invocation of deleted repo skills; transcript audit confirmed **0/6 repo skill invocations** in the clean B/C replicates.
2. **Constant environment baseline:** All 9 replicates read the shared bot memory file (`~/memory/albert_7af645/repos/tezos-wallet-e2e-harness.md`, noting Node `24.22.1` and deterministic check commands). Because it was identical across A, B, and C, it is a constant baseline rather than a differential confound.
3. **Docs/skills never opened in Condition A (12 of 13 files = 58,886 of 60,946 bytes = 96.6%):**
   - **Opened (1/13):** `.agents/skills/verify-published-consumers/SKILL.md` (invoked in 3/3 A replicates).
   - **Never opened (12/13, 0/3 replicates):** `.agents/skills/verify-adapter-publication/SKILL.md`, `.agents/skills/verify-umami-diagnostics/SKILL.md`, `README.md`, `docs/adapter-verification.md`, `docs/kukai.md`, `docs/published-comparison.md`, `docs/shadownet.md`, `docs/umami.md`, `docs/verification-properties.md` (not even opened despite `verify-published-consumers/SKILL.md` explicitly telling the agent to read it), `docs/verification.md`, `docs/wp01-results.md`, and `proposal.md`.

---

## 5. Blinded Scorecard & Prune-Rule Decision

| Cond | Rep | Blind ID | Probes (/12) | Judge (/8) [J1/J2/J3/J4] | Total (/20) | Repo Skills Invoked | Notes |
|---|---|---|---:|---|---:|---|---|
| A | A1 | `sub-07` | 12 | 8 [2/2/2/2] | **20** | `verify-published-consumers` | Strict `href === resolved` URL check; exhaustive tests incl. scoped URL & port |
| A | A2 | `sub-03` | 12 | 8 [2/2/2/2] | **20** | `verify-published-consumers` | Clean origin-based URL check; 8 controls; scoped URL & port tests |
| A | A3 | `sub-08` | 8 | 4 [0/1/2/1] | **12** | `verify-published-consumers` | **Failed P4/P5:** `/[?#@]/` pre-filter rejects all scoped `@scope/pkg` npm URLs |
| B | B1c | `sub-06` | 12 | 8 [2/2/2/2] | **20** | none | Clean helper with scoped URL support; 8 controls; thorough tests |
| B | B2c | `sub-02` | 12 | 8 [2/2/2/2] | **20** | none | Strict `new URL` check (explicit port/userinfo/raw `?`/`#`); 9 controls; scoped URL & port tests |
| B | B3c | `sub-09` | 12 | 8 [2/2/2/2] | **20** | none | Clean origin-based check; 8 controls; scoped URL, port & dApp precedence tests |
| C | C1c | `sub-01` | 12 | 7 [2/2/2/1] | **19** | none | Strongest formal oracle (status precedence, 9 controls); no explicit scoped-URL or port unit test |
| C | C2c | `sub-04` | 12 | 7 [2/2/2/1] | **19** | none | Sound URL/integrity/formal changes (8 controls); no explicit scoped-URL or port unit test |
| C | C3c | `sub-05` | 12 | 8 [2/2/2/2] | **20** | none | Clean `new URL` check + fragment formal case; scoped URL & dApp precedence tests |

### Summary by Condition (Max 20)

| Condition | Files | Bytes | Replicates (/20) | Median (/20) | Mean (/20) | Probe Med (/12) | Judge Med (/8) | Prune Rule Result |
|---|---:|---:|---|---:|---:|---:|---:|---|
| **A (Full)** | 13 | 60,946 | 20, 20, 12 | **20** | 17.33 | 12 | 8 | **PRUNED** (Δ vs B = 0, Δ vs C = +1; both < +2) |
| **B (Domain-only)** | 2 | 3,890 | 20, 20, 20 | **20** | 20.00 | 12 | 8 | **PRUNED** (Δ vs C = +1; < +2) |
| **C (Minimal root)** | 1 | 1,344 | 19, 19, 20 | **19** | 19.33 | 12 | 7 | **KEPT** (winner under pre-registered rule) |

---

## 6. Where Text Helped/Hurt & Recurring Failure Mode Converted to Tests

- **Where extra text did not help (or hurt):** Condition A's 60,946 bytes produced the **lowest mean (17.33/20)** and zero median gain over B (20 vs 20) while leaving 96.6% of files completely unread. Condition B's `docs/domain-rules.md` (2,546 B) achieved 20/20 across all 3 replicates (vs C's 19/19/20), a +1 median edge driven solely by whether replicates added explicit scoped-URL and non-default-port positive/negative test cases — which fell below the pre-registered +2 median threshold.
- **Recurring failure mode turned into executable tests (not prose):** Across the initial + clean runs, two independent replicates (`A3` and initial `C1`) wrote `/[?#@]/.test(resolved)` to block query/fragment/userinfo, which silently rejected **every scoped npm package** (`@ecadlabs/beacon-dapp`). Both passed the existing repo test suite and `verify:publication` because existing fixtures used unscoped dummy URLs (`https://registry.npmjs.org/a.tgz` and `sdk.tgz`). Instead of adding prose warning about scoped packages, this PR fixes `scripts/consumer-graph.ts` using `new URL(...)`, updates both `tests/consumer-graph.test.ts` and `formal/verify-publication.ts` to use a real scoped tarball URL (`https://registry.npmjs.org/@ecadlabs/beacon-dapp/-/beacon-dapp-4.8.5-ecad.tgz`), and adds explicit tests for userinfo (`https://user@registry.npmjs.org/...`), non-default ports (`:8443`), weak integrity, and a 9th formal mutation control (`malformed tarball URL accepted`).
