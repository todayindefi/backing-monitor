# Syrup native redemption source cutover — December2

User explicitly approved one VT minute07 hourly two-pool job, verified scheduled
output, then BM source switch and retirement of only duplicate native reads.
Source contract: `vaulttracker-syrup-redemptions-feed/1` at VT runtime
`syrup-redemptions/feed/current.json`; max43RPC, no retries/fallback/holders.

BM still invokes `tools/refresh_syrup_redemptions.py` through its existing hourly
publisher. With `.private-reviews/syrup-redemptions-vt-route/selector.json` selected,
that entrypoint performs ONLY local VT client reads/projection and never creates
the old RPC client. No BM job is removed and no other source collector is changed.
Missing or malformed selectors fail closed; they never reopen native BM reads.
Legacy collection requires an explicit selection with source=BackingMonitorLegacy
and rollback_approved=true under the same schema.

Selector schema `bm-vt-syrup-redemptions-selection/1`: `source=VaultTracker`,
`pointer=/home/danger/VaultTracker/data/runtime/syrup-redemptions/feed/current.json`,
`consumer_max_age_seconds=7200`. Exact source identity, units and immutable hashes
are validated. BM retains its stricter2h policy, not the VT3h maximum. Raw quantities
and original per-pool native clocks accompany numeric display compatibility.
VT failure publishes unavailable status; no stale/failed data becomes zero and no
automatic fallback opens the old BM collector. Last-good protocol-only projection
is retained in the ignored local selector directory, not a new public feed.

Accepted first ordinary generation:
16dd55a79c2ee485845068560b1a05b2873a2dc268fe5702cd79bc5c48f63ae8.
Both source blocks26539638/2026-12-02T03:07:23Z advanced vs first live fixture;
4immutable history states checked. VT witness SHA256:
8b44e2f6c983f6478f7af25e84b9beaf3c9e080574918782e1e1c905f59f47cb.

Verification:10adapter/cutover tests,5old-reader tests and existing renderer tests;
8actual local browser cases bothassets×desktop/mobile×light/dark. A forced selected
failure skips native calls and preserves other axes/score/source clocks while
marking redemption unavailable. No claim of full executable settlement/capacity.

Activation must hold existing `/tmp/bm-fx-consumer.lock`, verify the configured
isolated publisher checkout is clean except its normal sync log, update reviewed
code, snapshot prior selector/4public files locally, select VT, run only this local
reader and publish only the4changed Syrup data files. Do not rerun full collectors.
Then verify exact hosted payload generation/hash and existing dashboard content.

Rollback: under the same lock preserve the failed attempt, write the explicit approved legacy rollback selector described above, and restore
the4saved public files. Removing the selector deliberately does NOT restore native
collection. The rollback record explicitly restores the native BM branch; notify VT before
retiring/altering its job to avoid unnoticed duplication. Never fallback silently.
