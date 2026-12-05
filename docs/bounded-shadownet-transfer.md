# Bounded Temple transfer

Start with the owned Tezbox control on the locked dependency lanes. Acquire the pinned Temple archive and pull the pinned Tezbox image as described in [the maintainer runbook](verification.md).

```sh
xvfb-run -a npm run temple:shadownet:control -- --lane stable
xvfb-run -a npm run temple:shadownet:control -- --lane candidate
```

Do not run a live transfer until you review the local controls and provision a dedicated funded Shadownet fixture and a fresh recipient for that lane. Never fund or use the public fixture in `fixtures/account.json` on a public chain.

Store live credentials in a private owner-only JSON file outside this checkout containing `mnemonic`, a 12-word Temple-compatible seed, and `publicKey`, the matching Ed25519 public key. Pass its absolute path in `SHADOWNET_CREDENTIAL_FILE`. Set `SHADOWNET_SOURCE` and `SHADOWNET_RECIPIENT`, plus integer bounds:

- `SHADOWNET_AMOUNT_MUTEZ` from 1 to 100,000
- `SHADOWNET_MAX_FEE_MUTEZ` from 1 to 10,000, including reveal
- `SHADOWNET_MAX_BURN_MUTEZ` from 0 to 100,000, because a fresh recipient may require allocation burn

The runner does not fund a live account. Opt in explicitly with `SHADOWNET_LIVE_TRANSFER=YES`:

```sh
SHADOWNET_LIVE_TRANSFER=YES xvfb-run -a npm run temple:shadownet:transfer -- --lane stable
SHADOWNET_LIVE_TRANSFER=YES xvfb-run -a npm run temple:shadownet:transfer -- --lane candidate
```

The runner records the expected operation hash before sending and never retries. If approval, injection, or receipt evidence is uncertain, keep the account reserved. Reconcile a known hash read-only with `npm run shadownet:reconcile -- <source address>`. The journal under `~/.tezos-wallet-e2e/shadownet/` stays reserved when the operation cannot be proven. Never erase a pending journal to retry. Archive a confirmed journal before reusing a source, and keep the journal for later independent review.

Use `result.json` and `bounded-transfer.json` to inspect RPC availability, independently confirmed transfer outcome, and wallet and dApp health separately. Wallet health findings prevent a green verdict even after a proven applied transfer. Evidence capture excludes credential import, and you should still inspect all raw evidence for secrets before sharing.
