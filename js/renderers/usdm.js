/**
 * USDm (Mento Dollar) renderer.
 *
 * Reserve-backed fiat stablecoin. Two-chain footprint:
 *   - Celo (home): API-reported aggregate debt + reserve.
 *   - Monad (spoke): API + on-chain ReserveV2 sanity check is the trust
 *     differentiator (the API alone is just proxying Mento).
 *
 * Data sources:
 *   - data/usdm_backing.json + data/usdm_backing_history.json
 *
 * Modeled on apyx.js (multi-chain reserve-backed pattern) but simpler:
 *   no Trust Stack, no family panel, no DEX liquidity, no alerter pairing.
 *
 * Note on scale: PegTracker's analyzer writes collateral_ratio as a ratio
 * (1.0101) — other dashboards use percentage (101.01). preRender() normalizes
 * both the summary and history into the percentage convention common.js
 * expects, so the standard summary cards and CR chart render correctly.
 */

// Module-level constants — USDM_* prefixed per renderer global-scope
// namespacing convention. Used by the backing-breakdown caption appender
// in render() and the reserve-bucket panel-local caption.
var USDM_CORRECTED_BREAKDOWN_NOTE = 'Measured scope: Ethereum wallet sweep plus Monad ReserveV2 and issuer-reported other legs. Custodian subtotals are not reconciled to this narrower scope.';
var USDM_CORRECTED_BUCKETS_NOTE = 'Measured-leg scope includes EUROP at EUR/USD and native ETH separately from stETH. Monad ReserveV2 excludes protocol-owned LP collateral. Stable-only includes EUR exposure; it is not all dollar cash.';

var USDmRenderer = {

    // ============================================================
    // helpers
    // ============================================================
    _truncAddr: function(addr) {
        if (!addr) return '-';
        return addr.slice(0, 6) + '...' + addr.slice(-4);
    },

    _explorerLink: function(addr, chain) {
        if (!addr) return '';
        var base;
        if (chain === 'celo') base = 'https://celoscan.io/address/';
        else if (chain === 'monad') base = 'https://monadscan.com/address/';
        else base = 'https://etherscan.io/address/';
        return '<a href="' + base + addr + '" target="_blank" rel="noopener noreferrer" ' +
            'class="text-blue-500 hover:underline text-xs" title="' + addr + '">↗</a>';
    },

    _addrCell: function(addr, chain) {
        if (!addr) return '<span class="text-slate-400">-</span>';
        return '<span class="font-mono text-xs" title="' + addr + '">' +
            USDmRenderer._truncAddr(addr) +
            '</span> ' + USDmRenderer._explorerLink(addr, chain);
    },

    _statusDot: function(state) {
        var color;
        if (state === 'ok')            color = '#22c55e';
        else if (state === 'warn')     color = '#f59e0b';
        else if (state === 'critical') color = '#ef4444';
        else                           color = '#94a3b8';
        return '<span class="inline-block w-2 h-2 rounded-full align-middle" ' +
            'style="background:' + color + '"></span>';
    },

    _statusPill: function(label, state, extra) {
        var bg, fg;
        if (state === 'ok')            { bg = 'bg-green-100'; fg = 'text-green-800'; }
        else if (state === 'warn')     { bg = 'bg-amber-100'; fg = 'text-amber-800'; }
        else if (state === 'critical') { bg = 'bg-red-100';   fg = 'text-red-800'; }
        else                           { bg = 'bg-slate-100'; fg = 'text-slate-700'; }
        return '<span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium ' + bg + ' ' + fg + '">' +
            USDmRenderer._statusDot(state) +
            '<span>' + label + (extra ? ' <span class="font-mono">' + extra + '</span>' : '') + '</span>' +
        '</span>';
    },

    _chainBadge: function(chain) {
        var label, cls;
        if (chain === 'celo')      { label = 'Celo';  cls = 'bg-yellow-50 text-yellow-700'; }
        else if (chain === 'monad'){ label = 'Monad'; cls = 'bg-violet-50 text-violet-700'; }
        else                       { label = chain;   cls = 'bg-slate-100 text-slate-700'; }
        return '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ' + cls + '">' + label + '</span>';
    },

    _tierPill: function(tier) {
        var bg, fg, label;
        if (tier === 1)      { bg = 'bg-green-100'; fg = 'text-green-800'; label = 'Tier 1'; }
        else if (tier === 2) { bg = 'bg-amber-100'; fg = 'text-amber-800'; label = 'Tier 2'; }
        else                 { bg = 'bg-slate-200'; fg = 'text-slate-700'; label = 'Tier ' + tier; }
        return '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ' + bg + ' ' + fg + '">' + label + '</span>';
    },

    _formatToken: function(num, decimals) {
        if (num === null || num === undefined) return '-';
        decimals = decimals !== undefined ? decimals : 2;
        return num.toLocaleString('en-US', { maximumFractionDigits: decimals, minimumFractionDigits: decimals });
    },

    // Drift severity for API↔RPC bucket comparison.
    _driftState: function(pct) {
        var abs = Math.abs(pct || 0);
        if (abs < 5)  return 'ok';
        if (abs < 10) return 'warn';
        return 'critical';
    },

    // Monad ex-POL coverage: ReserveV2 holdings divided by USDm outside the
    // Mento-seeded RLS/OLS pools. Par is the user-protection threshold.
    _exPolCoverageState: function(ratio) {
        if (ratio == null) return 'unknown';
        return ratio >= 1 ? 'ok' : 'critical';
    },

    // Stable-only Reserve coverage state. Thresholds from the editorial
    // handoff: ≥1.10 green / 1.00–1.10 neutral / 0.95–1.00 warn / <0.95 alert.
    _stableOnlyState: function(ratio) {
        if (ratio == null) return 'unknown';
        if (ratio >= 1.10) return 'ok';
        if (ratio >= 1.00) return 'neutral';
        if (ratio >= 0.95) return 'warn';
        return 'critical';
    },

    // ============================================================
    // pre-render — runs before common renderer paints summary cards.
    // ============================================================
    preRender: function(data, history) {
        var specific = data.asset_specific || {};
        if (specific.type !== 'fiat-stable-reserve-backed') return;
        if(history && history.schema_version==='usdm-monad-reference-history/1') {
            history.reference_history={schema_version:'bm-reference-history/1',kind:'oracle_reference',label:'Mento venue reference · USD per Monad USDm',qualification:'Sparse Mento getAmountOut venue-reference observations, with original quote clocks. Self-referential pool pricing is not independent market discovery, backing or executable depth. Gaps are not interpolated; no independent stability band is derived.'};
            history.coverage_gaps=[];
            history.entries.forEach(function(r,i){if(i && Date.parse(r.timestamp)-Date.parse(history.entries[i-1].timestamp)>90*60000) history.coverage_gaps.push({from:history.entries[i-1].timestamp,to:r.timestamp});});
        }
        var s = data.summary;
        if (!s) return;

        // PegTracker emits USDm's collateral_ratio as a raw ratio (1.296);
        // common.js expects percentage (129.60). Normalize the live datum +
        // every history entry so the standard summary card + CR chart work.
        //
        // The old guard here was `if (cr < 2) cr *= 100`, which inverted at and
        // above 2.0: double-collateralised — the healthiest state this asset
        // can reach — rendered as "2.00%", the most alarming number on the
        // page. Reachable on roughly a 35% supply contraction against a flat
        // reserve. Scale is now resolved from the feed's declaration or an
        // explicit asset list, never from the value's magnitude.
        s.collateral_ratio = CommonRenderer.normalizeCollateralRatio(
            s.collateral_ratio, 'usdm', s);
        s.collateral_ratio_scale = 'percent';
        if (history && Array.isArray(history.entries)) {
            history.entries.forEach(function(e) {
                e.collateral_ratio = CommonRenderer.normalizeCollateralRatio(
                    e.collateral_ratio, 'usdm', e);
                e.collateral_ratio_scale = 'percent';
            });
        }

        // Synthesize collateral_ratio_alt — common.renderSummaryCards reads
        // .label unconditionally. When the analyzer publishes the stable-only
        // bucket fields, surface stable-only coverage here (the editorial
        // headline: 16% of Reserve is volatile, stable-asset view (including EUR/USD risk) is barely
        // covered). Otherwise fall back to Reserve / USDm-only.
        // The current issuer overlay supersedes only the stale issuer-score alert;
        // retain every measured backing, concentration and source-health warning.
        if (data.issuer && data.issuer.issuer_score_status === 'ok' &&
            data.issuer.issuer_score_source === 'riskAnalyst:authored') {
            data.risk_flags = (data.risk_flags || []).filter(function(flag) {
                return !(flag.code === 'RISK_FEED_STALE' && flag.risk_feed_slug === 'usdm');
            });
        }
        var agg = specific.aggregate || {};
        specific.reserve_classification_incomplete = ((data.backing || {}).classification_exclusion_diagnostic || {}).status === 'measured_scope_excludes_unclassified_identity_gap_not_solvency';
        if (specific.reserve_classification_incomplete) {
            data.backing.collateral_ratio = null;
            data.backing.surplus_deficit = null;
        }
        var stableOnlyAggRatio = agg.stablecoin_aggregate_ratio_stable_only;
        if (stableOnlyAggRatio != null) {
            s.collateral_ratio_alt = {
                label: 'Stable-Only Coverage',
                value: stableOnlyAggRatio * 100,
                is_currency: false
            };
        } else {
            var altValue = (agg.reserve_to_supply_ratio != null) ? agg.reserve_to_supply_ratio * 100 : 0;
            s.collateral_ratio_alt = {
                label: 'Reserve / USDm only',
                value: altValue,
                is_currency: false
            };
        }

        // ─── API-vs-on-chain corrected overlay ─────────────────────────
        // When the analyzer publishes *_corrected fields, the Mento /reserve
        // API is undercounting Ethereum-side reserves (currently $4.4M AUSD at
        // the Ops Safe). Surface the corrected numbers as primary in the top
        // summary cards via card_overrides; the headline panel (§1) shows the
        // full dual-display treatment.
        var hasCorrected = (agg.stablecoin_aggregate_ratio_corrected != null);
        if (hasCorrected) {
            var apiGrossPct = (agg.total_reserve_usd_api != null && agg.total_stablecoin_debt_usd > 0) ? agg.total_reserve_usd_api / agg.total_stablecoin_debt_usd * 100 : null;
            var correctedGrossPct = agg.stablecoin_aggregate_ratio_corrected * 100;
            var apiStableOnlyPct = (!specific.reserve_classification_incomplete && agg.total_reserve_stable_only_usd_api != null && agg.total_stablecoin_debt_usd > 0) ? agg.total_reserve_stable_only_usd_api / agg.total_stablecoin_debt_usd * 100 : null;
            var correctedStableOnlyPct = (!specific.reserve_classification_incomplete && agg.stablecoin_aggregate_ratio_stable_only_corrected != null) ? agg.stablecoin_aggregate_ratio_stable_only_corrected * 100 : null;

            // NOTE: we intentionally do NOT rewrite s.collateral_ratio with
            // the corrected value — the CR History chart's series is built
            // from API-only history entries, and a same-day step-up tip would
            // misrepresent the time series. Instead we override the top
            // "Collateral Ratio" + "Stable-Only Coverage" summary cards via
            // card_overrides to surface BOTH numbers (corrected primary,
            // API subdued) without touching the chart datum.
            //
            // Total Backing + Surplus / Deficit ARE rewritten to on-chain
            // reality because those reflect today's portfolio composition,
            // not a time series tip.
            if (agg.total_reserve_usd_corrected != null) {
                s.total_backing = agg.total_reserve_usd_corrected;
                if (agg.total_stablecoin_debt_usd != null) {
                    s.surplus_deficit = agg.total_reserve_usd_corrected - agg.total_stablecoin_debt_usd;
                }
            }

            // card_overrides — replace the raw % value with a 2-line block:
            //   primary: corrected (large, color-coded)
            //   secondary: "API X.XX% ⓘ" (small, strikethrough, with tooltip)
            var ethDeltaUsdM = (specific.ethereum_state && specific.ethereum_state.api_vs_on_chain_delta_usd != null) ?
                (specific.ethereum_state.api_vs_on_chain_delta_usd / 1e6).toFixed(2) : null;
            var missingSyms = (specific.ethereum_state && Array.isArray(specific.ethereum_state.missing_from_api_symbols)) ?
                specific.ethereum_state.missing_from_api_symbols.join(', ') : 'AUSD';
            var tooltipText = 'Measured Ethereum wallets + Monad ReserveV2 + issuer other legs. The issuer full scope also includes LP collateral; differences are not evidence of API error.';

            function correctedCardHtml(correctedPct, apiPct, colorCls) {
                return '<div class="' + colorCls + '">' + correctedPct.toFixed(2) + '%</div>' +
                    '<div class="text-xs text-slate-400 font-normal mt-1" title="' + tooltipText + '">' +
                        '<span class="">Issuer scope ' + (apiPct != null ? apiPct.toFixed(2) + '%' : '—') + '</span>' +
                        ' ⓘ' +
                    '</div>';
            }

            var grossColor = correctedGrossPct >= 100 ? 'positive' : 'negative';
            var stableColor = correctedStableOnlyPct != null && correctedStableOnlyPct >= 100 ? 'positive' :
                              correctedStableOnlyPct != null && correctedStableOnlyPct >= 95 ? 'warning' : 'negative';

            var overrides = {
                'Collateral Ratio': {
                    value: correctedCardHtml(correctedGrossPct, apiGrossPct, ''),
                    cls: grossColor,
                    subtext: 'Measured legs; narrower than issuer full collateral scope.'
                }
            };
            if (correctedStableOnlyPct != null) {
                overrides['Stable-Only Coverage'] = {
                    value: correctedCardHtml(correctedStableOnlyPct, apiStableOnlyPct, ''),
                    cls: stableColor,
                    subtext: 'On-chain verified. Reserve ex CELO + ETH + stETH ÷ all Mento stablecoin debt.'
                };
            }
            specific.card_overrides = Object.assign({}, specific.card_overrides || {}, overrides);
        }

        // Per-entry chart overlay: stable-only coverage as the second series.
        // renderCRChart reads e.collateral_ratio_alt; populate it from the new
        // per-snapshot stable_only_coverage_ratio (ratio scale → percent).
        if (history && Array.isArray(history.entries)) {
            history.entries.forEach(function(e) {
                if (e.stable_only_coverage_ratio != null) {
                    e.collateral_ratio_alt = e.stable_only_coverage_ratio * 100;
                }
            });
        }

        // Synthesize backing_breakdown — common.renderBreakdownTable +
        // renderPieChart both iterate this array. Map the aggregate custodian
        // split onto the standard breakdown shape; richer per-chain detail
        // lives in §5 Chain Breakdown below.
        //
        // Prefer `custodian_breakdown_corrected` when the analyzer publishes
        // it (Ethereum on-chain sweep caught tokens absent from /reserve API,
        // currently AUSD at Ops Safe). Falls through to the API-only breakdown
        // when the corrected fields are missing — same graceful degradation
        // as the headline cards. Caption explaining the delta is appended in
        // render() after common.js paints the table.
        data.backing_breakdown = [
            { label: 'USD stable assets', value: agg.total_reserve_usd_stable_bucket },
            { label: 'EUR stable assets (USD marked)', value: agg.total_reserve_eur_stable_bucket },
            { label: 'Volatile assets (CELO / ETH / stETH)', value: agg.total_reserve_volatile_bucket },
            { label: 'Other collateral', value: agg.total_reserve_other_bucket }
        ].filter(function(row) { return row.value != null && row.value > 0; });
        var partitionTotal = data.backing_breakdown.reduce(function(sum, row) { return sum + row.value; }, 0);
        data.backing_breakdown.forEach(function(row) { row.pct = partitionTotal ? row.value / partitionTotal * 100 : 0; });

        // CR chart band — stable-only clusters near par while gross coverage
        // sits around 126%; keep both named series continuously visible.
        specific.chart_y_min = 90;
        specific.chart_y_max = 130;
        specific.chart_bands = {
            // ⚠️ display_only: these bands exist to keep the CR chart legible, not to
            // score the asset. CommonRenderer.backingRating honours chart_bands as a
            // rating override, so without this flag a drawing decision silently
            // becomes a scoring one — a shading boundary makes a poor rating
            // boundary, collapsing 97% and 60% into the same 1/5.
            display_only: true,
            critical: [0, 98],
            thin: [98, 100],
            amber: [100, 102],
            healthy: [102, 200],
            min_line: 100,
            max_line: null,
            // Analyzer provenance is authoritative: flagged snapshots remain
            // in the export for auditability but are excluded from the chart.
            // Missing `suspect` keys in older cached exports remain visible.
            // Suggested bounds keep today's two bands legible but yield to a
            // genuine, unflagged deterioration outside the normal envelope.
            exclude_suspect: true
        };
        specific.chart_title = 'Coverage History — pre-Oct 17 incomplete-sweep observations excluded; no historical restatement';
        specific.chart_dataset_label = stableOnlyAggRatio != null ? 'All Collateral' : 'Reserve / Σ(stablecoins)';
        if (stableOnlyAggRatio != null) {
            specific.chart_alt_dataset_label = 'Stable Only';
        }
        if ((data.backing || {}).classification_exclusion_diagnostic) {
            specific.chart_title = 'Historical source-scope ratios — current stable-denominated coverage unqualified';
            specific.chart_dataset_label = 'Historical gross ratio · source scope';
            specific.chart_alt_dataset_label = 'Historical classified subset · incomplete';
        }
        if (specific.reserve_classification_incomplete) {
            data.backing.coverage_withheld = true;
            var qualification='Coverage withheld: valuation, stable eligibility and liability scope remain incomplete. Dated token-inventory binding does not restore a complete ratio.';
            data.backing.collateral_ratio_basis=qualification;
            s.collateral_ratio_basis=qualification;
            data.backing.surplus_deficit_basis='No complete surplus or deficit is established while valuation, stable eligibility and liability scope remain incomplete.';
            s.surplus_deficit_basis=data.backing.surplus_deficit_basis;
            data.risk_flags=(data.risk_flags || []).map(function(flag){
                if(flag.type!=='reserve_classification_incomplete')return flag;
                return Object.assign({},flag,{message:'Coverage remains withheld: valuation, stable eligibility and liability scope remain incomplete. The classified subset is not complete coverage or a proven shortfall; no replacement ratio is adopted.'});
            });
            s.collateral_ratio = null;
            s.surplus_deficit = null;
            s.collateral_ratio_alt = {label:'Coverage withheld',value:null,is_currency:false};
            data.backing.collateral_ratio = null;
            data.backing.surplus_deficit = null;
            specific.card_overrides = {};
            [history,history && history._backing_history].forEach(function(series){
                if(series && Array.isArray(series.entries)) series.entries.forEach(function(e){e.collateral_ratio=null;e.collateral_ratio_alt=null;e.stable_only_coverage_ratio=null;});
            });
            specific.chart_title='Coverage history withheld — incomplete valuation and liability perimeter';
        }
    },

    _renderModelQualification: function(data) {
        var b=data.backing||{},q=b.classification_exclusion_diagnostic;
        if(!q || q.status!=='measured_scope_excludes_unclassified_identity_gap_not_solvency')return '';
        var e=CommonRenderer._escapeAttr;
        return '<section class="panel" id="usdm-model-qualification"><div class="panel-title">Stable-denominated coverage unavailable — dated source classification</div><p class="text-sm">The legacy source model excluded a material reserve row from its classified subset. That subset is not complete reserve coverage or a proven shortfall. The separately dated Celo inventory disclosure binds the exact token and wallets; it does not retroactively change earlier marks or restore a complete denominator.</p><p class="text-sm mt-2">No conditional replacement ratio or extra gross assets are selected. Gross reserve / all Mento debt and gross reserve / full USDm supply retain different denominators. LP exclusions and the reserve-backed versus CDP debt split remain separate limitations.</p><details class="mt-3"><summary class="cursor-pointer text-sm font-semibold">Dated exclusion diagnostic — not the current coverage headline</summary><p class="text-sm mt-2">Classified subset '+CommonRenderer.formatCurrency(q.classified_subset_usd)+'; excluded bucket as recorded '+CommonRenderer.formatCurrency(q.unclassified_bucket_usd)+'. Legacy subset ratio '+e(q.stable_only_over_all_mento_debt_pct)+'%, observation '+e(q.original_financial_as_of)+'. This is not a conservative loss estimate or a complete solvency ratio.</p></details></section>';
    },

    // ============================================================
    // entry point
    // ============================================================
    render: function(data) {
        var container = document.getElementById('backing-extra-panels');
        if (!container) return;
        var specific = data.asset_specific || {};
        if (specific.type !== 'fiat-stable-reserve-backed') return;

        var html = USDmRenderer._renderModelQualification(data);
        html += USDmRenderer._renderHeadlineCard(specific, data.summary);
        html += USDmRenderer._renderReserveBuckets(specific.aggregate || {}, specific.reserve_classification_incomplete);
        html += USDmRenderer._renderMonadReserveTable(specific.monad_state || {});
        html += USDmRenderer._renderSupplyDistribution(specific.monad_state || {});

        html += USDmRenderer._renderChainBreakdown(specific);

        html += USDmRenderer._renderDataIntegrity(specific);

        container.innerHTML = html;
        if(typeof CoverageInventory!=="undefined") CoverageInventory.load("usdm");
        var contracts = document.getElementById('contract-extra-panels');
        if (contracts) contracts.innerHTML = USDmRenderer._renderGovernance(specific.governance_state || {});
        var deps = document.getElementById('dependencies-extra-panels');
        if (deps) deps.innerHTML = USDmRenderer._renderFXSynthetics(specific.monad_state || {});
        var legacy = document.getElementById('asset-specific-panels');
        if (legacy) legacy.innerHTML = '';

        document.querySelectorAll('.axis-section').forEach(function(section) {
            section.style.minWidth = '0';
            section.querySelectorAll('.panel').forEach(function(panel) { panel.style.minWidth = '0'; });
            section.querySelectorAll('table').forEach(function(table) {
                if (table.parentElement.getAttribute('data-usdm-scroll') === '1') return;
                var scroll = document.createElement('div');
                scroll.setAttribute('data-usdm-scroll', '1');
                scroll.style.cssText = 'max-width:100%;overflow-x:auto;';
                table.parentElement.insertBefore(scroll, table);
                scroll.appendChild(table);
            });
        });

        // Backing Breakdown caption — append after common.renderBreakdownTable
        // paints. common.js owns #breakdown-caption (writes the generic
        // "% column is share of displayed backing" note); we tack on the USDm
        // on-chain-corrected note when the analyzer has flagged the API
        // undercount. Idempotent in case render() runs twice.
        var agg = specific.aggregate || {};
        var hasCorrectedCustody = (agg.custodian_breakdown_corrected != null);
        var cap = document.getElementById('breakdown-caption');
        if (cap && hasCorrectedCustody && cap.querySelector('[data-usdm-corrected]') == null) {
            var addendum = document.createElement('div');
            addendum.setAttribute('data-usdm-corrected', '1');
            addendum.className = 'mt-2 text-xs text-slate-500 dark:text-slate-400 border-l-2 border-amber-300 pl-3 py-1';
            addendum.innerHTML = '<span class="font-semibold text-slate-700 dark:text-slate-200">ⓘ </span>' + USDM_CORRECTED_BREAKDOWN_NOTE;
            cap.appendChild(addendum);
        }
    },

    // ============================================================
    // §1 Headline Card
    // ============================================================
    _renderHeadlineCard: function(specific, s) {
        if(specific.reserve_classification_incomplete) return '<div class="panel" data-usdm-coverage-withheld><div class="panel-title">Reserve accounting · coverage withheld</div><p>Stable-denominated valuation, reserve classification and liability-perimeter reconciliation remain incomplete. No complete collateral ratio, surplus/deficit or derived health band is established. Gross Mento-wide and classified-subset observations remain diagnostics, not USDm holder coverage. The issuer full reserve scope may include LP collateral outside the measured legs.</p></div>';
        var agg = specific.aggregate || {};
        var cb = agg.custodian_breakdown_corrected || agg.custodian_breakdown || {};
        var eth = specific.ethereum_state || {};

        var totalSupply = s.total_supply;
        var totalBacking = s.total_backing;
        var surplus = s.surplus_deficit;
        var surplusCls = surplus >= 0 ? 'text-green-600' : 'text-red-600';

        var custTotal = (cb.hot_usd || 0) + (cb.cold_usd || 0) + (cb.ops_usd || 0);
        function custPct(v) { return custTotal > 0 ? ((v / custTotal) * 100).toFixed(1) + '%' : '—'; }

        // Corrected (on-chain) vs API-headline pair for the gross ratio.
        // Corrected is published when the analyzer's Ethereum sweep finds the
        // /reserve API under-listing tokens at the reserve wallets.
        var hasCorrected = (agg.stablecoin_aggregate_ratio_corrected != null);
        var apiGrossPct = (agg.total_reserve_usd_api != null && agg.total_stablecoin_debt_usd > 0) ? agg.total_reserve_usd_api / agg.total_stablecoin_debt_usd * 100 : null;
        var correctedGrossPct = hasCorrected ? (agg.stablecoin_aggregate_ratio_corrected * 100) : null;
        var apiStableOnlyPct = (!specific.reserve_classification_incomplete && agg.total_reserve_stable_only_usd_api != null && agg.total_stablecoin_debt_usd > 0) ? agg.total_reserve_stable_only_usd_api / agg.total_stablecoin_debt_usd * 100 : null;
        var correctedStableOnlyPct = (!specific.reserve_classification_incomplete && agg.stablecoin_aggregate_ratio_stable_only_corrected != null) ? (agg.stablecoin_aggregate_ratio_stable_only_corrected * 100) : null;
        var apiRsrPct = (agg.total_reserve_usd_api != null && totalSupply > 0) ? agg.total_reserve_usd_api / totalSupply * 100 : null;
        var correctedRsrPct = (agg.reserve_to_supply_ratio_corrected != null) ? (agg.reserve_to_supply_ratio_corrected * 100) : null;

        // Headline tile uses corrected when available, API otherwise.
        var crPct = correctedGrossPct != null ? correctedGrossPct : apiGrossPct;
        var crCls = crPct >= 100 ? 'text-green-600' : 'text-red-600';

        var rsr = correctedRsrPct != null ? correctedRsrPct : apiRsrPct;
        var sar = correctedGrossPct != null ? correctedGrossPct : apiGrossPct;

        // Tooltip body shared across the dual-display tiles.
        var deltaUsdM = (eth.api_vs_on_chain_delta_usd != null) ? (eth.api_vs_on_chain_delta_usd / 1e6).toFixed(2) : null;
        var missingSyms = Array.isArray(eth.missing_from_api_symbols) ? eth.missing_from_api_symbols.join(', ') : '';
        var undercountTooltip = 'Measured legs are narrower than issuer collateral scope, which includes protocol-owned LP assets. No complete synchronous audit or historical restatement is claimed.';

        // Stable-only headline. Only present once the PegTracker analyzer
        // emits bucket fields; until then, the tile + sub-text degrade silently.
        var stableOnlyRatio = correctedStableOnlyPct != null ? (correctedStableOnlyPct / 100) : agg.stablecoin_aggregate_ratio_stable_only;
        var stableOnlyPct = correctedStableOnlyPct != null ? correctedStableOnlyPct : apiStableOnlyPct;
        var volatileBucket = agg.total_reserve_volatile_bucket;
        var hasStableOnly = (stableOnlyPct != null);
        var crSubtext = hasStableOnly && volatileBucket != null ?
            'Includes ' + CommonRenderer.formatCurrencyExact(volatileBucket) +
            ' volatile collateral (CELO + ETH + stETH); see Stable-Only Coverage for the stable-asset view (including EUR/USD risk).' :
            '';
        var stableOnlyState = USDmRenderer._stableOnlyState(stableOnlyRatio);
        var stableOnlyCls = stableOnlyState === 'ok' ? 'text-green-600' :
                            stableOnlyState === 'neutral' ? 'text-slate-800 dark:text-slate-100' :
                            stableOnlyState === 'warn' ? 'text-amber-600' :
                            stableOnlyState === 'critical' ? 'text-red-600' : 'text-slate-600';
        var stableOnlySub = (volatileBucket != null) ?
            'Reserve excluding CELO + ETH + stETH ÷ all Mento stablecoin debt. Strips ' +
            CommonRenderer.formatCurrencyExact(volatileBucket) + ' of volatile assets from the headline.' :
            'Reserve excluding volatile collateral ÷ all Mento stablecoin debt.';

        // Subdued "API: 0.94x" suffix used on the gross + stable-only tiles
        // and on the Row 3 ratios. The corrected number is the primary mark.
        function apiSuffix(apiPct) {
            if (apiPct == null) return '';
            return '<div class="text-xs text-slate-400 mt-1" title="' + undercountTooltip + '">' +
                '<span class="">Issuer scope ' + apiPct.toFixed(2) + '%</span>' +
                ' <span class="ml-1">ⓘ Scope difference</span>' +
            '</div>';
        }

        var html = '<div class="panel">' +
            '<div class="panel-title flex items-center gap-2">' +
                '<span>Mento Dollar — Reserve-Backed Stable</span>' +
                USDmRenderer._chainBadge('celo') +
                USDmRenderer._chainBadge('monad') +
            '</div>' +

            // Row 1: aggregate metrics. Grid bumps to 5 cols on lg+ when the
            // analyzer has emitted the stable-only headline so it sits next to
            // the gross Collateral Ratio tile.
            '<div class="grid grid-cols-2 md:grid-cols-4 ' + (hasStableOnly ? 'lg:grid-cols-5 ' : '') + 'gap-3 mb-4">' +
                '<div class="bg-slate-50 dark:bg-slate-700 rounded-lg p-3">' +
                    '<div class="text-xs text-slate-500 uppercase font-medium">Total Supply (USDm)</div>' +
                    '<div class="text-lg font-bold text-slate-800 dark:text-slate-100">' + CommonRenderer.formatCurrencyExact(totalSupply) + '</div>' +
                '</div>' +
                '<div class="bg-slate-50 dark:bg-slate-700 rounded-lg p-3">' +
                    '<div class="text-xs text-slate-500 uppercase font-medium">Total Backing</div>' +
                    '<div class="text-lg font-bold text-slate-800 dark:text-slate-100">' + CommonRenderer.formatCurrencyExact(totalBacking) + '</div>' +
                '</div>' +
                '<div class="bg-slate-50 dark:bg-slate-700 rounded-lg p-3">' +
                    '<div class="text-xs text-slate-500 uppercase font-medium">Collateral Ratio' +
                        (hasCorrected ? ' <span class="text-[10px] font-normal text-slate-400 normal-case">measured legs</span>' : '') + '</div>' +
                    '<div class="text-lg font-bold ' + crCls + '">' + (crPct != null ? crPct.toFixed(2) + '%' : '—') + '</div>' +
                    (hasCorrected ? apiSuffix(apiGrossPct) : '') +
                    (crSubtext ? '<div class="text-xs text-slate-400 mt-1">' + crSubtext + '</div>' : '') +
                '</div>' +
                (hasStableOnly ?
                    '<div class="bg-slate-50 dark:bg-slate-700 rounded-lg p-3">' +
                        '<div class="text-xs text-slate-500 uppercase font-medium">Stable-Only Coverage' +
                            (hasCorrected ? ' <span class="text-[10px] font-normal text-slate-400 normal-case">measured legs</span>' : '') + '</div>' +
                        '<div class="text-lg font-bold ' + stableOnlyCls + '">' + (stableOnlyPct != null ? stableOnlyPct.toFixed(2) + '%' : '—') + '</div>' +
                        (hasCorrected ? apiSuffix(apiStableOnlyPct) : '') +
                        '<div class="text-xs text-slate-400 mt-1">' + stableOnlySub + '</div>' +
                    '</div>'
                : '') +
                '<div class="bg-slate-50 dark:bg-slate-700 rounded-lg p-3">' +
                    '<div class="text-xs text-slate-500 uppercase font-medium">Surplus / Deficit</div>' +
                    '<div class="text-lg font-bold ' + surplusCls + '">' + CommonRenderer.formatCurrencyExact(surplus) + '</div>' +
                '</div>' +
            '</div>' +

            '<p class="text-xs text-slate-500 mb-4">Custodian allocation is not reconciled for the measured-leg scope. Reserve buckets and per-chain holdings are shown below.</p>' +

            // Row 3: two side-by-side ratios
            '<div class="grid grid-cols-1 md:grid-cols-2 gap-3">' +
                '<div class="border border-slate-200 dark:border-slate-700 rounded-lg p-3">' +
                    '<div class="text-xs text-slate-500 uppercase font-medium">Reserve / USDm only' +
                        (hasCorrected ? ' <span class="text-[10px] font-normal text-slate-400 normal-case">measured legs</span>' : '') + '</div>' +
                    '<div class="text-xl font-bold text-slate-800 dark:text-slate-100">' + (rsr != null ? rsr.toFixed(2) + '%' : '—') + '</div>' +
                    (hasCorrected ? apiSuffix(apiRsrPct) : '') +
                    '<div class="text-xs text-slate-400 mt-1">Shared reserve divided by USDm supply only; does not establish coverage of all Mento liabilities.</div>' +
                '</div>' +
                '<div class="border border-slate-200 dark:border-slate-700 rounded-lg p-3" title="Lower because the Reserve also backs EURm / GBPm / JPYm / CHFm.">' +
                    '<div class="text-xs text-slate-500 uppercase font-medium">Reserve / All Stablecoin Debt' +
                        (hasCorrected ? ' <span class="text-[10px] font-normal text-slate-400 normal-case">measured legs</span>' : '') + '</div>' +
                    '<div class="text-xl font-bold text-slate-800 dark:text-slate-100">' + (sar != null ? sar.toFixed(2) + '%' : '—') + '</div>' +
                    (hasCorrected ? apiSuffix(apiGrossPct) : '') +
                    '<div class="text-xs text-slate-400 mt-1">Reserve vs USDm + EURm + GBPm + JPYm + CHFm combined.</div>' +
                '</div>' +
            '</div>' +

            '<div class="mt-3 text-xs text-slate-500 border-l-2 border-amber-300 pl-3 py-1">Measured scope combines four Ethereum wallets (including EUROP and native ETH), Monad ReserveV2, and issuer-reported other legs. Monad protocol-owned LP collateral and smaller operational balances are excluded from the narrower wallet lens. Issuer full scope and measured scope are different observations. Historical observations before the repaired sweep are incomplete and excluded from the coverage chart, without restating balances.</div>' +

        '</div>';
        return html;
    },

    // ============================================================
    // §1b Reserve Bucket Breakdown — USD-stable / EUR-stable / Volatile / Other
    // ============================================================
    // Renders only when the PegTracker analyzer has emitted the bucket fields
    // under aggregate.*. Editorial goal: surface the volatile slice (CELO +
    // stETH) explicitly so "is the volatile counted as collateral?" is
    // answered at a glance.
    _renderReserveBuckets: function(agg, classificationIncomplete) {
        // Prefer on-chain corrected bucket totals when the analyzer publishes
        // them. The corrected USD-stable bucket folds in AUSD held at the
        // Ethereum Ops Safe — absent from the Mento /reserve API headline.
        // EUR-stable / Volatile / Other are typically unchanged from API
        // values but their displayed % shares rebase against the corrected
        // total. Falls back to API-only when the corrected fields are missing.
        var hasCorrected = (agg.total_reserve_usd_stable_bucket_corrected != null);
        var usd = hasCorrected ? agg.total_reserve_usd_stable_bucket_corrected : agg.total_reserve_usd_stable_bucket;
        var eur = hasCorrected ? agg.total_reserve_eur_stable_bucket_corrected : agg.total_reserve_eur_stable_bucket;
        var vol = hasCorrected ? agg.total_reserve_volatile_bucket_corrected : agg.total_reserve_volatile_bucket;
        var other = hasCorrected ? agg.total_reserve_other_bucket_corrected : agg.total_reserve_other_bucket;
        if (usd == null && eur == null && vol == null && other == null) return '';

        usd = usd || 0; eur = eur || 0; vol = vol || 0; other = other || 0;
        var total = usd + eur + vol + other;
        if (total <= 0) return '';

        function pct(v) { return (v / total) * 100; }
        var buckets = [
            { label: 'USD-stable',              value: usd,   color: '#22c55e', note: '' },
            { label: 'EUR-stable',              value: eur,   color: '#3b82f6', note: '' },
            { label: 'Volatile (CELO + ETH + stETH)', value: vol,   color: '#f59e0b', note: classificationIncomplete ? 'Volatile bucket; current coverage unavailable' : 'Excluded from classified stable-asset subset' },
            { label: 'Other',                   value: other, color: '#94a3b8', note: '' }
        ];

        var bar = buckets.map(function(b) {
            var w = pct(b.value);
            if (w <= 0) return '';
            return '<div style="width:' + w + '%; background:' + b.color + '" title="' + b.label + ' — ' + CommonRenderer.formatCurrencyExact(b.value) + ' (' + w.toFixed(1) + '%)"></div>';
        }).join('');

        var rows = buckets.map(function(b) {
            var p = pct(b.value);
            return '<tr>' +
                '<td><span class="inline-block w-2 h-2 rounded-sm align-middle mr-2" style="background:' + b.color + '"></span><span class="font-medium">' + b.label + '</span>' +
                    (b.note ? '<div class="text-xs text-slate-400 ml-4">' + b.note + '</div>' : '') + '</td>' +
                '<td class="text-right font-mono">' + CommonRenderer.formatCurrencyExact(b.value) + '</td>' +
                '<td class="text-right font-mono">' + p.toFixed(1) + '%</td>' +
            '</tr>';
        }).join('');

        var titleSuffix = hasCorrected ?
            ' <span class="text-xs font-normal text-slate-500">stable vs volatile · measured legs</span>' :
            ' <span class="text-xs font-normal text-slate-500">stable vs volatile</span>';

        var captionRow = hasCorrected ?
            '<div class="mt-3 text-xs text-slate-500 dark:text-slate-400 border-l-2 border-amber-300 pl-3 py-1">' +
                '<span class="font-semibold text-slate-700 dark:text-slate-200">ⓘ </span>' +
                USDM_CORRECTED_BUCKETS_NOTE +
            '</div>' : '';

        return '<div class="panel">' +
            '<div class="panel-title">Reserve Composition by Bucket' + titleSuffix + '</div>' +
            '<div class="text-xs text-slate-500 mb-3">Mento Reserve totals ' + CommonRenderer.formatCurrencyExact(total) + '. '+(classificationIncomplete ? 'Current stable-denominated coverage is unavailable because valuation, stable eligibility and liability scope remain incomplete. Bucket totals do not supply a replacement ratio.' : 'The Volatile bucket (CELO + ETH + stETH) is separate from the classified stable-asset subset.')+'</div>' +
            '<div class="flex h-4 rounded overflow-hidden bg-slate-200 mb-3">' + bar + '</div>' +
            '<table class="data-table">' +
                '<thead><tr>' +
                    '<th>Bucket</th>' +
                    '<th class="text-right">USD Value</th>' +
                    '<th class="text-right">% of Reserve</th>' +
                '</tr></thead>' +
                '<tbody>' + rows + '</tbody>' +
            '</table>' +
            captionRow +
        '</div>';
    },

    // ============================================================
    // §2 Monad Reserve Composition
    // ============================================================
    _renderMonadReserveTable: function(monad) {
        var rc = monad.reserve_composition || {};
        var symbols = Object.keys(rc);
        if (symbols.length === 0) {
            return '<div class="panel"><div class="panel-title">Monad Reserve Composition</div>' +
                '<div class="text-slate-400 text-sm">No on-chain reserve data.</div></div>';
        }

        var rows = symbols.map(function(sym) {
            var r = rc[sym];
            return '<tr>' +
                '<td class="font-medium">' + sym + '</td>' +
                '<td class="text-right font-mono">' + USDmRenderer._formatToken(r.balance) + '</td>' +
                '<td class="text-right font-mono">' + CommonRenderer.formatCurrencyExact(r.usd_value) + '</td>' +
                '<td class="text-right font-mono">' + (r.pct != null ? r.pct.toFixed(2) + '%' : '—') + '</td>' +
                '<td class="text-center">' + USDmRenderer._tierPill(r.tier) + '</td>' +
            '</tr>';
        }).join('');

        var rpcTotal = monad.reserve_v2_usd_value;
        var apiTotal = monad.reserve_per_api_usd;
        var driftPct = (monad.api_vs_rpc_drift_pct != null) ? monad.api_vs_rpc_drift_pct * 100 : null;
        var comparison = monad.api_rpc_comparison || {};
        var driftState = driftPct == null ? 'unknown' : (comparison.status === 'scope_difference_unreconciled' ? 'warn' : USDmRenderer._driftState(driftPct));

        return '<div class="panel">' +
            '<div class="panel-title">Monad Reserve Composition <span class="text-xs font-normal text-slate-500">on-chain ReserveV2</span></div>' +
            '<div class="text-xs text-slate-500 mb-3">Live ReserveV2 holdings on Monad. Tier-1 (USDC) is the trust anchor; Tier-3 (USDT0) is a bridged dependency.</div>' +
            '<table class="data-table">' +
                '<thead><tr>' +
                    '<th>Asset</th>' +
                    '<th class="text-right">Balance</th>' +
                    '<th class="text-right">USD Value</th>' +
                    '<th class="text-right">Bucket %</th>' +
                    '<th class="text-center">Tier</th>' +
                '</tr></thead>' +
                '<tbody>' + rows + '</tbody>' +
            '</table>' +
            '<div class="mt-3 flex flex-wrap items-center gap-3 text-sm">' +
                '<span class="text-slate-600 dark:text-slate-300">On-chain ReserveV2: <span class="font-mono font-semibold">' + CommonRenderer.formatCurrencyExact(rpcTotal) + '</span></span>' +
                '<span class="text-slate-500">·</span>' +
                '<span class="text-slate-600 dark:text-slate-300">API reports: <span class="font-mono font-semibold">' + CommonRenderer.formatCurrencyExact(apiTotal) + '</span></span>' +
                '<span class="text-slate-500">·</span>' +
                USDmRenderer._statusPill('API / wallet scope gap', driftState, (driftPct != null ? driftPct.toFixed(2) + '%' : '—')) +
            '</div>' +
        '</div>';
    },

    // ============================================================
    // §3 Monad Supply Distribution
    // ============================================================
    _renderSupplyDistribution: function(monad) {
        var rls = monad.usdm_supply_in_rls_pools || 0;
        var ols = monad.usdm_supply_in_ols_pools || 0;
        var retail = monad.usdm_supply_retail_or_other || 0;
        var total = monad.usdm_supply_total || (rls + ols + retail);
        if (total === 0) {
            return '<div class="panel"><div class="panel-title">Monad USDm Supply Distribution</div>' +
                '<div class="text-slate-400 text-sm">No Monad supply data.</div></div>';
        }
        function p(v) { return ((v / total) * 100).toFixed(2) + '%'; }

        return '<div class="panel">' +
            '<div class="panel-title">Monad USDm Supply Distribution <span class="text-xs font-normal text-slate-500">where does the float sit?</span></div>' +
            '<div class="text-xs text-slate-500 mb-3">USDm circulating on Monad: ' + USDmRenderer._formatToken(total) + ' USDm. FX pools (OLS) are largely Mento-seeded today — high in-pool % is expected.</div>' +
            '<div class="flex h-4 rounded overflow-hidden bg-slate-200 mb-3" title="RLS / OLS / Retail">' +
                '<div style="width:' + (rls    / total * 100) + '%; background:#6366f1"></div>' +
                '<div style="width:' + (ols    / total * 100) + '%; background:#a855f7"></div>' +
                '<div style="width:' + (retail / total * 100) + '%; background:#94a3b8"></div>' +
            '</div>' +
            '<div class="grid grid-cols-1 md:grid-cols-3 gap-3 text-sm">' +
                '<div>' +
                    '<div class="flex items-center gap-2"><span class="inline-block w-3 h-3 rounded-sm" style="background:#6366f1"></span><span class="font-medium">RLS Pools</span></div>' +
                    '<div class="font-mono">' + USDmRenderer._formatToken(rls) + ' USDm <span class="text-slate-400">(' + p(rls) + ')</span></div>' +
                    '<div class="text-xs text-slate-400">Stablecoin/USDm liquidity (USDC, AUSD, USDT0)</div>' +
                '</div>' +
                '<div>' +
                    '<div class="flex items-center gap-2"><span class="inline-block w-3 h-3 rounded-sm" style="background:#a855f7"></span><span class="font-medium">OLS Pools</span></div>' +
                    '<div class="font-mono">' + USDmRenderer._formatToken(ols) + ' USDm <span class="text-slate-400">(' + p(ols) + ')</span></div>' +
                    '<div class="text-xs text-slate-400">FX/USDm liquidity (GBPm, EURm, JPYm, CHFm)</div>' +
                '</div>' +
                '<div>' +
                    '<div class="flex items-center gap-2"><span class="inline-block w-3 h-3 rounded-sm" style="background:#94a3b8"></span><span class="font-medium">Retail / Other</span></div>' +
                    '<div class="font-mono">' + USDmRenderer._formatToken(retail) + ' USDm <span class="text-slate-400">(' + p(retail) + ')</span></div>' +
                    '<div class="text-xs text-slate-400">Wallets and non-Mento venues</div>' +
                '</div>' +
            '</div>' +
        '</div>';
    },

    // ============================================================
    // §4 FX Synthetics
    // ============================================================
    _renderFXSynthetics: function(monad) {
        var fx = monad.fx_synthetic_supplies || {};
        var symbols = Object.keys(fx);
        if (symbols.length === 0) {
            return '<div class="panel"><div class="panel-title">FX Synthetics (Monad)</div>' +
                '<div class="text-slate-400 text-sm">No FX synthetic data.</div></div>';
        }

        var rows = symbols.map(function(sym) {
            var f = fx[sym] || {};
            var pip = f.pct_in_pool;
            var pipCls = (pip != null && pip > 99) ? 'text-amber-600' : 'text-slate-700 dark:text-slate-200';
            return '<tr>' +
                '<td class="font-medium">' + sym + '</td>' +
                '<td class="text-right font-mono">' + USDmRenderer._formatToken(f.supply) + '</td>' +
                '<td class="text-right font-mono">' + USDmRenderer._formatToken(f.in_pool) + '</td>' +
                '<td class="text-right font-mono ' + pipCls + '">' + (pip != null ? pip.toFixed(2) + '%' : '—') + '</td>' +
            '</tr>';
        }).join('');

        return '<div class="panel">' +
            '<div class="panel-title">FX Synthetics on Monad <span class="text-xs font-normal text-slate-500">EURm / GBPm / JPYm / CHFm</span></div>' +
            '<div class="text-xs text-slate-500 mb-3">Mento\'s non-USD stablecoins paired with USDm on Monad. >99% pool-resident = seed liquidity dominated (informational, not alarming).</div>' +
            '<table class="data-table">' +
                '<thead><tr>' +
                    '<th>Asset</th>' +
                    '<th class="text-right">Total Supply</th>' +
                    '<th class="text-right">In USDm Pool</th>' +
                    '<th class="text-right">% In Pool</th>' +
                '</tr></thead>' +
                '<tbody>' + rows + '</tbody>' +
            '</table>' +
        '</div>';
    },

    // ============================================================
    // §5 Chain Breakdown — Celo vs Monad
    // ============================================================
    _renderChainBreakdown: function(specific) {
        var celo = specific.celo_state || {};
        var monad = specific.monad_state || {};
        var eth = specific.ethereum_state || {};
        var hasEth = (eth.reserve_on_chain_usd != null);

        var grossCoverage = monad.reserve_v2_coverage_ratio;
        var grossCovPct = (grossCoverage != null) ? (grossCoverage * 100).toFixed(2) + '%' : '—';
        var retailFloat = monad.usdm_supply_retail_or_other;
        var exPolCoverage = (monad.reserve_v2_usd_value != null && retailFloat != null && retailFloat > 0) ?
            monad.reserve_v2_usd_value / retailFloat : null;
        var exPolState = USDmRenderer._exPolCoverageState(exPolCoverage);
        var exPolCls = exPolState === 'ok' ? 'text-green-600' :
                       exPolState === 'critical' ? 'text-red-600' : 'text-slate-600';
        var exPolPct = (exPolCoverage != null) ? (exPolCoverage * 100).toFixed(2) + '%' : '—';
        var coverageTooltip = 'POL (RLS + OLS pools) is Mento-seeded inventory. Gross coverage includes that inventory; ex-POL coverage compares ReserveV2 with the USDm users actually hold.';

        var lostCell = (celo.lost != null && celo.lost > 0) ?
            '<span class="text-amber-600 font-mono" title="Mento\'s own &quot;lost&quot; transparency field">' + USDmRenderer._formatToken(celo.lost) + ' USDm</span>' :
            '<span class="font-mono text-slate-600">' + USDmRenderer._formatToken(celo.lost) + ' USDm</span>';

        // Ethereum card body — per-token breakdown with by_holder attribution
        // for the Scope difference story (AUSD at Ops Safe).
        var ethBody = '';
        if (hasEth) {
            var rb = eth.reserve_breakdown || {};
            var ethDeltaUsdM = (eth.api_vs_on_chain_delta_usd != null) ? (eth.api_vs_on_chain_delta_usd / 1e6).toFixed(2) : null;
            var ethDeltaPct = (eth.api_vs_on_chain_delta_pct != null) ? (eth.api_vs_on_chain_delta_pct * 100).toFixed(1) : null;
            var missingSet = new Set(Array.isArray(eth.missing_from_api_symbols) ? eth.missing_from_api_symbols : []);
            var ethSymbols = Object.keys(rb).sort(function(a, b) {
                return (rb[b].usd_value || 0) - (rb[a].usd_value || 0);
            });
            var tokenRows = ethSymbols.map(function(sym) {
                var r = rb[sym] || {};
                var holder = '—';
                if (r.by_holder) {
                    var best = null, bestVal = -1;
                    Object.keys(r.by_holder).forEach(function(h) {
                        var v = r.by_holder[h] || 0;
                        if (v > bestVal) { best = h; bestVal = v; }
                    });
                    if (best) holder = best.replace(/_/g, ' ');
                }
                var missingBadge = missingSet.has(sym) ?
                    ' <span class="ml-1 text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800" title="Absent from Mento /reserve API headline">absent from API</span>' :
                    '';
                return '<div class="flex justify-between text-xs"><dt class="text-slate-500">' + sym + missingBadge + ' <span class="text-[10px] text-slate-400">@ ' + holder + '</span></dt>' +
                    '<dd class="font-mono">' + CommonRenderer.formatCurrencyExact(r.usd_value) + '</dd></div>';
            }).join('');

            ethBody =
                '<div class="border border-slate-200 dark:border-slate-700 rounded-lg p-4">' +
                    '<div class="flex items-center gap-2 mb-3">' +
                        '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-blue-50 text-blue-700">Ethereum</span>' +
                        '<span class="font-semibold">Ethereum (cold + ops)</span>' +
                    '</div>' +
                    '<dl class="text-sm space-y-1 mb-2">' +
                        '<div class="flex justify-between"><dt class="text-slate-500">On-chain reserves</dt><dd class="font-mono">' + CommonRenderer.formatCurrencyExact(eth.reserve_on_chain_usd) + '</dd></div>' +
                        '<div class="flex justify-between"><dt class="text-slate-500">Per Mento API</dt><dd class="font-mono text-slate-400">' + CommonRenderer.formatCurrencyExact(eth.reserve_per_api_usd) + '</dd></div>' +
                        '<div class="flex justify-between border-t border-slate-100 dark:border-slate-700 pt-2 mt-2"><dt class="text-slate-700 dark:text-slate-200 font-semibold">Scope difference</dt>' +
                            '<dd class="font-mono font-bold text-amber-600">' +
                                (ethDeltaUsdM ? '$' + ethDeltaUsdM + 'M' : '—') +
                                (ethDeltaPct ? ' <span class="text-xs font-normal text-slate-500">(' + ethDeltaPct + '%)</span>' : '') +
                            '</dd>' +
                        '</div>' +
                    '</dl>' +
                    '<div class="text-xs text-slate-500 uppercase font-medium mt-3 mb-1">Per-token (largest first)</div>' +
                    '<dl class="space-y-0.5">' + tokenRows + '</dl>' +
                    '<div class="text-xs text-slate-400 mt-2">Reserve wallets swept directly on-chain (V2 Liquidity Reserve, Reserve Safe Cold, Ops Safe, Rebalancer Bot). Tokens marked <em>absent from API</em> drive the corrected Collateral Ratio above.</div>' +
                '</div>';
        }

        // Grid expands to 3 columns when Ethereum data is available.
        var gridCls = hasEth ? 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4' : 'grid grid-cols-1 md:grid-cols-2 gap-4';

        return '<div class="panel">' +
            '<div class="panel-title">Chain Breakdown</div>' +
            '<div class="' + gridCls + '">' +

                // Celo card
                '<div class="border border-slate-200 dark:border-slate-700 rounded-lg p-4">' +
                    '<div class="flex items-center gap-2 mb-3">' + USDmRenderer._chainBadge('celo') + '<span class="font-semibold">Celo (home)</span></div>' +
                    '<dl class="text-sm space-y-1">' +
                        '<div class="flex justify-between"><dt class="text-slate-500">USDm Supply</dt><dd class="font-mono">' + USDmRenderer._formatToken(celo.usdm_supply) + '</dd></div>' +
                        '<div class="flex justify-between"><dt class="text-slate-500">Reserve Debt</dt><dd class="font-mono">' + CommonRenderer.formatCurrencyExact(celo.reserve_debt) + '</dd></div>' +
                        '<div class="flex justify-between"><dt class="text-slate-500">Reserve Held</dt><dd class="font-mono">' + CommonRenderer.formatCurrencyExact(celo.reserve_held) + '</dd></div>' +
                        '<div class="flex justify-between"><dt class="text-slate-500" title="Mento publishes a &quot;lost&quot; field — historic burns / inaccessible reserves.">Lost</dt><dd>' + lostCell + '</dd></div>' +
                    '</dl>' +
                '</div>' +

                // Monad card
                '<div class="border border-slate-200 dark:border-slate-700 rounded-lg p-4">' +
                    '<div class="flex items-center gap-2 mb-3">' + USDmRenderer._chainBadge('monad') + '<span class="font-semibold">Monad (spoke)</span></div>' +
                    '<dl class="text-sm space-y-1">' +
                        '<div class="flex justify-between"><dt class="text-slate-500">USDm Supply</dt><dd class="font-mono">' + USDmRenderer._formatToken(monad.usdm_supply_total) + '</dd></div>' +
                        '<div class="flex justify-between"><dt class="text-slate-500">ReserveV2 (on-chain)</dt><dd class="font-mono">' + CommonRenderer.formatCurrencyExact(monad.reserve_v2_usd_value) + '</dd></div>' +
                        '<div class="grid grid-cols-2 gap-3 border-t border-slate-100 dark:border-slate-700 pt-2 mt-2">' +
                            '<div title="' + coverageTooltip + '">' +
                                '<dt class="text-xs text-slate-500 font-semibold">Coverage (gross)</dt>' +
                                '<dd class="text-xl font-bold font-mono text-slate-600 dark:text-slate-300">' + grossCovPct + '</dd>' +
                            '</div>' +
                            '<div class="text-right" title="' + coverageTooltip + '">' +
                                '<dt class="text-xs text-slate-700 dark:text-slate-200 font-semibold">ReserveV2 ÷ Retail Float (ex-POL)</dt>' +
                                '<dd class="text-xl font-bold font-mono ' + exPolCls + '">' + exPolPct + '</dd>' +
                            '</div>' +
                        '</div>' +
                    '</dl>' +
                    '<div class="text-xs text-slate-400 mt-2">The full-supply denominator includes USDm held in Mento-seeded RLS + OLS pools. Ex-POL is a narrower denominator, not a recovery or retail-priority guarantee. Pool-held USDm remains a claim; ReserveV2 excludes LP collateral.</div>' +
                '</div>' +

                // Ethereum card (rendered only when analyzer publishes ethereum_state)
                ethBody +

            '</div>' +
        '</div>';
    },

    // ============================================================
    // §6 Governance
    // ============================================================
    _renderGovernance: function(gov) {
        var delaySec = gov.celo_timelock_min_delay_seconds;
        var celoOk = (delaySec === 172800);
        var celoState = celoOk ? 'ok' : (delaySec != null ? 'critical' : 'unknown');
        var celoLabel = celoOk ? 'getMinDelay() = 2 days' : (delaySec != null ? 'getMinDelay() = ' + delaySec + 's (changed)' : 'unavailable');

        var monadHasTimelock = gov.monad_admin_timelock != null && gov.monad_admin_timelock > 0;
        var monadState = monadHasTimelock ? 'ok' : 'warn';
        var monadLabel = monadHasTimelock ? 'Timelocked' : 'No timelock';

        return '<div class="panel">' +
            '<div class="panel-title">Governance</div>' +
            '<dl class="text-sm space-y-3">' +
                '<div class="flex flex-wrap items-center gap-3 justify-between">' +
                    '<dt class="text-slate-700 dark:text-slate-200"><span class="font-semibold">Celo Timelock</span> <span class="text-xs text-slate-500">— Mento V3 governance upgrade path</span></dt>' +
                    '<dd>' + USDmRenderer._statusPill(celoLabel, celoState) + '</dd>' +
                '</div>' +
                '<div class="flex flex-wrap items-center gap-3 justify-between">' +
                    '<dt class="text-slate-700 dark:text-slate-200">' +
                        '<div><span class="font-semibold">Monad Admin</span> <span class="text-xs text-slate-500">— ' + (gov.monad_admin_type || '—') + '</span></div>' +
                        '<div class="text-xs text-slate-500 mt-0.5">' + USDmRenderer._addrCell(gov.monad_admin_address, 'monad') + '</div>' +
                    '</dt>' +
                    '<dd>' + USDmRenderer._statusPill(monadLabel, monadState) + '</dd>' +
                '</div>' +
            '</dl>' +
            (monadHasTimelock ? '' :
                '<div class="risk-flag risk-warning mt-3 text-xs">' +
                    '<strong>Structural concern:</strong> Monad admin is a multisig with no timelock. ' +
                    'Reserve composition and pool parameters can be changed without a public delay window.' +
                '</div>'
            ) +
        '</div>';
    },

    // ============================================================
    // §7 Data Integrity
    // ============================================================
    _renderDataIntegrity: function(specific) {
        var ds = specific.data_sources || {};
        var classification = (specific.aggregate || {}).debt_classification || {};
        var esc = CommonRenderer._escapeAttr;
        var monad = specific.monad_state || {};

        var driftPct = (monad.api_vs_rpc_drift_pct != null) ? monad.api_vs_rpc_drift_pct * 100 : null;
        var comparison = monad.api_rpc_comparison || {};
        var driftState = driftPct == null ? 'unknown' : (comparison.status === 'scope_difference_unreconciled' ? 'warn' : USDmRenderer._driftState(driftPct));

        function srcPill(label, ok, note) {
            var state = ok === true ? 'ok' : (ok === false ? 'critical' : 'unknown');
            var stateLabel = ok === true ? 'live' : (ok === false ? 'down' : 'unknown');
            return USDmRenderer._statusPill(label + ': ' + stateLabel, state, note || '');
        }

        return '<div class="panel">' +
            '<div class="panel-title">Data Integrity</div>' +
            '<div class="text-sm mb-3">Debt classification: ' + esc(classification.status || 'unavailable') + '. ' + esc(classification.documented_model || '') + ' ' + esc(classification.measurement_basis || 'Current deployment/API classification has not been published.') + '</div>' +
            '<div class="flex flex-wrap gap-2 text-xs">' +
                srcPill('Mento API', ds.mento_api_ok) +
                srcPill('Monad RPC', ds.monad_rpc_ok) +
                srcPill('Celo RPC',  ds.celo_rpc_ok) +
                (ds.ethereum_rpc_ok !== undefined ? srcPill('Ethereum RPC', ds.ethereum_rpc_ok) : '') +
                USDmRenderer._statusPill('API / wallet scope gap', driftState, (driftPct != null ? driftPct.toFixed(2) + '%' : '—')) +
            '</div>' +
            '<div class="text-xs text-slate-500 mt-3">' +
                'Monad RPC is non-blocking — if down, the on-chain ReserveV2 cross-check is skipped and only the API value is shown above. ' +
                esc(comparison.basis || 'Scope reconciliation basis unavailable.') + ' Unexplained residual: ' + (comparison.unexplained_residual_usd == null ? 'unmeasured' : CommonRenderer.formatCurrency(comparison.unexplained_residual_usd)) +
            '</div>' +
        '</div>';
    }
};
