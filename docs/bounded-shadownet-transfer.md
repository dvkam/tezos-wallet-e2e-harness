# Bounded Temple transfer

Start with the owned Tezbox control on the locked dependency lanes. Acquire the pinned Temple archive and pull the pinned Tezbox image as described in the maintainer setup.

```sh
xvfb-run -a npm run temple:shadownet:control -- --lane stable
xvfb-run -a npm run temple:shadownet:control -- --lane candidate
```

Do not run live until the local controls have been reviewed and a dedicated funded Shadownet fixture and fresh recipient have been provisioned for that lane. **Never fund or use the repository's public fixture on a public chain.**

Use a private owner-only file outside this checkout, containing a JSON object with `mnemonic` (a 12-word Temple-compatible seed) and `publicKey` (the corresponding Ed25519 public key). Pass its absolute path as `SHADOWNET_CREDENTIAL_FILE`. Set the public `SHADOWNET_SOURCE` and `SHADOWNET_RECIPIENT`, plus integer `SHADOWNET_AMOUNT_MUTEZ` (1–100,000), `SHADOWNET_MAX_FEE_MUTEZ` (1–10,000, including reveal) and `SHADOWNET_MAX_BURN_MUTEZ` (0–100,000). A fresh recipient may require allocation burn. The runner does not fund a live account. Explicitly opt in using `SHADOWNET_LIVE_TRANSFER=YES` with `npm run temple:shadownet:transfer -- --lane stable` (or candidate).

The runner records the expected operation hash before sending and never retries. If approval, injection, or receipt evidence is uncertain, keep the account reserved. Reconcile a known hash read-only using `npm run shadownet:reconcile -- <source address>`. The journal under `~/.tezos-wallet-e2e/shadownet/` stays reserved if the operation cannot be proven; never erase a pending journal to retry. Archive a confirmed journal before intentionally reusing a source. Preserve the journal for later independent review.

Use `result.json` and `bounded-transfer.json` to distinguish RPC availability, independently confirmed transfer outcome, and wallet/dApp health. Wallet health findings prevent a green verdict even after a proven applied transfer. Capture excludes credential import; inspect all raw evidence for secrets before sharing.
