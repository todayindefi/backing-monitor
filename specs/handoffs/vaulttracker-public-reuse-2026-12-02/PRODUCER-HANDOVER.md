# Transitional BM financial details → VT native production inventory

December2 user ownership clarification: VT should become the primary vault backing/
NAV/strategy producer; BM primarily consumes/renders. The four BM public subsets
are TRANSITIONAL reuse fixtures, not a permanent production ownership decision.
No collector, scheduler, consumer selector or sibling implementation changed here.
No new source calls. Code inspection and filtered existing crontab read only.

## 1. Syrup redemption observations — actual current source is BM

**Owner/code:** `backing-monitor/tools/refresh_syrup_redemptions.py`, `observe`,
`RPC`, `metrics`, `main`; not Peg's native backing collector. `sync_and_push.sh`
invokes it after producer copies. Actual configured publisher runs hourly at :08.
Each pool chooses its own block; the two pools are NOT one common-pin snapshot.
Exact pool identities and WM/underlying bindings are in public-v1's two Syrup files.

**Public native interface, no holders:** Ethereum `eth_blockNumber`, header,
`pool.manager()`→`manager.withdrawalManager()`, `pool.asset()`, pool+asset decimals,
WM total queued shares, pool conversion of those shares into underlying assets,
share supply, underlying balanceOf(pool), WM queue next/last IDs. Existing selectors
and two processed-event topics are in the source. All monetary calls within a pool
are pinned to its selected block. Last processed event comes from a separate,
bounded WM scan; it is not proof of claimant cash payout.

**Static call budget, not measured historical traffic:** 2 header/head +10 contract
calls =12 baseline RPC/pool. Event lookback ≤7200 blocks, ≤8 log calls and18s;
if found, one additional event-block header. At most21/pool per successful provider
attempt,42 for both. Existing fallback may repeat attempted reads; exact observed
requests per run are not instrumented. Log chunk size is provider-specific
(1000 ordinary/100 dRPC/10 Alchemy); preserve scan start/end/censoring. Migration
should use VT's explicit request ledger and stop/failure policy, not inherit hidden
fallback or retry assumptions. No quote/price calls needed for these observations.

**Consumer fields:** `pool_cash` (underlying units), `queued_shares`+raw shares,
`queued_assets` at current conversion, supply-relative queue%, request IDs,
last_processed_at/block, scan window/calls/status. `cash_coverage_pct` null for
empty queue; zero queue is not free exit capacity. Preserve source block/observed
clocks independently, including observed/header inversion; do not replace with
export time. Existing output lacks raw queued assets/cash and header hash; VT can
retain those from its new supported native capture, not manufacture them offline.

**Replay:** BM `tests/test_syrup_redemptions.py` provides mocked pinned calls,
empty queue, history failure/scan bounds and identity/privacy cases. Public-v1's
`syrupusdc-financial-subset-v1.json` and `syrupusdt-financial-subset-v1.json` are
hash-bound value/parity fixtures with original clocks. They are not raw ABI proofs.

**Keep specialists:** VT already owns Syrup pool NAV/backing; Peg stability/history
and Dex sized secondary routes stay separate. DA issuer loan/collateral assertions,
SA controls and RA scores remain their owners. No full-debt LTV or funded settlement
is inferred from pool cash, issuer collateral percentages or processed events.

## 2. PRIME receipt mix and reconciliation — Peg upstream today

**Owner/code:** `PegTracker/hastra_prime_backing_analyzer.py`:
`fetch_figure_leverage_pools`, `_discover_ylds_receipt_pools`, `collect_provenance`,
`fetch_cw20_token_info`, `fetch_cw20_balance`, `collect_ethereum`,
`build_prime_reconciliation`. Existing shared backing-analyzer wrapper at :35
invokes it (120s timeout); VT's separate native PRIME :04 tick is a distinct,
already-owned wrapper measurement, not proof of duplicate full receipt collection.
Do not retire either job as part of this inventory.

**Exact public sources:** Figure leverage-pool discovery
`https://www.figuremarkets.com/service-lending/api/v1/leverage-pools/summary?location=US&include_cbl_pools=true`;
Provenance LCD/CosmWasm smart query `token_info` and `balance` for each discovered
YLDS receipt contract at the configured protocol reserve; native Ethereum PRIME
`totalSupply/totalAssets`, wYLDS `balanceOf(PRIME)` and decimals; Solana PRIME
reference price/custody/supply for its separate reconciliation. Contract/mint and
receipt-unit identities are in the public subset. Upstream pool labels are issuer
classification, not independent credit analysis.

**Costs:** receipt-only minimum1 discovery HTTP +2 LCD reads per receipt class
(13 for six current classes), before other reserve/protocol reads or fallbacks.
Full legacy analyzer costs are not instrumented and are not claimed fixed. It
also reads issuer rate/PoR/credit context and broader scopes. DO NOT invoke/copy the
whole legacy `collect_solana` path: it includes holder enumeration and user-PDA
high-watermarks outside this protocol-only handover. Port only qualified aggregate
protocol-account bindings needed for the requested fields.

**Fields/clocks:** selected `receipt_claims[]` excludes holder addresses, retains
contract/pool identity, source label, issuer class, native unit/decimals, supply,
protocol-held balance and per-row fetched_at; completeness, source claim aggregate,
direct YLDS and chain-specific wYLDS supply. `backing_reconciliation` distinguishes
native Ethereum assets/share from a Solana cross-chain reference. Its selected
public section has NO independent native pin/observation clock; VT must leave that
unknown in replay, not adopt root timestamp as native freshness. Each receipt
fetched_at is the producer's row clock, not a proven shared chain cut. wYLDS/PRIME/
FCC/receipt assets are separate perimeters; no independent recoverable credit NAV.

**Replay:** public-v1/hastra-prime-financial-subset-v1.json; Peg source tests
`tests/test_hastra_prime_backing_analyzer.py` and
`tests/test_hastra_prime_collateral_scope.py` (mock/source semantics, not audit).
VT can already reuse its exact Ethereum native wrapper generation; no second
wrapper collector needed. Keep source/fixture differences explicit.

**Keep specialists:** issuer documents/financial attestations and collateral
class descriptions remain issuer/DA sourced. Peg stability, Dex exits and SA
source/control qualification are not replaced by receipt accounting.

## 3. cUSD reserves/operator book — Peg upstream, stcUSD downstream leg only

**Owner/code:** `PegTracker/cap_backing_analyzer.py`, `fetch_onchain_state`, embedded
`ABI_VAULT/ABI_LENDER/ABI_DELEGATION/ABI_ORACLE`, `build_reports`.
`run_backing_analyzers.sh` :35 invokes it with120s timeout. BM copies the resulting
cUSD normal export; VT owns the exact stcUSD wrapper separately.

**Supported native interfaces:** cUSD `assets/totalSupply/totalSupplies/totalBorrows/
availableBalance/utilization/reserve/loaned/fractionalReserveVault`; lender
`targetHealth/reservesData/agent`; delegation `agents` (seed fallback must remain
qualified); oracle `getPrice/benchmarkRate/utilizationRate`. stcUSD total supply,
assets and conversion are also called by the legacy combined reader, and must be
deduplicated against VT's already-owned wrapper. Exact cUSD and asset identities
are in public-v1/cusd-financial-subset-v1.json.

**Static main-read cost only:**6 initial calls +11/reserve +1 agents getter
+1/agent +1 final block-number read =8+11R+N; current public fixture R1,N44 implies
63 nominal reads, excluding optional metadata, drift-event scan, fallback/retry
and soft secondary pricing. This is NOT measured traffic. Legacy `.call()` reads
are latest, with block number read afterward: NOT one coherent pinned snapshot.
VT should pin future new reads and record native clocks/units; no offline restamp.
Per-asset operator debt and network/collateral details are intentionally not
fanned out on this hourly aggregate path.

**Fields/clocks:** reserves and operator aggregate debt/delegation/slashable
collateral/HF, fetch failures/source status, reserve oracle update epoch separately.
Current public selected sections have no native pin/observed_at, only projection
timestamp. `available_balance` matches supply-minus-borrow book quantity and can
include fractional-reserve lending; NEVER treat it as direct USDC or add it to
`loaned_to_fractional_reserve`. HF/slashable marks are not net executed recovery.
This supports cUSD leg TWO after stcUSD conversion, not wrapper eligibility,
Yearn release, complete cash route or exclusive capacity.

**Replay:** public-v1/cusd-financial-subset-v1.json,44 aggregate operator rows,
source projection digest and explicit absent clocks. No private assessment/source
packet is released. Public value fixture is not raw native decoder certification.
Peg's already configured canonical reader, not a parallel quote scraper, is the
reference for future pinning/method parity. DA/SA/RA and Peg/Dex specialist scopes
remain separate.

## Controlled handover gate (all three products)

1. VT ports only protocol-only supported reads and stores original raw/native
   units/clocks/failure state; offline replay on released fixtures first.
2. Compare exact identities, field meanings, accounting perimeters and material
   differences with the existing owner; unknown clocks remain diagnostic-only.
3. Observe first ordinary VT scheduled output and its source freshness/last-good
   behavior. A metadata-only manifest change is not a collection witness.
4. BM selects the exact VT normal generation, checks source→projection→served
   payload and desktop/mobile contents. No inherited assurance/grade changes.
5. Only after accepted parity, coordinate retiring JUST the duplicate source
   collection with its existing owner. No job removed or cadence changed here.
