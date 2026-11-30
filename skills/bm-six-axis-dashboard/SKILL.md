---
name: bm-six-axis-dashboard
description: Build, refresh or review Backing Monitor six-axis asset and vault dashboards, including producer coordination, required reader-facing content, maintained data delivery and served QA. Use for requests such as “create a six-axis dashboard” or “bring this dashboard up to spec.”
---

# Backing Monitor dashboard delivery

A request for a six-axis dashboard includes the applicable content and working data pipeline below. The user need not enumerate charts, ratios, ladders, links or summaries. Scores and six headings do not establish completeness.

Use this workflow in `/home/danger/backing-monitor`. Read `specs/six-axis-dashboard-spec.md` §4, §8 and §9, `specs/dashboard-delivery-contract.md`, and `specs/axis5-contract-admin-spec.md`. For a vault, also read `specs/vault-monitor-preview.md`. These are maintained repository references, not copied skill text.

## Establish the exact product and evidence

- Check existing dashboard registration, ready/active owner requests and normal exports before collecting or commissioning. Bind chain, address, reference asset, share/asset units, assessment and publication scope.
- BM consumes and reconciles owner products. VaultTracker supplies vault NAV/backing/strategy; PegTracker supplies stability and comparable history using VT NAV; DexTracker supplies venue/depth and the designated quote owner supplies sized routes. Preserve existing per-asset cutovers instead of starting duplicate collectors.
- DeFiAnalyst supplies exact-component issuer, rights and dependency facts. SecurityAnalyst supplies exact controls and tests/bounties/specification/audit coverage. RiskAnalyst supplies analysis and authored scores. BM does not invent grades or substitute generic family rights.
- Resolve obtainable missing inputs with existing owners within the authorized task/budget. Distinguish inherently uncertain recovery assumptions from a missing producer adapter. Do not silently downgrade required measurements into optional text.

## Use the shared frame and all applicable contents

Start from the existing shared six-axis renderer or vault shell. Add an asset adapter for distinct strategy semantics. A standalone prototype is permissible for a specific user request, but it must pass the same content checks; it does not bypass them.

1. **Stability:** correct par/NAV reference, observed market price and discount when applicable, and an actual comparable history chart. For NAV-only redemption products, show the NAV history and explain why an independent share-market peg cannot be measured. An underlying-token peg chart is a separate, clearly named series. A single point is drawn as one point, never as a fabricated flat history.
2. **Backing/NAV:** book assets, supply, units, breakdown, liabilities/encumbrance and a meaningful correctly defined coverage ratio or an explicit perimeter reason it cannot be established. Vaults also show NAV/share history and backing composition. Do not divide assets by unlike share units and label it collateralization. An accounting identity is not independent coverage. Show parent marked collateral with its own denominator, price clock and limitations.
3. **Liquidity/exit:** sourced sized secondary/depth ladder where applicable, plus a separate primary redemption/cash ladder through every material settlement leg. Show rungs, outputs, impact/threshold brackets, limits, fees, shared funding and separate clocks. TVL, quota, book conversion and preview are not executable depth. If no share market is established, qualify that fact and still cover underlying conversion/cash depth. Track missing depth inputs with an owner, rather than substituting a book-value table for a measured ladder.
4. **Dependencies:** named material economic dependencies, exposure basis and **working links** to approved asset dashboards/reports. Do not silently link to an unapproved target; state a target is unavailable and use the relevant public primary source. State which parent risks flow through.
5. **Contract/admin:** dated exact selected controller/upgrade/pause/valuation scope, effective bypasses and concise current conclusions. Include the four assurance slots: **tests, bounties, specifications, audit coverage**. Source matches, installed fixes, full-build equivalence and passing execution are distinct.
6. **Issuer:** short visible producer-backed summary of operator/obligor, product rights and cash/insolvency recourse; compact exact-component fields and source dates. Keep the full authored assessment available in a named disclosure. Do not hide the entire useful issuer description behind expansion.

Each summary tile must have a useful, correctly labelled metric or explicit status. An authored risk score is separate from the metric. Missing data is not measured zero. No field may appear current because another axis refreshed.

## Maintain and verify

- For an updating dashboard, wire **source → normal export → BM projection → hosted served payload** through the existing scheduler. Verify the actual configured checkout, not only an inactive working copy. Show interval, source clocks, last-good/failure/staleness and independent issuer/control dates.
- A staging request means an accessible hosted staging URL, unless the user specifically asks for local-only. Localhost is an implementation preview, not the delivered staging site. Never widen first-production authorization.
- Create a coverage receipt against `config/dashboard_content_requirements.json`, with one item per required capability. Each item records state, owner, source and DOM selector. A missing input records a concrete next owner action and completion criterion.
- Run `python3 tools/check_dashboard_content.py <coverage-receipt.json>` and its `--require-complete` gate. `staging_partial` may be delivered for review only when clearly labelled; it must not be called complete. A legitimate source-qualified non-applicability can pass. “Not collected,” “unknown,” and “no maintained market found yet” are not automatic non-applicability.
- Browser-check the **served** route at desktop/mobile in both themes, validate required content/links and units, and compare selected vs served hashes/clocks. Check source/metric coverage, not only six-section count, score text, HTTP200 or absence of JavaScript errors.
- Verify privacy and publication scope, preserve unrelated edits, and return a checked shared-v1 receipt. Distinguish implemented UI, active pipeline, measured data completeness, and unavoidable uncertainty. Give the actual URL and specific outstanding items without requiring the user to discover them.

Do not promise full completeness when a required producer input remains missing. Continue all obtainable authorized work and return precise terminal blockers when it cannot be closed.
