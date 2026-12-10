/**
 * Ethena renderer — USDe (synthetic dollar) + sUSDe (staking vault).
 *
 * Single renderer registered for both slugs. USDe and sUSDe are backed by
 * the SAME reserve pool (sUSDe is staked USDe), so the custody / DeFi /
 * CEX-hedge / attestation panels are identical on both pages and are
 * sourced from the shared family JSON. Asset-specific divergence lives in:
 *   - asset_specific.type ('usde' | 'susde')
 *   - _renderHeadlineCard (coverage frame vs vault/NAV frame)
 *   - _renderSusdeVaultPanel + NAV trajectory (sUSDe only)
 *
 * Data sources:
 *   - data/usde_backing.json   + data/usde_backing_history.json
 *   - data/susde_backing.json  + data/susde_backing_history.json
 *   - data/ethena_family.json  (async — custody breakdown, DeFi drill-down,
 *                               Coinbase wallets, CEX hedge, attestation,
 *                               risk flags; shared by both pages)
 *   - asset_specific.measurements (hourly on-chain + daily analytical blocks)
 *
 * Modeled on js/renderers/apyx.js — same _suppressCommonPanels approach,
 * same preRender backfill, same async family-panel + anchor-nav patterns.
 *
 * IMPORTANT on data semantics (from ethena_family.json `notes`):
 *   - custody_breakdown sums to LlamaRisk "Unallocated";
 *     custody + cex_hedge ≈ total_backing.
 *   - defi_protocol_breakdown is a DRILL-DOWN of the Coinbase Onchain
 *     Wallets custody slice, NOT additive to total backing. The DeFi panel
 *     must frame it that way so viewers don't double-count.
 *
 * Constants are ETHENA_-prefixed per the renderer global-scope convention
 * (bare names like EDITORIAL_LIQUIDITY collide at load across renderers).
 */

// Custody-venue palette (handoff §2). Keyed by the exact `venue` strings the
// analyzer emits; unknown venues fall back to slate.
var ETHENA_CUSTODY_COLORS = {
    'Coinbase Onchain Wallets':  '#3b82f6',
    'Copper':                    '#f59e0b',
    'Anchorage Digital Bank':    '#10b981',
    'Ceffu':                     '#eab308',
    'Kraken Custody':            '#a855f7',
    'Unattributed':             '#94a3b8',
    'MintRedeem Contract':       '#64748b',
    'Reserve Fund (on-chain)':   '#475569'
};

var ETHENA_PROTOCOL_COLORS = {
    'Aave V3':   '#9333ea',
    'Morpho':    '#06b6d4',
    'Pendle':    '#f59e0b',
    'Sky':       '#22c55e',
    'Spark':     '#3b82f6',
    'Compound':  '#10b981',
    'LIDO':      '#64748b',
    'Merkl':     '#ec4899',
    'MantleETH': '#14b8a6'
};

var ETHENA_CEX_COLORS = {
    'Binance':  '#f59e0b',
    'Bybit':    '#3b82f6',
    'INTX':     '#06b6d4',
    'OKX':      '#22c55e',
    'Deribit':  '#a855f7'
};

// Indexed palette for the per-wallet trend lines (wallets have no stable
// semantic color the way venues/protocols do — assign by sorted position).
var ETHENA_WALLET_COLORS = ['#3b82f6', '#f59e0b', '#22c55e', '#a855f7', '#ec4899', '#06b6d4', '#64748b'];

var ETHENA_THRESHOLDS = {
    cex_concentration_warn:      70.0,   // % of hedge in one venue
    cex_concentration_critical:  90.0,
    defi_aave_concentration_warn: 65.0,  // % of wallet DeFi in one protocol
    attestation_stale_days:      45,
    coverage_floor:              100.0   // % — par
};

var ETHENA_OFFICIAL_DASHBOARD = 'https://app.ethena.fi/dashboards/transparency';

var EthenaRenderer = {

    // ============================================================
    // helpers
    // ============================================================
    _isEthena: function(t) { return t === 'usde' || t === 'susde'; },

    // Compact USD with a B tier — common.formatCurrency caps at M, which
    // reads as "$4451.9M" for a $4.5B asset. Headline numbers want B.
    _money: function(num) {
        if (num === null || num === undefined) return '-';
        var a = Math.abs(num);
        if (a >= 1e9) return '$' + (num / 1e9).toFixed(2) + 'B';
        if (a >= 1e6) return '$' + (num / 1e6).toFixed(1) + 'M';
        if (a >= 1e3) return '$' + (num / 1e3).toFixed(1) + 'K';
        return '$' + num.toFixed(0);
    },

    _truncAddr: function(addr) {
        if (!addr) return '-';
        return addr.slice(0, 6) + '…' + addr.slice(-4);
    },

    // Solana base58 addresses don't carry the 0x prefix; Etherscan/DeBank
    // can't resolve them, so route them to Solscan + Jupiter Portfolio.
    _isSolanaAddr: function(addr) {
        return !!addr && addr.indexOf('0x') !== 0;
    },

    _explorerLink: function(addr) {
        if (!addr) return '';
        var sol = EthenaRenderer._isSolanaAddr(addr);
        var href = sol ? 'https://solscan.io/account/' + addr
                       : 'https://etherscan.io/address/' + addr;
        return '<a href="' + href + '" target="_blank" rel="noopener noreferrer" ' +
            'class="text-blue-500 hover:underline text-xs" title="' + addr + '">↗</a>';
    },

    _debankLink: function(addr) {
        if (!addr) return '';
        if (EthenaRenderer._isSolanaAddr(addr)) {
            return '<a href="https://portfolio.jup.ag/portfolio/' + addr + '" target="_blank" rel="noopener noreferrer" ' +
                'class="text-blue-500 hover:underline text-xs">Jupiter ↗</a>';
        }
        return '<a href="https://debank.com/profile/' + addr + '" target="_blank" rel="noopener noreferrer" ' +
            'class="text-blue-500 hover:underline text-xs">DeBank ↗</a>';
    },

    _addrCell: function(addr) {
        if (!addr) return '<span class="text-slate-400">-</span>';
        return '<span class="font-mono text-xs" title="' + addr + '">' +
            EthenaRenderer._truncAddr(addr) + '</span> ' + EthenaRenderer._explorerLink(addr);
    },

    _statusDot: function(state) {
        var color;
        if (state === 'ok') color = '#22c55e';
        else if (state === 'warn') color = '#f59e0b';
        else if (state === 'critical') color = '#ef4444';
        else color = '#94a3b8';
        return '<span class="inline-block w-2 h-2 rounded-full align-middle" style="background:' + color + '"></span>';
    },

    _statusPill: function(label, state, extra) {
        var bg, fg;
        if (state === 'ok') { bg = 'bg-green-100'; fg = 'text-green-800'; }
        else if (state === 'warn') { bg = 'bg-amber-100'; fg = 'text-amber-800'; }
        else if (state === 'critical') { bg = 'bg-red-100'; fg = 'text-red-800'; }
        else { bg = 'bg-slate-100'; fg = 'text-slate-700'; }
        return '<span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium ' + bg + ' ' + fg + '">' +
            EthenaRenderer._statusDot(state) +
            '<span>' + label + (extra ? ' <span class="font-mono">' + extra + '</span>' : '') + '</span>' +
        '</span>';
    },

    // Inject an id into a panel's outer div so the anchor nav can jump to it.
    // ⚠️ THE CLASS IS NOT ALWAYS EXACTLY "panel". This matched `<div class="panel"`
    // with the closing quote, so the authority walk — which opens
    // `<div class="panel topology-walk">` — rendered correctly and silently got
    // NO id: the panel was on the page and its anchor-nav link pointed at
    // nothing. Found by looking for #panel-contract and finding the content but
    // not the node.
    _anchor: function(id, html) {
        if (!html || typeof html !== 'string') return html;
        return html.replace(/^<div class="panel/, '<div id="' + id + '" class="panel');
    },

    // Map a custody-slice `source` string to a scannable freshness badge.
    // `asOf` is the attestation snapshot date label (e.g. "Apr 25").
    _custodySourceBadge: function(source, asOf) {
        if (!source) return EthenaRenderer._statusPill('—', 'neutral');
        if (source.indexOf('live') === 0) {
            var via = source.indexOf('debank') >= 0 ? 'DeBank' : 'on-chain';
            return EthenaRenderer._statusPill('Live · ' + via, 'ok');
        }
        if (source.indexOf('attestation') === 0) {
            return EthenaRenderer._statusPill('Attestation · ' + (asOf || 'monthly'), 'warn');
        }
        if (source.indexOf('residual') === 0) {
            return EthenaRenderer._statusPill('Derived (residual)', 'neutral');
        }
        return EthenaRenderer._statusPill(source, 'neutral');
    },

    _pegState: function(pct) { return CommonRenderer.pegStatusClass(pct); },

    // Downsample a long history array to ~maxPts evenly-spaced points so
    // charts stay responsive as the hourly feed accumulates.
    _downsample: function(arr, maxPts) {
        if (!arr || arr.length <= maxPts) return arr || [];
        var step = Math.ceil(arr.length / maxPts);
        var out = [];
        for (var i = 0; i < arr.length; i += step) out.push(arr[i]);
        if (out[out.length - 1] !== arr[arr.length - 1]) out.push(arr[arr.length - 1]);
        return out;
    },

    // ============================================================
    // pre-render — runs before common.js paints summary cards / chart.
    // ============================================================
    // The Ethena JSONs don't carry the common schema (collateral_ratio_alt,
    // backing_breakdown, surplus_deficit). Synthesize the minimum so
    // common.js doesn't NPE; we suppress those common panels in render().
    // For USDe we ALSO remap the history series so the common CR chart
    // becomes a Coverage Ratio (incl. Reserve Fund) chart — free, fully
    // featured time-series. For sUSDe the common chart is hidden (NAV isn't
    // a %; we draw a dedicated NAV trajectory in the vault panel).
    preRender: function(data, history) {
        var specific = data.asset_specific || {};
        if (!EthenaRenderer._isEthena(specific.type)) return;
        var s = data.summary;
        if (!s) return;
        if(data.issuer && Array.isArray(data.issuer.facts))data.issuer.facts=data.issuer.facts.map(function(fact){
            return typeof fact==='string' && /^The live Reserve Fund was /.test(fact) ? 'Reserve Fund figures must retain their source and observation date. The separately labelled issuer-reported snapshot is not independently verified live reserve coverage.' : fact;
        });
        ((data.dependencies || {}).upstream || []).forEach(function(edge){
            if(/Basis trade/.test(edge.name || ''))edge.note='September 30, 2026 Risk Committee snapshot: 17% hedged BTC/ETH positions, alongside 74% liquid cash and 6% JAAA/STAC RWAs. These dated allocations are not current positions, posted hedge collateral or derivatives notional. Current borrower-level and asset-level look-through remains incomplete.';
        });

        // One declaration drives both charts. app.js passes this same value to
        // the common coverage chart, while the bespoke peg chart below reads it
        // directly. Keep the two views on the identical trailing cutoff.
        data.peg = data.peg || {};
        data.peg.chart_window_days = 7;
        data.peg.chart_min_points = 2;
        if (history && history.asset_slug === specific.type &&
            history.source === 'peg_tracker_history.json' && Array.isArray(history.entries)) {
            data.peg.history_ref = specific.type + '_peg_history.json';
            data.peg.history_field = 'peg_premium_discount_pct';
            // History may be an oracle/index reference. Never promote it into a
            // missing independently observed spot market price.
            data.peg.history_price_series = history.price_series || null;
        }


        if (!s.collateral_ratio_alt) {
            s.collateral_ratio_alt = { label: '_ethenaAlt', value: 0, is_currency: false };
        }
        specific.card_overrides = specific.card_overrides || {};
        specific.card_overrides['_ethenaAlt'] = { hidden: true };
        specific.card_overrides['Surplus / Deficit'] = { hidden: true };

        if (!Array.isArray(data.backing_breakdown)) data.backing_breakdown = [];

        if (specific.type === 'usde' && history && Array.isArray(history.entries)) {
            // Remap coverage (ratio) → collateral_ratio (%) so common.js plots it.
            history.entries.forEach(function(e) {
                if (e.coverage_ratio_with_reserve_fund != null) {
                    e.collateral_ratio = e.coverage_ratio_with_reserve_fund * 100;
                } else if (e.coverage_ratio != null) {
                    e.collateral_ratio = e.coverage_ratio * 100;
                }
                // single line — leave collateral_ratio_alt unset so common drops it
            });
            specific.chart_title = 'Coverage Ratio History (incl. Reserve Fund)';
            specific.chart_dataset_label = 'Coverage %';
            specific.chart_y_min = 98;
            specific.chart_y_max = 104;
            specific.chart_bands = {
                // ⚠ display_only: these bands keep the CR chart legible; they are not a
                // rating scale. backingRating honours chart_bands as an override and
                // preRender runs first, so without this flag a drawing decision silently
                // becomes a scoring one — a shading boundary makes a poor rating boundary.
                display_only: true,
                critical: [0, 99.5],
                thin:     [99.5, 100],
                amber:    [100, 100.5],
                healthy:  [100.5, 200],
                min_line: 100,
                max_line: null
            };
        }
    },

    // ============================================================
    // entry point
    // ============================================================
    _reviewSnapshotsHtml: function() {
        return '<div class="panel" id="ethena-review-snapshots"><div class="panel-title">Dated backing snapshots — historical, not live coverage</div>'+
            '<p class="text-sm mb-3">USDe is a managed reserve portfolio with a derivatives overlay. sUSDe inherits its backing risk; vault NAV does not establish underlying dollar coverage.</p>'+
            '<div class="data-table-scroll"><table class="data-table"><thead><tr><th>Source / observation date</th><th>Dated measurements</th></tr></thead><tbody>'+
            '<tr><td>Custodian attestation · September 27, 2026</td><td>$4.953bn backing against $4.949bn supply, plus a $62.095m Reserve Fund. Historical custody snapshot.</td></tr>'+
            '<tr><td>Risk Committee · October 12, 2026</td><td>101.43% coverage including a $62.57m Reserve Fund; recommended fund size $45.7m, approximately 1.4×. Published October 13.</td></tr>'+
            '<tr><td>Ethena issuer-reported snapshot · October 21, 2026, 05:59:44 UTC</td><td>100.0978% coverage before and 101.4290% after the Reserve Fund. Issuer-reported offchain backing, not independently verified live coverage. sUSDe inherits USDe exposure; this is not a separate sUSDe reserve portfolio.</td></tr>'+
            '<tr><td>Risk Committee backing mix · September 30, 2026</td><td>74% liquid cash; 17% hedged BTC/ETH positions; 6% JAAA/STAC RWAs. Published categories total 97%; no allocation is inferred for the remainder.</td></tr>'+
            '</tbody></table></div><p class="text-sm text-slate-500 mt-3">These separately dated snapshots do not replace current source-labelled issuer observations or independently verify current custody. Posted hedge collateral, hedge positions and derivatives notional have different scopes.</p>'+
            '<p class="text-sm mt-2"><a href="https://gov.ethenafoundation.com/t/ethena-s-july-september-2026-governance-update/857" target="_blank" rel="noopener noreferrer">Risk Committee update ↗</a></p></div>';
    },

    _liquiditySelectionHtml: function(data) {
        var l = data.liquidity || {}, d = l.depth || {}, q = d.quote || {}, a = d.anchor || {};
        var primary = d.depth_50bps || d.bracket_50bps, b = primary && primary.bracket;
        if (b && q.token_in && q.token_out) {
            return '<div class="panel text-sm" id="ethena-selected-liquidity-scope"><div class="panel-title">Selected secondary route and unresolved precision</div>' +
                '<p>' + CommonRenderer._escapeAttr(q.token_in.symbol + ' → ' + q.token_out.symbol) + ' · ' + CommonRenderer._escapeAttr(q.venue || 'provider unavailable') +
                ' · ' + CommonRenderer._escapeAttr(q.chain || 'chain unavailable') + ' · quoted ' + CommonRenderer._escapeAttr(q.quoted_as_of || l.as_of || 'time unavailable') + '.</p>' +
                '<p>Primary 50-bps marginal bracket: last clearing ' + CommonRenderer.formatCurrencyExact(b.last_clearing_size_usd) +
                '; first failing ' + CommonRenderer.formatCurrencyExact(b.first_crossing_size_usd) + '; width ' + CommonRenderer.formatCurrencyExact(b.width_usd) +
                '. Precision obligation: ' + (b.meets_precision_obligation === true ? 'met' : 'not met') + '. ' + CommonRenderer._escapeAttr(primary.basis || '') +
                ' This is an unresolved bracket, not an exact crossing or a capacity limit at its lower bound.</p>' +
                '<p>Marginal impact is relative to the first successful ' + CommonRenderer.formatCurrencyExact(q.baseline_size_usd) + ' rung. ' +
                'USD notional anchor: ' + CommonRenderer._escapeAttr(a.fair_value_source || a.fair_value_basis || 'unavailable') + ' at ' + CommonRenderer._escapeAttr(a.fair_value_as_of || 'unavailable') +
                '. The external notional anchor is not the impact reference; baseline spread and all-in cost are separate.</p>' +
                '<p>Legacy ' + Math.abs(d.threshold_bps || 200) + '-bps lower bound: ' + CommonRenderer.formatCurrencyExact(d.depth_usd) +
                '. This USDe-output leg does not establish a USDC exit. Any second leg has a separate observation time; simulation, fills, settlement and primary request-to-fill latency remain unproved.</p></div>';
        }
        if (l.depth_50bps && l.primary_threshold_bps != null) {
            return '<div class="panel text-sm" id="ethena-selected-liquidity-scope"><div class="panel-title">USDe threshold definitions</div>' +
                '<p>Base ladder legacy headline: ' + l.primary_threshold_bps + ' bps. Separately published stable-valued threshold: ' + l.depth_50bps.threshold_bps +
                ' bps; ' + (l.depth_50bps.is_floor ? 'floor ≥' : 'reported depth ') + CommonRenderer.formatCurrencyExact(l.depth_50bps.depth_usd) +
                '. These are separate source fields; the legacy headline has not been relabelled. Source: ' + CommonRenderer._escapeAttr((l.exit_mark || {}).source || 'unavailable') +
                '; observation ' + CommonRenderer._escapeAttr(l.as_of || 'unavailable') + '. Quotes are not fills or settlement.</p></div>';
        }
        return '';
    },

    _historySeriesWithBreaks: function(hist, key) {
        var rows = hist.entries || [], groups = [], current = [], previous = null;
        rows.forEach(function(row) {
            var time = Date.parse(row.timestamp.endsWith('Z') ? row.timestamp : row.timestamp + 'Z');
            var definition = row.definition || 'legacy_llamarisk';
            if (previous && (definition !== previous.definition || time - previous.time > 6 * 3600000)) {
                if (current.length) groups.push(current);
                current = [];
            }
            current.push(row); previous = {time: time, definition: definition};
        });
        if (current.length) groups.push(current);
        var out = [];
        groups.forEach(function(group, i) {
            var sampled = EthenaRenderer._downsample(group, 200);
            if (i && sampled.length) out.push({x: new Date(Date.parse(sampled[0].timestamp.endsWith('Z') ? sampled[0].timestamp : sampled[0].timestamp + 'Z') - 1), y: null});
            sampled.forEach(function(row) { out.push({x: new Date(row.timestamp.endsWith('Z') ? row.timestamp : row.timestamp + 'Z'), y: row[key] == null ? null : row[key]}); });
        });
        return out;
    },

    _tokenAmount: function(value, symbol) {
        return Number.isFinite(value) ? value.toLocaleString('en-US', {maximumFractionDigits: 2}) + ' ' + (symbol || 'USDe') : 'Unavailable';
    },

    _issuerComparisonHtml: function(issuer) {
        var comparison = issuer.cross_view_comparison || {}, views = comparison.views || {};
        var html = '<div class="text-sm text-amber-700 mt-3"><strong>Backing reconciliation: ' +
            CommonRenderer._escapeAttr(comparison.status || 'unavailable') + '</strong>.';
        ['composition', 'positions'].forEach(function(name) {
            var view = views[name] || {};
            html += '<p>' + name + ': ' + (view.status === 'observed' && Number.isFinite(view.total_usd) ? EthenaRenderer._money(view.total_usd) : 'Unavailable') +
                '; status backing minus this view: ' + (Number.isFinite(view.status_backing_minus_view_usd) ? EthenaRenderer._money(view.status_backing_minus_view_usd) : 'Unavailable') +
                '. Source timestamp: ' + CommonRenderer._escapeAttr(typeof view.source_timestamp === 'number' && Number.isFinite(view.source_timestamp) && Number.isFinite(new Date(view.source_timestamp * 1000).getTime()) ? new Date(view.source_timestamp * 1000).toISOString() : (view.source_timestamp || 'not supplied')) +
                '; retrieved: ' + CommonRenderer._escapeAttr(view.retrieved_at || 'unavailable') + '.</p>';
        });
        return html + '<p>Separately clocked issuer views remain unreconciled. A difference does not establish surplus or shortfall; matching amounts would not verify custody. Reported coverage is not independently verified reserve adequacy.</p></div>';
    },

    _governanceUpdatesHtml: function() {
        return '<div class="panel text-sm" id="ethena-governance-updates"><div class="panel-title">Governance and product developments · reviewed October 31, 2026</div>' +
            '<p><a href="https://gov.ethenafoundation.com/t/institutional-lending-framework/869" target="_blank" rel="noopener noreferrer">October 29 lending framework ↗</a>: criteria-based onboarding can proceed without an individual Committee vote, with advance documentation and Committee call-in. Segregated tri-party collateral, daily reporting and escalation on margin/default events are specified. This expands delegated counterparty decisions; the post does not prove any new loan was funded.</p>' +
            '<p class="mt-2"><a href="https://gov.ethenafoundation.com/t/proposal-safo-as-usde-backing-asset/860" target="_blank" rel="noopener noreferrer">October 22 SAFO eligibility proposal ↗</a>: advisory support for up to $500M in 2026 and $1B in 2027, with CDS exit rules. Swap-counterparty risk, redemption gates and swing pricing remain relevant. Proposed capacity is not observed allocation.</p>' +
            '<p class="mt-2"><a href="https://gov.ethenafoundation.com/t/ena-fee-switch-activation/830" target="_blank" rel="noopener noreferrer">Fee-switch governance record ↗</a>: the Foundation confirmed vote passage September 8. Passage does not prove live implementation or activation; the statistical milestone needs a complete current 14-day supply window.</p>' +
            '<p class="mt-2"><a href="https://pay.ethena.fi/blog/earn-launch" target="_blank" rel="noopener noreferrer">October 28 Earn+ launch ↗</a>: an external Upshift/Steakhouse vault targeting approximately 11× leverage. Its advertised return is separate from native sUSDe NAV growth.</p></div>';
    },

    _liveCoverageHtml: function(fam,slug) {
        var meta = fam.source_metadata || {}, issuer = meta.backing || {};
        if (issuer.source_kind === 'issuer_reported') {
            var sum = fam.summary || {}, ok = issuer.fetch_status === 'ok' && (fam.source_status || {}).ethena_issuer === 'ok';
            var canonical = meta.canonical_supply || {};
            function usd(v) { return ok && Number.isFinite(v) ? EthenaRenderer._money(v) : 'Unavailable'; }
            function ratio(v) { return ok && Number.isFinite(v) ? (v * 100).toFixed(4) + '%' : 'Unavailable'; }
            var supply = canonical.status === 'ok' && Number.isFinite(sum.usde_supply_usd)
                ? sum.usde_supply_usd.toLocaleString('en-US', {maximumFractionDigits: 2}) + ' USDe' : 'Unavailable';
            return '<div class="panel" id="ethena-live-coverage"><div class="panel-title">' +
                (slug === 'susde' ? 'Inherited issuer-reported USDe backing' : 'Canonical USDe supply and issuer-reported backing') + '</div>' +
                '<p class="text-sm text-amber-700 mb-3">Issuer source: ' + CommonRenderer._escapeAttr(issuer.fetch_status || 'unavailable') +
                '. Issuer-reported reserves; independent offchain custody and complete allocation remain unverified.</p>' +
                '<div class="grid grid-cols-2 md:grid-cols-4 gap-3"><div>Canonical supply (tokens)<br><strong>' + supply +
                '</strong></div><div>Issuer backing<br><strong>' + usd(sum.total_backing_usd) +
                '</strong></div><div>Coverage excluding / including fund<br><strong>' + ratio(sum.coverage_ratio) + ' / ' + ratio(sum.coverage_ratio_with_reserve_fund) +
                '</strong></div><div>Issuer Reserve Fund<br><strong>' + usd(sum.reserve_fund_usd) + '</strong></div></div>' +
                '<p class="text-xs text-slate-500 mt-3">Coverage denominator: issuer supply ' + usd(sum.issuer_supply_usd) +
                ' at ' + CommonRenderer._escapeAttr(issuer.source_timestamp || 'unavailable') +
                '. Canonical supply observation: ' + CommonRenderer._escapeAttr(canonical.block_time || canonical.as_of || 'unavailable') +
                '; includes adapter-locked tokens, remote supplies are not additive. Source retrieved: ' + CommonRenderer._escapeAttr(issuer.retrieved_at || 'unavailable') +
                '. File generated: ' + CommonRenderer._escapeAttr(fam.timestamp || 'unavailable') +
                '. Composition and positions retain separate clocks; no same-snapshot allocation is inferred.' +
                (slug === 'susde' ? ' sUSDe vault accounting is not a second reserve fund or proof of dollar backing.' : '') + '</p>' + EthenaRenderer._issuerComparisonHtml(issuer) + '</div>';
        }

        var s=fam.summary || {}, status=(fam.source_status || {}).llamarisk || 'unavailable';
        var failed=status!=='ok';
        function amount(v){return !failed && Number.isFinite(v) ? EthenaRenderer._money(v) : 'Unavailable';}
        var coverage=!failed && Number.isFinite(s.coverage_ratio_with_reserve_fund) ? (s.coverage_ratio_with_reserve_fund*100).toFixed(2)+'%' : 'Unavailable';
        return '<div class="panel" id="ethena-live-coverage"><div class="panel-title">'+(slug==='susde' ? 'Inherited USDe live coverage' : 'Live USDe supply and backing')+'</div>'+
            '<p class="text-sm text-amber-700 mb-3">LlamaRisk overview source: '+CommonRenderer._escapeAttr(status)+'. '+(failed ? 'Live supply, backing coverage and Reserve Fund values are unavailable. Historical snapshots below are not substituted.' : 'Live values retain the producer observation clock.')+'</p>'+
            '<div class="grid grid-cols-2 md:grid-cols-4 gap-3"><div>USDe supply<br><strong>'+amount(s.usde_supply_usd)+'</strong></div><div>Backing<br><strong>'+amount(s.total_backing_usd)+'</strong></div><div>Coverage including fund<br><strong>'+coverage+'</strong></div><div>Reserve Fund<br><strong>'+amount(s.reserve_fund_usd)+'</strong></div></div>'+
            '<p class="text-xs text-slate-500 mt-3">Feed run: '+CommonRenderer._escapeAttr(fam.timestamp || 'time unavailable')+'. '+(slug==='susde' ? 'Hourly sUSDe vault NAV and cooldown measurements are separate from these unavailable upstream reserve values.' : '')+'</p></div>';
    },

    render: function(data) {
        var container = document.getElementById('asset-specific-panels');
        if (!container) return;
        var specific = data.asset_specific || {};
        if (!EthenaRenderer._isEthena(specific.type)) return;

        var slug = data.asset_slug;
        var s = data.summary;

        EthenaRenderer._suppressCommonPanels(data, slug);

        var anc = EthenaRenderer._anchor;
        var html = '';
        html += anc('panel-headline', EthenaRenderer._renderHeadlineCard(data, slug));
        html += '<div id="ethena-live-coverage-slot"></div>';
        html += '<div class="panel" id="ethena-dated-review"><div class="panel-title">Targeted review loading</div><p>Source dates remain independent; accounting freshness does not renew custody or cash assurance.</p></div>';
        html += EthenaRenderer._reviewSnapshotsHtml();
        html += EthenaRenderer._governanceUpdatesHtml();
        // ⚠️ ethena clears axis-backing-head, so neither generic basis line can
        // reach usde/susde. sUSDe's basis — "sUSDe is a wrapper over USDe, so its
        // backing ratio is USDe's coverage including the reserve fund" — was
        // hover-only beside a 102.64% Healthy 5/5 tile, which is exactly the
        // wrapper-shows-its-underlying's-number case.
        html += anc('panel-peg', EthenaRenderer._renderPegPanel(data, slug) + EthenaRenderer._weeklyMarketContextHtml(data, slug));
        // ⚠️ AXIS 3, THE THIRD ONE THIS RENDERER HID WITHOUT REPLACING. The band
        // card said "≥$2.0M · vol n/a · exit leg undeclared" and the panel behind
        // it — floor semantics, the kyberswap ladder, the one-chain scope, and the
        // producer's "primary exit: 7-day cooldown to USDe at NAV" — rendered into
        // a display:none node.
        var liquidity = CommonRenderer.liquidityPanelHtml(data, { withHeadContext: true, withScoreChip: true }) +
            EthenaRenderer._liquiditySelectionHtml(data);
        if (slug === 'susde') {
            liquidity = '<div class="panel"><div class="panel-title">Liquidity &amp; Exit</div>' +
                '<p class="text-sm">Current cash depth is unavailable. The earlier sUSDe → USDe quote bracket remains historical and unverified for current cash capacity.</p>' +
                '<details class="panel"><summary>Historical quote ladder and authored liquidity basis</summary>' + liquidity + '</details></div>';
        }
        html += anc('panel-liquidity', liquidity);
        html += CommonRenderer.backingBasisPanelHtml(data);
        // Async-filled placeholders (all from ethena_family.json):
        html += '<div id="ethena-custody-panel"></div>';
        html += '<div id="ethena-defi-panel"></div>';
        html += '<div id="ethena-wallets-panel"></div>';
        html += '<div id="ethena-cex-panel"></div>';
        if (slug === 'susde') {
            html += anc('panel-vault', EthenaRenderer._renderSusdeVaultPanel(specific, s, data));
        }
        html += anc('panel-measurements', EthenaRenderer._renderMeasurementsPanel(specific, slug));
        html += '<div id="ethena-attestation-panel"></div>';
        // ⚠️ AXIS 4 WAS ENTIRELY ABSENT FROM THESE TWO PAGES. This renderer hides
        // every numbered section — correctly, since a lone "5 Contract & Admin"
        // on a page with no 1/2/3/4/6 reads as a rendering failure — but it then
        // rendered no dependency information at all. usde lost three upstream
        // rows naming its custodians (Anchorage Digital Bank · Copper · Ceffu),
        // its CEX delta-hedge collateral and its liquid slice; susde lost the row
        // saying USDe is 100% of its backing. The authored 6.0 and its written
        // basis went with them, into a node with display:none.
        //
        // Same shape as backingBasisPanelHtml above: the shared panel already
        // matches this stream's idiom, so it drops in rather than being rebuilt.
        // withScoreChip because there is no axis head here to carry the score.
        html += '<div id="ethena-dependency-clock-note"></div>';
        html += CommonRenderer.dependenciesPanelHtml(data, { withScoreChip: true });
        // ⚠️ AXIS 6 WENT THE SAME WAY AS AXES 1 AND 4 — hidden with nothing put
        // back. The summary band carried "Issuer 7.0/10" and the facts behind it
        // (entity, regulator, the written assessment) rendered into a display:none
        // node. Same shared panel, same one-line drop-in as dependencies above.
        // ⚠️ AXIS 5, THE LAST ONE THIS RENDERER HID WITHOUT REPLACING. A
        // security_analyst hand-walk has existed for both slugs since 2026-09-09
        // — usde 1 layer / 8 unresolved, susde 3 layers / 9 — with riskAnalyst's
        // structural 5.5 and a ~1,750-character basis beside it, all painting
        // into a display:none node for seventeen days. The band card said "0h
        // warning" and that was the whole of axis 5 on these pages.
        //
        // ⚠️ THE "NOT ASSESSED" FALLBACK IS CARRIED ACROSS DELIBERATELY.
        // `_renderContractSection` substitutes it when the builder returns empty,
        // and dropping the builder in bare would render NOTHING for an asset with
        // no walk — an absence of data reading as an absence of risk, which is
        // the sentence that fallback exists to prevent.
        // ⚠️ WRAPPED, NOT anc()'d. `anc` rewrites the FIRST `<div class="panel`,
        // and with head context the block now opens with a <details> — so the id
        // would land on the wrong node or nowhere. An explicit wrapper cannot
        // drift with the content's shape.
        var contract = data.contract || {};
        var assurance = CommonRenderer._contractAssuranceChecksHtml(contract.assurance_checks);
        var handledFields = [];
        if (slug === 'usde' && contract.headline && contract.scoped_assurance) {
            handledFields.push('headline');
            if (CommonRenderer._sharedAuthorityHtml(contract)) handledFields.push('authority_shared_with');
        }
        if (slug === 'susde' && assurance && contract.assurance_checks.scope === 'Ethereum susde') {
            handledFields.push('assurance');
        }
        html += '<div id="panel-contract">'  +
            CommonRenderer._scopedAuthorityHtml(contract.scoped_assurance) +
            assurance +
            (CommonRenderer._contractPanelsHtml(data, { withHeadContext: true, handledFields: handledFields }) ||
            '<div class="panel"><div class="panel-title">Smart Contract &amp; Admin — not assessed</div>' +
            '<div class="text-sm text-slate-500" style="line-height:1.5;">' +
            'No admin-control facts are published for this asset. \u26a0\ufe0f Not assessed — this is ' +
            'an absence of data, not a finding that control is unconstrained.</div></div>') +
            '</div>';
        html += anc('panel-issuer', CommonRenderer.issuerPanelHtml(data));
        html += '<div id="ethena-riskflags-panel"></div>';
        html += '<div id="ethena-family-panel"></div>';

        container.innerHTML = html;
        EthenaRenderer._containTables(container);

        EthenaRenderer._setupAnchorNav(slug);
        EthenaRenderer._setupCompanionLink(slug);

        // Post-DOM charts / async fills.
        EthenaRenderer._loadPegHistoryChart(slug);
        if (slug === 'susde') EthenaRenderer._loadSusdeNavChart(slug);
        EthenaRenderer._loadFamily(slug);
        EthenaRenderer._loadDatedReview(slug);
    },

    _loadDatedReview: function(slug) {
        var el=document.getElementById('ethena-dated-review'); if(!el)return;
        fetch('data/ethena_dated_review.json?nocache='+Math.floor(Date.now()/60000))
          .then(function(r){if(!r.ok)throw new Error('unavailable');return r.json();})
          .then(function(d){el.innerHTML=EthenaRenderer._renderDatedReview(d,slug);})
          .catch(function(){el.innerHTML='<div class="panel-title">Targeted review unavailable</div><p>Current financial clocks do not establish custody or complete cash settlement.</p>';});
    },
    _renderDatedReview: function(d,slug) {
        var e=CommonRenderer._escapeAttr;
        if(!d || d.status==='unavailable' || d.schema_version!=='ethena-dated-review/1' || d.chain_id!==1 || !d.tokens || d.tokens.usde!=='0x4c9edd5852cd905f086c759e8383e09bff1e68b3' || d.tokens.susde!=='0x9d39a5de30e57443bff2a8307a4256c8797a3497')
            return '<div class="panel-title">Targeted review unavailable</div><p>Current custody and cash assurance are not implied.</p>';
        var h='<div class="panel-title">'+e(d.title)+'</div><p class="text-sm">Dated issuer cut '+e(d.issuer_observed_at)+': <strong>'+Number(d.coverage_ex_rf_pct).toFixed(4)+'% excluding fund / '+Number(d.coverage_inc_rf_pct).toFixed(4)+'% including fund</strong>. These are assessment observations, not replacement live values.</p><p class="text-sm mt-2">'+e(d.issuer_text)+'</p><p class="text-sm mt-3">'+e(d.attestation_text)+'</p>';
        if(slug==='susde')h+='<p class="text-sm mt-3">'+e(d.native_text)+'</p>';
        h+='<details class="mt-3"><summary class="cursor-pointer text-sm font-semibold">Market prices, cash access and review limits</summary><p class="text-sm mt-2">'+e(d.market_text)+'</p><p class="text-sm mt-2">'+e(d.limits_text)+'</p></details><p class="text-xs mt-3">';
        (d.sources||[]).forEach(function(x){if(/^https:\/\//.test(x.url))h+='<a class="text-blue-600 dark:text-blue-400 underline mr-3" target="_blank" rel="noopener noreferrer" href="'+e(x.url)+'">'+e(x.label)+'</a>';});return h+'</p>';
    },

    _suppressCommonPanels: function(data, slug) {
        var has5axis = (typeof CommonRenderer !== 'undefined') && CommonRenderer.hasAxisBlocks(data);

        // #summary-cards holds the legacy CR cards in legacy mode, but the 5-axis
        // summary BAND in 5-axis mode. Band-only design: KEEP it when 5-axis (show
        // the band), hide it only in legacy mode where the §1 Headline supersedes it.
        var summaryCards = document.getElementById('summary-cards');
        if (summaryCards && !has5axis) summaryCards.style.display = 'none';

        // Band-only: hide the generic per-axis SECTIONS (app.js reveals them in
        // renderAxisSections, which runs before this bespoke renderer) so they don't
        // duplicate Ethena's rich custom panels. NOTE: do NOT hide #section-backing —
        // it contains #chart-panel (the USDe Coverage chart we keep); we only clear
        // its axis head. The backing breakdown/pie/risk-flags inside it are suppressed
        // separately below.
        if (has5axis) {
            // ⚠️ 'section-contract' IS hidden here, and the reasoning went both ways
            // before landing. ethena renders rich panels with NO axis numbers at
            // all — it hides peg/liquidity/dependencies and replaces them
            // unnumbered. Leaving the generic contract section visible put a lone
            // "5 Contract & Admin" on a page with no 1, 2, 3, 4 or 6, which reads
            // as a rendering failure rather than as a measured absence. The
            // summary band still carries a Contract card saying "Not scored yet",
            // so the axis is not silently dropped — it is stated where the rest of
            // this page's axis information lives.
            ['section-peg', 'section-liquidity', 'section-contract', 'section-dependencies', 'section-issuer']
                .forEach(function(id) { var s = document.getElementById(id); if (s) s.style.display = 'none'; });
            var bh = document.getElementById('axis-backing-head'); if (bh) bh.innerHTML = '';
        }

        // Hide the empty common breakdown table + pie (we backfilled [] ).
        var bd = document.getElementById('breakdown-table');
        if (bd) { var p = bd.closest('.panel'); if (p) p.style.display = 'none'; }
        var pie = document.getElementById('pie-chart');
        if (pie) { var p2 = pie.closest('.panel'); if (p2) p2.style.display = 'none'; }

        // Hide the common risk-flags panel — we render the real (family-sourced)
        // flags in §8. The family panel is the authoritative superset: it
        // includes the asset-level flags plus family-only pipeline-health
        // flags, so showing both panels would duplicate warnings.
        var risk = document.getElementById('risk-flags');
        if (risk) { var rp = risk.closest('.panel'); if (rp) rp.style.display = 'none'; }

        // sUSDe: hide the common CR chart (NAV isn't a %; dedicated NAV chart
        // lives in the vault panel). USDe keeps it — repurposed as Coverage.
        if (slug === 'susde') {
            var chartPanel = document.getElementById('chart-panel');
            if (chartPanel) chartPanel.style.display = 'none';
        }
    },

    _setupAnchorNav: function(slug) {
        var navEl = document.getElementById('asset-anchor-nav');
        var inner = document.getElementById('asset-anchor-nav-inner');
        if (!navEl || !inner) return;

        var items = [{ id: 'panel-headline', label: 'Asset' }, { id: 'panel-peg', label: 'Peg' },
                     { id: 'panel-liquidity', label: 'Liquidity' }];
        if (slug === 'usde') items.unshift({ id: 'chart-panel', label: 'Coverage' });
        items.push({ id: 'ethena-custody-panel', label: 'Custody' });
        items.push({ id: 'ethena-defi-panel',    label: 'DeFi' });
        items.push({ id: 'ethena-wallets-panel', label: 'Wallets' });
        items.push({ id: 'ethena-cex-panel',     label: 'CEX hedge' });
        if (slug === 'susde') items.push({ id: 'panel-vault', label: 'Vault' });
        items.push({ id: 'panel-measurements', label: 'Measurements' });
        items.push({ id: 'ethena-attestation-panel', label: 'Attestation' });
        items.push({ id: 'panel-contract',            label: 'Contract' });
        items.push({ id: 'panel-issuer',              label: 'Issuer' });
        items.push({ id: 'ethena-family-panel',       label: 'Family' });

        inner.innerHTML = items.map(function(item) {
            return '<a href="#' + item.id + '" ' +
                'class="text-slate-600 hover:text-blue-600 dark:text-slate-300 dark:hover:text-blue-400 px-2 py-0.5 rounded transition-colors">' +
                item.label + '</a>';
        }).join('');
        inner.style.flexWrap='wrap';inner.style.whiteSpace='normal';
        navEl.style.minWidth='0';navEl.style.maxWidth='100%';
        navEl.classList.remove('hidden');
    },

    _setupCompanionLink: function(slug) {
        var link = document.getElementById('header-companion-link');
        if (!link) return;
        var sibling, label;
        if (slug === 'usde') { sibling = 'susde'; label = 'View sUSDe ↗'; }
        else if (slug === 'susde') { sibling = 'usde'; label = 'View USDe ↗'; }
        else return;
        link.setAttribute('href', '?asset=' + sibling);
        link.textContent = label;
        link.classList.remove('hidden');
    },

    // ============================================================
    // §1 Headline card
    // ============================================================
    _renderHeadlineCard: function(data, slug) {
        var s = data.summary;
        var specific = data.asset_specific || {};
        var pausedState = s.paused === true ? 'critical' : (s.paused === false ? 'ok' : 'unknown');
        var pausedLabel = s.paused === true ? 'PAUSED' : (s.paused === false ? 'Active' : 'Pause status unavailable');

        var titleRow, metricsRow, sub;

        if (slug === 'usde') {
            var backingMeta = (data.source_metadata || {}).backing || {};
            var backingOk = backingMeta.source_kind !== 'issuer_reported' || backingMeta.fetch_status === 'ok';
            var covWithRf = backingOk && Number.isFinite(s.coverage_ratio_with_reserve_fund) ? s.coverage_ratio_with_reserve_fund * 100 : null;
            var covBase = backingOk && Number.isFinite(s.coverage_ratio) ? s.coverage_ratio * 100 : null;
            var covCls = covWithRf==null ? 'text-slate-500' : (covWithRf >= ETHENA_THRESHOLDS.coverage_floor ? 'text-green-600' : 'text-red-600');
            var peg = data.peg || {};
            var pegPct = peg.premium_discount_pct;
            var pegState = EthenaRenderer._pegState(pegPct);

            titleRow = '<div class="text-xl font-bold text-slate-800">USDe</div>' +
                '<div class="text-xs text-slate-500 mt-1">Ethena · Managed reserve portfolio with a derivatives overlay</div>';
            metricsRow =
                '<div class="grid grid-cols-2 md:grid-cols-4 gap-3 mt-4">' +
                    '<div><div class="text-xs text-slate-400 font-medium uppercase">Supply</div>' +
                        '<div class="text-lg font-bold text-slate-800">' + (s.supply_unit === 'USDe tokens' ? EthenaRenderer._tokenAmount(s.total_supply, 'USDe') : (s.total_supply==null ? 'Unavailable' : EthenaRenderer._money(s.total_supply))) + '</div></div>' +
                    '<div><div class="text-xs text-slate-400 font-medium uppercase">Coverage (incl. RF)</div>' +
                        '<div class="text-lg font-bold ' + covCls + '">' + (covWithRf==null ? 'Unavailable' : CommonRenderer.formatPercent(covWithRf, 2)) + '</div>' +
                        '<div class="text-xs text-slate-500 mt-0.5">' + (covBase==null ? 'Unavailable' : CommonRenderer.formatPercent(covBase, 2)) + ' without RF</div></div>' +
                    '<div><div class="text-xs text-slate-400 font-medium uppercase">Peg</div>' +
                        '<div class="text-lg font-bold ' + CommonRenderer.pegPctClass(pegState) + '">$' + (peg.market_price != null ? peg.market_price.toFixed(5) : '—') + '</div>' +
                        '<div class="text-xs ' + CommonRenderer.pegPctClass(pegState) + ' mt-0.5">' + CommonRenderer.pegPctText(pegPct) + ' · ' + CommonRenderer.pegStatusLabel(pegState) + '</div></div>' +
                    '<div><div class="text-xs text-slate-400 font-medium uppercase">Status</div>' +
                        '<div class="text-lg">' + EthenaRenderer._statusPill(pausedLabel, pausedState) + '</div></div>' +
                '</div>';
            sub = 'Total backing ' + (!backingOk || s.total_backing==null ? 'Unavailable' : EthenaRenderer._money(s.total_backing)) +
                ' · Reserve Fund ' + (!backingOk || s.reserve_fund_usd==null ? 'Unavailable' : EthenaRenderer._money(s.reserve_fund_usd));
        } else {
            // sUSDe — vault / NAV frame
            var vs = specific.vault_state || {};
            var nav = (vs.nav_usde_per_share != null) ? vs.nav_usde_per_share : s.nav;
            var assets = (vs.total_assets_usde != null) ? vs.total_assets_usde : s.total_assets_usde;
            var peg = data.peg || {};
            var mkt = peg.market_price;
            var disc = peg.premium_discount_pct;
            var discState = EthenaRenderer._pegState(disc);

            titleRow = '<div class="text-xl font-bold text-slate-800">sUSDe</div>' +
                '<div class="text-xs text-slate-500 mt-1">Ethena · Staked USDe (ERC-4626 yield vault)</div>';
            metricsRow =
                '<div class="grid grid-cols-2 md:grid-cols-4 gap-3 mt-4">' +
                    '<div><div class="text-xs text-slate-400 font-medium uppercase">Vault assets</div>' +
                        '<div class="text-lg font-bold text-slate-800">' + EthenaRenderer._tokenAmount(assets, 'USDe') + '</div>' +
                        '<div class="text-xs text-slate-500 mt-0.5">USDe staked</div></div>' +
                    '<div><div class="text-xs text-slate-400 font-medium uppercase">NAV / share</div>' +
                        '<div class="text-lg font-bold text-slate-800">' + (nav != null ? nav.toFixed(4) : '-') +
                        '<span class="text-xs text-slate-400 font-normal ml-1">USDe</span></div></div>' +
                    '<div><div class="text-xs text-slate-400 font-medium uppercase">Spot market price (USD)</div>' +
                        '<div class="text-lg font-bold ' + CommonRenderer.pegPctClass(discState) + '">$' + (mkt != null ? mkt.toFixed(4) : '-') + '</div>' +
                        '<div class="text-xs ' + CommonRenderer.pegPctClass(discState) + ' mt-0.5">' + CommonRenderer.pegPctText(disc) + ' vs sampled NAV</div></div>' +
                    '<div><div class="text-xs text-slate-400 font-medium uppercase">Status</div>' +
                        '<div class="text-lg">' + EthenaRenderer._statusPill(pausedLabel, pausedState) + '</div></div>' +
                '</div>';
            sub = 'Shares outstanding ' + (s.total_supply != null ? s.total_supply.toLocaleString('en-US', { maximumFractionDigits: 0 }) : '-') +
                ' · backed by the same reserve pool as USDe (see Custody below)';
        }

        return '<div class="panel">' +
            '<div class="flex items-start justify-between gap-4">' +
                '<div>' + titleRow + '</div>' +
                '<div class="text-right text-xs">' +
                    '<a href="' + ETHENA_OFFICIAL_DASHBOARD + '" target="_blank" rel="noopener noreferrer" class="text-blue-500 hover:underline">Ethena transparency dashboard ↗</a>' +
                    '<div class="text-slate-400 mt-1 max-w-[15rem]">This view adds a per-protocol DeFi breakdown, risk-flag aggregation, and historical coverage Ethena\'s does not expose.</div>' +
                '</div>' +
            '</div>' +
            metricsRow +
            '<div class="text-xs text-slate-500 mt-3">' + sub + '</div>' +
        '</div>';
    },

    // ============================================================
    // §6a sUSDe vault panel (sUSDe only)
    // ============================================================
    _renderSusdeVaultPanel: function(specific, s, data) {
        var vs = specific.vault_state || {};
        var nav = (vs.nav_usde_per_share != null) ? vs.nav_usde_per_share : s.nav;
        var assets = (vs.total_assets_usde != null) ? vs.total_assets_usde : s.total_assets_usde;
        var shares = (vs.total_supply_shares != null) ? vs.total_supply_shares : s.total_supply;

        // ⚠️ THE PANEL SAID "COOLDOWN-QUEUE DEPTH IS NOT EXPOSED IN THE CURRENT
        // FEED" AND THAT STOPPED BEING TRUE ON 2026-10-11. PegTracker's hourly
        // vault read publishes the silo balance — the USDe actually sitting in
        // cooldown — along with the live cooldownDuration and the contract's
        // maximum. A stated reason is the least-verified sentence on a page: a
        // wrong number gets re-measured, a wrong explanation closes the question.
        //
        // ⚠️ AND THE OLD NUMBER WAS WRONG BY A FACTOR OF SEVEN. Everything here
        // said "7-day cooldown" from an undated producer string; the contract
        // reads 86,400 s. That is why the duration is rendered WITH its block —
        // cooldownDuration is a settable parameter, not a constant, so a figure
        // without a block is a claim about the past.
        var meas = specific.measurements || {};
        var vault = meas.vault || {};
        var growth = meas.realized_nav_growth || {};
        var liq = (data && data.liquidity) || {};
        var cdSec = vault.cooldown_seconds, maxSec = vault.max_cooldown_seconds;
        function dur(sec) {
            if (sec == null) return null;
            if (sec === 0) return '0 seconds';
            if (sec % 86400 === 0) { var d = sec / 86400; return d + (d === 1 ? ' day' : ' days'); }
            if (sec % 3600 === 0) { var h = sec / 3600; return h + (h === 1 ? ' hour' : ' hours'); }
            return sec + ' s';
        }
        var cdCard = '';
        if (cdSec != null) {
            cdCard =
                '<div class="summary-card"><div class="card-label">Live cooldown</div>' +
                    '<div class="card-value">' + dur(cdSec) + '</div>' +
                    '<div class="text-xs text-slate-400 mt-1">live cooldownDuration' +
                    '' +
                    (vault.block != null ? ' · block ' + vault.block : '') + '</div></div>';
        }
        var siloCard = '';
        if (vault.silo_usde != null) {
            siloCard =
                '<div class="summary-card"><div class="card-label">Cooldown silo balance</div>' +
                    '<div class="card-value">' + EthenaRenderer._tokenAmount(vault.silo_usde, 'USDe') + '</div>' +
                    '<div class="text-xs text-slate-400 mt-1">USDe held in the cooldown silo' +
                    (assets ? ' · ' + (vault.silo_usde / assets * 100).toFixed(2) + '% of vault assets' : '') +
                    '</div></div>';
        }
        // ⚠️ REALIZED, NOT ADVERTISED — the producer's own label, kept verbatim in
        // the sub-line. This is `convertToAssets` measured between two archive
        // blocks; printing it beside an APY figure without that word is how a
        // backward-looking number becomes a forward-looking promise.
        var growthCard = '';
        var g30 = growth['30d'] || {};
        if (g30.annualized_pct != null) {
            growthCard =
                '<div class="summary-card"><div class="card-label">Realized NAV growth</div>' +
                    '<div class="card-value">' + g30.annualized_pct.toFixed(2) + '%</div>' +
                    '<div class="text-xs text-slate-400 mt-1">30d realized, annualized' +
                    (growth['7d'] && growth['7d'].annualized_pct != null
                        ? ' · 7d ' + growth['7d'].annualized_pct.toFixed(2) + '%' : '') +
                    (growth['90d'] && growth['90d'].annualized_pct != null
                        ? ' · 90d ' + growth['90d'].annualized_pct.toFixed(2) + '%' : '') +
                    '</div></div>';
        }
        var maximumCard=maxSec!=null ? '<div class="summary-card"><div class="card-label">Contract maximum cooldown</div><div class="card-value">'+dur(maxSec)+'</div><div class="text-xs text-slate-400 mt-1">Administrative maximum, not the current waiting period</div></div>' : '';
        var extraCards = cdCard + maximumCard + siloCard + growthCard;

        // The exit sentence, in order of what is actually published. The old copy
        // is kept ONLY for the case where the vault block is absent, and even then
        // it no longer asserts what the feed does or does not expose.
        var exitNote;
        if (cdSec === 0) {
            exitNote = 'The Ethereum cooldown was zero at this block. Holder restrictions and existing cooldown claims still apply where relevant. ' +
                'The first leg yields USDe. A subsequent USDe sale or eligible issuer redemption determines final cash; neither leg has a funded settlement check here.';
        } else if (liq.primary_redemption_note) {
            exitNote = CommonRenderer._escapeAttr(liq.primary_redemption_note) +
                ' A subsequent USDe sale or issuer redemption determines final cash.';
        } else if (cdSec != null) {
            exitNote = 'NAV rises as staking yield accrues; sUSDe\u2192USDe unstaking waits ' + dur(cdSec) +
                ' in the silo above.';
        } else {
            exitNote = 'NAV rises as staking yield accrues; sUSDe\u2192USDe unstaking is subject to a cooldown. ' +
                'This snapshot carries no vault measurement, so the current cooldown and silo balance are not stated.';
        }
        exitNote += ' Hourly vault observation: '+CommonRenderer._escapeAttr(vault.as_of || 'time unavailable')+'; NAV '+(vault.nav!=null ? vault.nav.toFixed(9)+' USDe / share' : 'unavailable')+'. This conversion rate is separate from underlying dollar coverage.';
        var navCheck = vault.nav_check || {};
        // ⚠️ The raw diff is ~1e-12 bps; printing it in exponential notation reads
        // as a defect to anyone who does not expect float dust. State the check as
        // a check — it exists to catch a stale share denominator, not to be a
        // measurement in its own right.
        var checkNote = (navCheck.diff_bps != null)
            ? ' NAV cross-check at the same block: convertToAssets agrees with totalAssets/totalSupply to ' +
              (Math.abs(navCheck.diff_bps) < 0.01 ? 'under 0.01 bps'
                                                  : Math.abs(navCheck.diff_bps).toFixed(2) + ' bps') + '.'
            : '';

        return '<div class="panel">' +
            '<div class="panel-title">sUSDe Vault</div>' +
            '<div class="grid grid-cols-2 md:grid-cols-3 gap-3 mb-4">' +
                '<div class="summary-card"><div class="card-label">Total assets</div>' +
                    '<div class="card-value">' + EthenaRenderer._tokenAmount(assets, 'USDe') + '</div>' +
                    '<div class="text-xs text-slate-400 mt-1">USDe held by the vault</div></div>' +
                '<div class="summary-card"><div class="card-label">NAV / share</div>' +
                    '<div class="card-value">' + (nav != null ? nav.toFixed(6) : '-') + '</div>' +
                    '<div class="text-xs text-slate-400 mt-1">USDe per sUSDe (convertToAssets)</div></div>' +
                '<div class="summary-card"><div class="card-label">Shares</div>' +
                    '<div class="card-value">' + (shares != null ? (shares / 1e6).toFixed(1) + 'M' : '-') + '</div>' +
                    '<div class="text-xs text-slate-400 mt-1">sUSDe outstanding</div></div>' +
                extraCards +
            '</div>' +
            '<div class="chart-container" style="height:240px;position:relative;"><canvas id="ethena-susde-nav-chart"></canvas></div>' +
            '<div class="text-xs text-slate-400 mt-2"><span id="ethena-susde-nav-window"></span>' + exitNote + checkNote + '</div>' +
        '</div>';
    },

    // Producer-owned measurement blocks. Keep cadence and scope visible: the
    // hourly payload embeds the latest daily cache, so a fresh file does not
    // imply every measurement was recomputed that hour.
    _renderMeasurementsPanel: function(specific, slug) {
        var m = specific.measurements || {};
        if (!Object.keys(m).length) return '';
        var daily = m.daily_status || 'unavailable';
        var dailyAge = m.daily_age_hours != null ? m.daily_age_hours.toFixed(1) + 'h old' : 'age unavailable';
        var cards = '';
        var details = '';

        if (slug === 'usde') {
            var supply = m.supply_by_chain || {};
            var chains = (supply.chains || []).filter(function(c) { return c.status === 'ok'; })
                .sort(function(a, b) { return (b.supply || 0) - (a.supply || 0); });
            var unattributed = supply.bridged_unattributed;
            cards += EthenaRenderer._measurementCard('Measured chains', chains.length,
                'hourly · unmeasured chains stay explicit');
            cards += EthenaRenderer._measurementCard('Unattributed bridge supply',
                unattributed != null ? EthenaRenderer._tokenAmount(unattributed, 'USDe') : '—',
                supply.bridged_unattributed_pct != null ? supply.bridged_unattributed_pct.toFixed(1) + '% of adapter-locked' : 'not assigned by estimate');
            var mr = m.mint_redeem || {};
            var active = (mr.assets || []).filter(function(a) { return a.supported && a.is_active; });
            cards += EthenaRenderer._measurementCard('Active RFQ collateral', active.length || '—',
                mr.access || 'daily configuration read');
            var fs = m.fee_switch || {};
            cards += EthenaRenderer._measurementCard('Fee-switch milestone',
                fs.status === 'ok' ? (fs.milestone_met ? 'Met' : 'Not met') : 'Unavailable',
                fs.usde_supply_14d_ma_usd != null ? EthenaRenderer._money(fs.usde_supply_14d_ma_usd) + ' 14d mean vs ' + EthenaRenderer._money(fs.threshold_usd) : 'daily');
            details += '<div class="text-xs text-slate-500 mt-3">Fee-switch input status: ' + CommonRenderer._escapeAttr(fs.status || 'unavailable') +
                '. Requested window: ' + CommonRenderer._escapeAttr(fs.window_requested_start || 'unavailable') + ' → ' + CommonRenderer._escapeAttr(fs.window_requested_end || 'unavailable') +
                '. Observed window: ' + CommonRenderer._escapeAttr(fs.window_start || 'unavailable') + ' → ' + CommonRenderer._escapeAttr(fs.window_end || 'unavailable') +
                '; ' + (fs.points != null ? fs.points : 0) + ' samples. ' + CommonRenderer._escapeAttr(fs.reason || '') +
                ' Statistical milestone evidence does not establish governance activation. Threshold source: ' + CommonRenderer._escapeAttr(fs.threshold_source || 'unavailable') + '</div>';
            if (chains.length) {
                details += '<div class="text-xs text-slate-500 mt-3">Largest measured bridged supplies: ' +
                    chains.slice(0, 6).map(function(c) { return c.chain + ' ' + EthenaRenderer._tokenAmount(c.supply, 'USDe'); }).join(' · ') +
                    '. Ethereum total supply includes adapter-locked tokens; chain values are a split, not additive.</div>';
            }
        } else {
            var vault = m.vault || {};
            var growth = m.realized_nav_growth || {};
            var dist = m.price_distribution_vs_nav || {};
            cards += EthenaRenderer._measurementCard('Cooldown',
                vault.cooldown_seconds != null ? (vault.cooldown_seconds / 86400).toFixed(0) + ' day' : '—',
                vault.block != null ? 'on-chain at block ' + vault.block.toLocaleString() : 'hourly');
            cards += EthenaRenderer._measurementCard('Cooldown silo',
                vault.silo_usde != null ? EthenaRenderer._tokenAmount(vault.silo_usde, 'USDe') : '—', 'USDe awaiting withdrawal');
            cards += EthenaRenderer._measurementCard('Realized NAV growth (7d)',
                growth['7d'] && growth['7d'].growth_pct != null ? growth['7d'].growth_pct.toFixed(3) + '%' : '—',
                growth['7d'] && growth['7d'].annualized_pct != null ? growth['7d'].annualized_pct.toFixed(2) + '% annualized; realized, not advertised APY' : 'daily');
            cards += EthenaRenderer._measurementCard('7d market vs NAV',
                dist['7d'] && dist['7d'].mean != null ? dist['7d'].mean.toFixed(2) + ' bps mean' : '—',
                dist['7d'] && dist['7d'].distinct_values != null ? dist['7d'].distinct_values + ' distinct oracle marks' : 'daily oracle/index marks');
        }

        return '<div class="panel"><div class="panel-title">Live Measurements ' +
            '<span class="text-xs font-normal text-slate-400">— hourly state + daily analytics</span></div>' +
            '<div class="flex items-center gap-2 mb-3">' +
                EthenaRenderer._statusPill('Daily cache', daily === 'ok' ? 'ok' : 'warn', dailyAge) +
            '</div><div class="grid grid-cols-2 md:grid-cols-4 gap-3">' + cards + '</div>' + details + '</div>';
    },

    _measurementCard: function(label, value, note) {
        return '<div class="summary-card"><div class="card-label">' + label + '</div>' +
            '<div class="card-value">' + value + '</div>' +
            '<div class="text-xs text-slate-400 mt-1" style="overflow-wrap:anywhere;">' + note + '</div></div>';
    },


    // ============================================================
    // §1b Peg Performance — ⚠️ THE AXIS THIS RENDERER HID AND NEVER REPLACED.
    //
    // `_suppressCommonPanels` hides `section-peg` along with every other numbered
    // section, and the reasoning for that is sound and documented above: a lone
    // numbered axis on a page with no siblings reads as a rendering failure. But
    // hiding is only half a decision — the other half is putting the content back
    // in this stream's idiom, which axis 4 got (`dependenciesPanelHtml`) and axis
    // 1 did not. So both pages carried a peg CARD in the summary band — one
    // instant price — while `#peg-chart` sat painted inside a display:none node
    // and ~350 daily observations reaching back to 2025-03-27 reached no reader.
    //
    // ⚠️ SERIES CHOICE IS DELIBERATE AND STATED ON THE PAGE. The feed declares
    // `history_ref: {slug}_backing_history.json` — 2,175 points but only from
    // 2026-06-27, an hourly slice of the last three months. `{slug}_peg_history.json`
    // is the LONG record: ~350 daily-downsampled points across eighteen months,
    // same two quantities, published by the same producer and synced here. This
    // panel plots the long one BECAUSE a peg chart's job is the record, and names
    // the file, the span, the downsample rule and the fact that the feed's own
    // declaration points elsewhere. A reader can see the choice; nothing is
    // silently substituted.
    _weeklyMarketContextHtml: function(data, slug) {
        var w = (data.asset_specific || {}).accepted_weekly_market_context;
        var esc = CommonRenderer._escapeAttr.bind(CommonRenderer);
        if (!w || w.status !== 'accepted_dated_public_context') return '<div class="panel" id="ethena-weekly-market"><div class="panel-title">USDe market context</div><p>Accepted dated USD market review unavailable. Tracker/oracle history is not substituted for spot prices.</p></div>';
        var c = w.coingecko_usd_samples || {};
        function price(v) { return Number.isFinite(v) ? v.toFixed(8) : 'Unavailable'; }
        var h = '<div class="panel" id="ethena-weekly-market"><div class="panel-title">USDe · dated USD market sample review</div>' +
            '<p class="text-sm mb-3">' + (slug === 'susde' ? 'Underlying USDe market evidence, not an sUSDe share price or share discount. ' : '') +
            'A dated observation window, not a live ticker, continuous tick coverage or executable cash exit.</p>' +
            '<div class="grid grid-cols-2 md:grid-cols-4 gap-3"><div>Latest USD sample<strong class="block">$' + price(c.latest) +
            '</strong></div><div>Lowest USD sample<strong class="block">$' + price(c.low) +
            '</strong></div><div>Highest USD sample<strong class="block">$' + price(c.high) +
            '</strong></div><div>USD observations<strong class="block">' + esc(c.count == null ? 'Unavailable' : c.count) + '</strong></div></div>' +
            '<p class="text-xs text-slate-500 dark:text-slate-300 mt-3">CoinGecko aggregate USD samples · ' + esc(c.first_at || 'Unavailable') + ' → ' + esc(c.last_at || 'Unavailable') +
            ' · low sample ' + esc(c.low_at || 'Unavailable') + ' · review generated ' + esc(w.review_generated_at || 'Unavailable') +
            ' · retrieved ' + esc(w.retrieved_at || 'Unavailable') + '. Hourly sampling can miss brief or venue-specific dislocations.</p>' +
            '<details class="mt-3"><summary>Daily USD sample ranges and separate USDT venue candles</summary><div class="data-table-scroll"><table class="data-table" style="min-width:640px;white-space:nowrap"><thead><tr><th>UTC day</th><th>Lowest USD sample</th><th>Highest USD sample</th><th>Last USD sample</th></tr></thead><tbody>';
        Object.keys(c.daily || {}).sort().forEach(function(day) { var d=c.daily[day]; h+='<tr><td>'+esc(day)+'</td><td>'+price(d.low)+'</td><td>'+price(d.high)+'</td><td>'+price(d.last)+'</td></tr>'; });
        h+='</tbody></table></div><p class="text-sm mt-3">The following venue trades are USDT per USDe, not USD. No USDT/USD conversion or market-wide floor is inferred; the latest candle may be incomplete.</p><div class="data-table-scroll"><table class="data-table" style="min-width:640px;white-space:nowrap"><thead><tr><th>Venue series</th><th>Lowest USDT trade</th><th>UTC hour</th><th>Latest partial close (USDT)</th></tr></thead><tbody>';
        Object.keys(w.venue_usdt_candles || {}).forEach(function(name) { var v=w.venue_usdt_candles[name]; h+='<tr><td>'+esc(name)+'</td><td>'+price(v.low)+'</td><td>'+esc(v.low_hour_at || 'Unavailable')+'</td><td>'+price(v.latest_close)+'</td></tr>'; });
        h+='</tbody></table></div></details><p class="text-xs text-slate-500 dark:text-slate-300 mt-3">';
        (w.source_refs || []).filter(function(u){return typeof u==='string' && /^https:\/\//.test(u);}).forEach(function(u,i){h+='<a class="underline" href="'+esc(u)+'" target="_blank" rel="noopener noreferrer">Source '+(i+1)+'</a> ';});
        return h+'</p></div>';
    },

    _renderPegPanel: function(data, slug) {
        var peg = data.peg || {};
        var fmtP = function(v) { return Number.isFinite(v) ? v.toFixed(4) : 'Unavailable'; };
        var pct = peg.premium_discount_pct;
        var pctCls = (pct == null) ? '' :
            Math.abs(pct) >= 0.5 ? 'text-red-600' : Math.abs(pct) >= 0.1 ? 'text-amber-600' : 'text-green-600';
        var navLabel = (slug === 'susde') ? 'NAV (USDe/share; separate unit)' : 'Par / theoretical';

        return '<div class="panel">' +
            '<div class="panel-title">7d Reference History ' +
                '<span class="text-xs font-normal text-slate-500">(tracker reference vs ' +
                (slug === 'susde' ? 'vault NAV' : 'par') + ')</span></div>' +
            '<div class="grid grid-cols-2 md:grid-cols-4 gap-4 mb-3">' +
                '<div><div class="text-xs text-slate-400 font-medium uppercase">Spot market price (USD)</div>' +
                    '<div class="text-lg font-bold font-mono">' + fmtP(peg.market_price) + '</div>' +
                    (peg.source ? '<div class="text-[11px] text-slate-400 mt-0.5">' +
                        CommonRenderer._escapeAttr(peg.source) + '</div>' : '') + '</div>' +
                '<div><div class="text-xs text-slate-400 font-medium uppercase">' + navLabel + '</div>' +
                    '<div class="text-lg font-bold font-mono">' + fmtP(peg.sample_nav ?? peg.nav) + '</div></div>' +
                '<div><div class="text-xs text-slate-400 font-medium uppercase">Premium / discount</div>' +
                    '<div class="text-lg font-bold font-mono ' + pctCls + '">' +
                        CommonRenderer.pegPctText(pct, 3) + '</div></div>' +
                '<div><div class="text-xs text-slate-400 font-medium uppercase">Observations</div>' +
                    '<div class="text-lg font-bold font-mono" id="ethena-peg-points">—</div>' +
                    '<div class="text-[11px] text-slate-400 mt-0.5" id="ethena-peg-span"></div></div>' +
            '</div>' +
            (slug === 'susde' ? '<p class="text-xs text-slate-500 dark:text-slate-300 mb-3">USD-per-share tracker references and USDe-per-share vault NAV have different units. A share discount requires a separately clocked USDe/USD basis; the chart alone does not establish it.</p>' : '') +
            '<div class="chart-container"><canvas id="ethena-peg-chart"></canvas></div>' +
            '<div class="text-[11px] text-slate-400 mt-2" id="ethena-peg-source" style="line-height:1.5;"></div>' +
        '</div>';
    },

    // Seven-day view over the retained long record. ⚠️ Missing theoretical points are plotted as GAPS,
    // not interpolated: the envelope publishes `points_missing_theoretical` and a
    // line drawn through them would invent a NAV the producer does not have.
    _loadPegHistoryChart: function(slug) {
        var nocache = Math.floor(Date.now() / 60000);
        var ref = slug + '_peg_history.json';
        fetch('data/' + ref + '?nocache=' + nocache)
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(h) {
                var ctx = document.getElementById('ethena-peg-chart');
                var allEntries = (h && Array.isArray(h.entries)) ? h.entries.filter(function(e) {
                    return e && e.timestamp && e.peg_market_price != null;
                }) : [];
                var cutoff = Date.now() - 7 * 24 * 3600 * 1000;
                var entries = allEntries.filter(function(e) {
                    var t = Date.parse(/(?:Z|[+-]\d{2}:\d{2})$/.test(e.timestamp) ? e.timestamp : e.timestamp + 'Z');
                    return !isNaN(t) && t >= cutoff;
                });
                if (!ctx || typeof Chart === 'undefined' || entries.length < 2) {
                    var slot = document.getElementById('ethena-peg-source');
                    if (slot) slot.textContent = 'The trailing 7-day window has fewer than two peg observations; a wider period is not substituted.';
                    return;
                }
                EthenaRenderer._fillPegMeta(h, entries, allEntries.length, slug);
                var labels = entries.map(function(e) {
                    return new Date(/(?:Z|[+-]\d{2}:\d{2})$/.test(e.timestamp) ? e.timestamp : e.timestamp + 'Z');
                });
                var mkt = entries.map(function(e) { return e.peg_market_price; });
                var nav = entries.map(function(e) {
                    return e.peg_theoretical_price != null ? e.peg_theoretical_price : null;
                });
                if (window._ethenaPegChart) window._ethenaPegChart.destroy();
                window._ethenaPegChart = new Chart(ctx, {
                    type: 'line',
                    data: { labels: labels, datasets: [
                        { label: EthenaRenderer._historyPriceLabel(h), data: mkt, borderColor: '#3b82f6',
                          backgroundColor: 'transparent', fill: false, tension: 0.25,
                          pointRadius: 0, borderWidth: 2, spanGaps: false },
                        { label: (slug === 'susde' ? 'NAV (theoretical)' : 'Theoretical / par'),
                          data: nav, borderColor: '#94a3b8', backgroundColor: 'transparent',
                          borderDash: [4, 3], fill: false, tension: 0.25, pointRadius: 0,
                          borderWidth: 2, spanGaps: false }
                    ]},
                    options: {
                        responsive: true, maintainAspectRatio: false,
                        interaction: { intersect: false, mode: 'index' },
                        scales: {
                            x: { type: 'time', time: { unit: 'day', displayFormats: { day: 'MMM d' } },
                                 grid: { display: false }, ticks: { maxTicksLimit: 8, font: { size: 11 } } },
                            y: { grid: { color: '#f1f5f9' }, ticks: { font: { size: 11 } } }
                        },
                        plugins: {
                            legend: { display: true, position: 'top', labels: { boxWidth: 12, font: { size: 11 } } },
                            tooltip: { callbacks: { label: function(c) {
                                return c.dataset.label + ': ' + (c.raw != null ? c.raw.toFixed(4) : 'n/a');
                            } } }
                        }
                    }
                });
            })
            .catch(function() {});
    },

    // The provenance line under the chart: which file, how many points, what the
    // downsample rule was, how many carry no theoretical, and ⚠️ that the feed's
    // own `history_ref` names a different (shorter, denser) series.
    _historyPriceLabel: function(h) {
        var m = h && h.price_series;
        if (!m || !m.kind) return 'Tracker price reference · source classification unavailable';
        var kind = m.kind === 'oracle' ? 'Oracle reference' :
            (m.kind === 'market' ? 'Market reference' : 'Mixed or unclassified reference');
        if (m.kind === 'mixed_or_unknown' && m.current_kind === 'oracle') kind = 'Tracker reference · current oracle, historical source versions unverified';
        return kind + (m.provider ? ' · ' + m.provider : '') +
            (m.quote_unit ? ' (' + m.quote_unit + ')' : '');
    },

    _fillPegMeta: function(h, entries, total, slug) {
        var pts = document.getElementById('ethena-peg-points');
        var span = document.getElementById('ethena-peg-span');
        var src = document.getElementById('ethena-peg-source');
        var first = entries[0].timestamp.slice(0, 10), last = entries[entries.length - 1].timestamp.slice(0, 10);
        if (pts) pts.textContent = String(entries.length);
        if (span) span.textContent = 'last 7d · ' + first + ' → ' + last;
        if (!src) return;
        var missing = h.points_missing_theoretical;
        src.innerHTML =
            CommonRenderer._escapeAttr(EthenaRenderer._historyPriceLabel(h)) +
            '. This retained tracker series is not an executable spot-price or cash-exit history. ' +
            (h.price_series && h.price_series.source_clock_basis ? CommonRenderer._escapeAttr(h.price_series.source_clock_basis) + ' ' : '') +
            'Series: <span class="font-mono">' + CommonRenderer._escapeAttr(slug + '_peg_history.json') +
            '</span> · trailing 7d · ' + entries.length + ' of ' + total + ' retained readings' +
            (h.downsample ? ' · ' + CommonRenderer._escapeAttr(h.downsample) : '') +
            (h.generated_at ? ' · generated ' + CommonRenderer._escapeAttr(h.generated_at) : '') +
            (missing ? ' · ⚠️ ' + missing + ' point' + (missing === 1 ? '' : 's') +
                ' carry no theoretical price and are drawn as gaps rather than interpolated' : '') +
            '. The retained daily record is clipped to the same trailing seven-day horizon as the coverage chart.';
    },

    _loadSusdeNavChart: function(slug) {
        var nocache = Math.floor(Date.now() / 60000);
        fetch('data/susde_backing_history.json?nocache=' + nocache)
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(hist) {
                var ctx = document.getElementById('ethena-susde-nav-chart');
                if (!ctx || typeof Chart === 'undefined' || !hist || !Array.isArray(hist.entries)) return;
                var allEntries = hist.entries;
                var cutoff = Date.now() - 7 * 24 * 3600 * 1000;
                var entries = allEntries.filter(function(e) {
                    var t = (e && e.timestamp)
                        ? Date.parse(/(?:Z|[+-]\d{2}:\d{2})$/.test(e.timestamp) ? e.timestamp : e.timestamp + 'Z') : NaN;
                    return !isNaN(t) && t >= cutoff;
                });
                var meta = document.getElementById('ethena-susde-nav-window');
                if (entries.length < 2) {
                    if (meta) meta.textContent = 'The trailing 7-day window has fewer than two NAV observations; a wider period is not substituted. ';
                    return;
                }
                if (meta) meta.textContent = 'Requested last 7d — ' + entries.length + ' of ' + allEntries.length + ' retained readings; observed ' + entries[0].timestamp + ' → ' + entries[entries.length - 1].timestamp + '. ' + ((hist.source_breaks || []).length ? 'Source transition and acquisition gap retained; no missing observations reconstructed. ' : '');
                var labels = entries.map(function(e) { return new Date(/(?:Z|[+-]\d{2}:\d{2})$/.test(e.timestamp) ? e.timestamp : e.timestamp + 'Z'); });
                var navSeries = entries.map(function(e) { return (e.nav != null) ? e.nav : e.theoretical_price; });
                var mktSeries = entries.map(function(e) { return e.market_price; });

                if (window._ethenaNavChart) window._ethenaNavChart.destroy();
                window._ethenaNavChart = new Chart(ctx, {
                    type: 'line',
                    data: { labels: labels, datasets: [
                        { label: 'NAV (USDe/share)', data: navSeries, borderColor: '#22c55e', backgroundColor: 'rgba(34,197,94,0.08)', fill: false, tension: 0.25, pointRadius: 0, borderWidth: 2 },
                        { label: 'Spot market price (separate source; unavailable values are gaps)', data: mktSeries, borderColor: '#3b82f6', backgroundColor: 'transparent', borderDash: [4, 3], tension: 0.25, pointRadius: 0, borderWidth: 2 }
                    ]},
                    options: {
                        responsive: true, maintainAspectRatio: false,
                        scales: {
                            x: { type: 'time', time: { unit: 'day', displayFormats: { day: 'MMM d' } }, grid: { display: false }, ticks: { maxTicksLimit: 8, font: { size: 11 } } },
                            y: { grid: { color: '#f1f5f9' }, ticks: { font: { size: 11 } } }
                        },
                        plugins: { legend: { display: true, position: 'top', labels: { boxWidth: 12, font: { size: 11 } } },
                            tooltip: { callbacks: { label: function(c) { return c.dataset.label + ': ' + (c.raw != null ? c.raw.toFixed(4) : '—'); } } } },
                        interaction: { intersect: false, mode: 'index' }
                    }
                });
            })
            .catch(function() {});
    },

    // ============================================================
    // family JSON — fills custody / DeFi / wallets / CEX / attestation /
    // risk / family panels (all shared by both slugs).
    // ============================================================
    _loadFamily: function(slug) {
        var nocache = Math.floor(Date.now() / 60000);
        fetch('data/ethena_family.json?nocache=' + nocache)
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(fam) {
                if (!fam) { EthenaRenderer._familyUnavailable(); return; }
                EthenaRenderer._set('ethena-live-coverage-slot',EthenaRenderer._liveCoverageHtml(fam,slug));
                EthenaRenderer._fillCustody(fam);
                EthenaRenderer._fillDefi(fam);
                EthenaRenderer._fillWallets(fam);
                EthenaRenderer._fillCex(fam);
                EthenaRenderer._fillAttestation(fam);
                EthenaRenderer._fillRiskFlags(fam);
                EthenaRenderer._fillFamily(fam, slug);
                // charts (canvases now exist)
                EthenaRenderer._drawDefiDonut(fam);
                EthenaRenderer._drawCustodyDonut(fam);
                EthenaRenderer._drawReserveTrend('protocol');
                EthenaRenderer._loadFamilyTrendChart();
            })
            .catch(function() { EthenaRenderer._familyUnavailable(); });
    },

    _familyUnavailable: function() {
        EthenaRenderer._set('ethena-live-coverage-slot','<div class="panel text-amber-700">Live USDe supply, backing coverage and Reserve Fund: unavailable. Shared source status could not be loaded; dated snapshots are not live substitutes.</div>');
        var el = document.getElementById('ethena-custody-panel');
        if (el) el.innerHTML = '<div class="panel"><div class="panel-title">Backing Composition</div>' +
            '<div class="risk-flag risk-warning">Shared backing data (ethena_family.json) is not available in this snapshot.</div></div>';
    },

    _containTables: function(root) {
        root.style.minWidth='0';root.style.maxWidth='100%';root.style.overflowX='auto';
        root.querySelectorAll('.panel, .grid > *').forEach(function(el){el.style.minWidth='0';el.style.maxWidth='100%';el.style.overflowWrap='anywhere';});
        root.querySelectorAll('table').forEach(function(table){
            var existing=table.closest('.data-table-scroll');
            if(existing){existing.style.minWidth='0';existing.style.maxWidth='100%';existing.style.overflowX='auto';return;}
            var wrap=document.createElement('div');wrap.className='data-table-scroll';wrap.style.maxWidth='100%';wrap.style.overflowX='auto';
            table.parentNode.insertBefore(wrap,table);wrap.appendChild(table);
        });
    },
    _set: function(id, html) { var el = document.getElementById(id); if (el) {el.innerHTML = html;EthenaRenderer._containTables(el);} },

    // ----- §2 Custody breakdown -----
    _fillCustody: function(fam) {
        if((fam.source_status || {}).allocation === 'unknown') {
            EthenaRenderer._set('ethena-custody-panel','<div class="panel"><div class="panel-title">Current custody allocation — unknown</div><p class="text-sm">Issuer headline amounts do not establish a same-snapshot custody allocation. Wallet and attestation subsets remain separate; unavailable allocation is not zero.</p></div>');
            return;
        }
        if((fam.source_status || {}).llamarisk==='http_404') {
            EthenaRenderer._set('ethena-custody-panel','<div class="panel"><div class="panel-title">Current backing composition — unavailable</div><p class="text-sm">The LlamaRisk overview returns http_404. A blend of older custodian attestations and current wallet balances is not a live reserve total, coverage ratio or complete Reserve Fund valuation. Dated custody evidence is shown in the attestation panel; separately measured wallet positions remain below.</p></div>');
            return;
        }
        var rows = (fam.custody_breakdown || []).slice();
        var asOf = EthenaRenderer._attestAsOf(fam);
        var total = rows.reduce(function(a, r) { return a + (r.usd || 0); }, 0);
        var custodyNote = fam.notes && fam.notes.custody_vs_total ? fam.notes.custody_vs_total : '';
        // Older payloads included a parenthetical composition claim. Keep the
        // explanatory note compatible without reviving that claim.
        custodyNote = custodyNote.replace(/\s*\([^)]*cash[^)]*\)/gi, '');

        // Horizontal stacked bar.
        var segs = rows.map(function(r) {
            var color = ETHENA_CUSTODY_COLORS[r.venue] || '#94a3b8';
            return '<div style="width:' + (r.pct || 0) + '%;background:' + color + '" title="' + r.venue + ': ' + CommonRenderer.formatCurrencyExact(r.usd) + ' (' + (r.pct || 0) + '%)"></div>';
        }).join('');
        var bar = '<div class="flex w-full h-7 rounded overflow-hidden mb-4" style="gap:1px;background:#e2e8f0">' + segs + '</div>';

        var tbody = rows.map(function(r) {
            var color = ETHENA_CUSTODY_COLORS[r.venue] || '#94a3b8';
            return '<tr>' +
                '<td class="font-medium"><span class="inline-block w-2.5 h-2.5 rounded-sm mr-2 align-middle" style="background:' + color + '"></span>' + r.venue + '</td>' +
                '<td>' + EthenaRenderer._custodySourceBadge(r.source, asOf) + '</td>' +
                '<td class="text-right font-mono">' + CommonRenderer.formatCurrencyExact(r.usd) + '</td>' +
                '<td class="text-right font-mono">' + (r.pct != null ? r.pct.toFixed(2) : '-') + '%</td>' +
            '</tr>';
        }).join('');
        tbody += '<tr class="font-bold border-t-2 border-slate-200"><td>Total — LlamaRisk Unallocated</td><td></td>' +
            '<td class="text-right font-mono">' + CommonRenderer.formatCurrencyExact(total) + '</td><td class="text-right">100%</td></tr>';

        EthenaRenderer._set('ethena-custody-panel',
            '<div class="panel">' +
                '<div class="panel-title">Backing Composition by Custody Venue</div>' +
                '<div class="text-xs text-slate-500 mb-3">Where the reserves sit. ' +
                    '<span class="font-medium">Live</span> slices are read on-chain / via DeBank each hour; ' +
                    '<span class="font-medium">Attestation</span> slices are from Ethena\'s monthly custodian attestation (' + (asOf || 'snapshot') + ') and refresh monthly. ' +
                    'CEX hedge collateral (' + EthenaRenderer._money(fam.cex_hedge_total_usd) + ') is shown separately below.</div>' +
                bar +
                '<table class="data-table"><thead><tr><th>Venue</th><th>Source</th><th class="text-right">Value (USD)</th><th class="text-right">%</th></tr></thead>' +
                '<tbody>' + tbody + '</tbody></table>' +
                ((rows.some(function(r) { return r.venue === 'Unattributed' && r.composition === 'unknown'; })) ?
                    '<div class="risk-flag risk-warning mt-3">Unattributed backing is not composition-classified.</div>' : '') +
                '<div class="grid grid-cols-1 md:grid-cols-3 gap-4 mt-4 items-center">' +
                    '<div class="md:col-span-1" style="height:180px;position:relative;"><canvas id="ethena-custody-donut"></canvas></div>' +
                    '<div class="md:col-span-2 text-xs text-slate-400">' + custodyNote + '</div>' +
                '</div>' +
            '</div>');
    },

    _drawCustodyDonut: function(fam) {
        var ctx = document.getElementById('ethena-custody-donut');
        if (!ctx || typeof Chart === 'undefined') return;
        var rows = (fam.custody_breakdown || []).filter(function(r) { return (r.usd || 0) > 0; });
        if (window._ethenaCustodyDonut) window._ethenaCustodyDonut.destroy();
        window._ethenaCustodyDonut = new Chart(ctx, {
            type: 'doughnut',
            data: { labels: rows.map(function(r) { return r.venue; }),
                datasets: [{ data: rows.map(function(r) { return r.usd; }),
                    backgroundColor: rows.map(function(r) { return ETHENA_CUSTODY_COLORS[r.venue] || '#94a3b8'; }), borderWidth: 0 }] },
            options: { responsive: true, maintainAspectRatio: false, cutout: '55%',
                plugins: { legend: { display: false },
                    tooltip: { callbacks: { label: function(c) {
                        var t = c.dataset.data.reduce(function(a, b) { return a + b; }, 0);
                        return c.label + ': ' + CommonRenderer.formatCurrencyExact(c.raw) + ' (' + (t > 0 ? (c.raw / t * 100).toFixed(1) : '0') + '%)';
                    } } } } }
        });
    },

    // ----- §3 DeFi protocol drill-down -----
    _fillDefi: function(fam) {
        var protos = (fam.defi_protocol_breakdown || []).filter(function(p) { return (p.usd || 0) >= 1000; });
        var defiTotal = fam.defi_total_usd || 0;
        var walletsTotal = fam.coinbase_wallets_total_usd || 0;
        var aave = protos.find(function(p) { return p.protocol === 'Aave V3'; });
        var aavePct = aave ? aave.pct_of_defi : 0;
        var concWarn = aavePct >= ETHENA_THRESHOLDS.defi_aave_concentration_warn;

        var tbody = protos.map(function(p) {
            var color = ETHENA_PROTOCOL_COLORS[p.protocol] || '#94a3b8';
            return '<tr>' +
                '<td class="font-medium"><span class="inline-block w-2.5 h-2.5 rounded-sm mr-2 align-middle" style="background:' + color + '"></span>' + p.protocol + '</td>' +
                '<td class="text-right font-mono">' + CommonRenderer.formatCurrencyExact(p.usd) + '</td>' +
                '<td class="text-right font-mono">' + (p.pct_of_defi != null ? p.pct_of_defi.toFixed(2) : '-') + '%</td>' +
            '</tr>';
        }).join('');

        EthenaRenderer._set('ethena-defi-panel',
            '<div class="panel">' +
                '<div class="panel-title">DeFi Protocol Breakdown <span class="text-xs font-normal text-slate-400">— drill-down of Coinbase Onchain Wallets</span></div>' +
                '<div class="risk-flag mb-3" style="background:#eff6ff;color:#1e40af;border-left:4px solid #3b82f6;">' +
                    'Of the <span class="font-mono">' + EthenaRenderer._money(walletsTotal) + '</span> held across the ' + (fam.coinbase_wallets || []).length + ' Coinbase Onchain Wallets, ' +
                    '<span class="font-mono">' + EthenaRenderer._money(defiTotal) + '</span> is deployed in DeFi protocols (resolved per position from on-chain reads). ' +
                    'This is a <strong>drill-down of one custody slice</strong> — not additive to total backing.</div>' +
                (concWarn ? '<div class="risk-flag risk-warning mb-3">Aave V3 is ' + aavePct.toFixed(1) + '% of wallet DeFi positions (> ' + ETHENA_THRESHOLDS.defi_aave_concentration_warn + '% concentration threshold).</div>' : '') +
                '<div class="grid grid-cols-1 md:grid-cols-2 gap-4 items-center">' +
                    '<div style="height:200px;position:relative;"><canvas id="ethena-defi-donut"></canvas></div>' +
                    '<table class="data-table"><thead><tr><th>Protocol</th><th class="text-right">Value (USD)</th><th class="text-right">% of DeFi</th></tr></thead>' +
                    '<tbody>' + tbody + '</tbody></table>' +
                '</div>' +
            '</div>');
    },

    _drawDefiDonut: function(fam) {
        var ctx = document.getElementById('ethena-defi-donut');
        if (!ctx || typeof Chart === 'undefined') return;
        var protos = (fam.defi_protocol_breakdown || []).filter(function(p) { return (p.usd || 0) >= 1000; });
        if (window._ethenaDefiDonut) window._ethenaDefiDonut.destroy();
        window._ethenaDefiDonut = new Chart(ctx, {
            type: 'doughnut',
            data: { labels: protos.map(function(p) { return p.protocol; }),
                datasets: [{ data: protos.map(function(p) { return p.usd; }),
                    backgroundColor: protos.map(function(p) { return ETHENA_PROTOCOL_COLORS[p.protocol] || '#94a3b8'; }), borderWidth: 0 }] },
            options: { responsive: true, maintainAspectRatio: false, cutout: '55%',
                plugins: { legend: { display: true, position: 'bottom', labels: { boxWidth: 10, font: { size: 11 } } },
                    tooltip: { callbacks: { label: function(c) {
                        var t = c.dataset.data.reduce(function(a, b) { return a + b; }, 0);
                        return c.label + ': ' + CommonRenderer.formatCurrencyExact(c.raw) + ' (' + (t > 0 ? (c.raw / t * 100).toFixed(1) : '0') + '%)';
                    } } } } }
        });
    },

    // ----- §4 Coinbase wallets: snapshot table + 30d trend + drift -----
    // The snapshot table is the current state (kept verbatim); the trend
    // chart + drift flags + freshness badge turn it into a portfolio-
    // tracking view fed by FarmTracker's daily wallet history (which rides
    // inside ethena_family.json as coinbase_wallets_history / _drift). All
    // three augmentations degrade silently when those keys are absent
    // (older snapshot) or short (<2 daily points accrued).
    _fillWallets: function(fam) {
        var wallets = (fam.coinbase_wallets || []).slice().sort(function(a, b) { return (b.total_usd || 0) - (a.total_usd || 0); });
        var hist = Array.isArray(fam.coinbase_wallets_history) ? fam.coinbase_wallets_history : [];
        var bucket = fam.onchain_bucket_vs_attested || {};
        var tracked = bucket.tracked_accounts != null ? bucket.tracked_accounts : (fam.coinbase_wallets || []).length;
        var untracked = Array.isArray(fam.wallet_set_untracked) ? fam.wallet_set_untracked.length : (typeof fam.wallet_set_untracked === 'number' ? fam.wallet_set_untracked : null);
        var disclosed = bucket.disclosed_accounts != null ? bucket.disclosed_accounts : (untracked != null ? tracked + untracked : null);
        var bucketComparison = (bucket.aligned_usd != null && bucket.attested_at_snapshot_usd != null) ?
            '<div class="text-xs text-slate-500 mt-1">Aligned bucket check: our read <span class="font-mono">' + EthenaRenderer._money(bucket.aligned_usd) + '</span> on ' + (bucket.aligned_date || '—') +
            ' vs <span class="font-mono">' + EthenaRenderer._money(bucket.attested_at_snapshot_usd) + '</span> attested at the snapshot' +
            (bucket.aligned_delta_pct != null ? ' · <span class="font-mono">' + bucket.aligned_delta_pct.toFixed(1) + '%</span>' : '') + '.</div>' : '';
        var walletSetLine = disclosed != null ?
            '<div class="text-xs text-slate-500 mt-1">Wallet set: <span class="font-mono">' + tracked + '/' + disclosed + '</span> disclosed accounts tracked.</div>' : '';
        // ⚠️ TWO TRUE LINES, STACKED, MAKING A THIRD CLAIM NEITHER OF THEM MAKES.
        // "6/13 accounts tracked" sat directly above "our read $1.91B vs $2.62B
        // attested", and a reader joins them into "the ones we don't track are
        // the $713M". PegTracker measured it and it is false: the six EVM accounts
        // FarmTracker added hold about $26.8M between them, so the divergence
        // barely moves. The rest is not attributed to anything.
        //
        // ⚠️ THE MAGNITUDE IS DELIBERATELY NOT PRINTED HERE. That $26.8M reached
        // us in a message, not in a feed this page reads. It is also TODAY's
        // balance against a 2026-09-27 attestation, so it would not measure the
        // gap even if it were served.
        //
        // ⚠️ AND THE COUNT IN THE LINE ABOVE IS NOT THE COUNT IN THE COMPARISON.
        // FarmTracker's export went from 6 wallets to 12 on 2026-10-11, so the
        // panel says "12/13 tracked" — while the aligned figure beside it is a
        // read of the SIX accounts that had a reading on the snapshot date. The
        // six added today have none: unmeasured on 09-27, not zero. The producer
        // publishes that as `aligned_accounts` (+ the missing list), so this
        // states the comparison's own denominator rather than the panel's.
        var alignedN = bucket.aligned_accounts;
        var missingList = Array.isArray(bucket.aligned_accounts_missing) ? bucket.aligned_accounts_missing : null;
        var missingN = missingList ? missingList.length
                     : (alignedN != null && disclosed != null ? disclosed - alignedN : null);
        var gapStr = bucket.delta_usd != null ? EthenaRenderer._money(Math.abs(bucket.delta_usd)) : null;
        var attributionNote = '';
        if (alignedN != null && disclosed != null && gapStr) {
            attributionNote =
                '<div class="text-xs text-slate-500 mt-1">That comparison reads <span class="font-mono">' +
                alignedN + '</span> of the <span class="font-mono">' + disclosed + '</span> disclosed accounts \u2014 ' +
                'the ones with a balance on ' + (bucket.aligned_date || 'the snapshot date') + '. ' +
                (missingN
                    ? (missingN === 1
                        ? 'The remaining account is unmeasured on that date rather than zero, and nothing ' +
                          'published here says how much of the ' + gapStr + ' it holds. '
                        : 'The other ' + missingN + ' are unmeasured on that date rather than zero, and nothing ' +
                          'published here says how much of the ' + gapStr + ' they hold. ')
                    : '') +
                'The difference is <span class="font-medium">unattributed</span>.</div>';
        } else if (untracked && gapStr) {
            // Pre-`aligned_accounts` shape. Says the same thing from the one count
            // that exists, and still refuses the causal reading.
            attributionNote =
                '<div class="text-xs text-slate-500 mt-1">The ' + untracked + ' disclosed account' +
                (untracked === 1 ? '' : 's') + ' we do not track ' + (untracked === 1 ? 'sits' : 'sit') +
                ' inside Ethena\u2019s attested total and outside ours, and ' +
                (untracked === 1 ? 'its balance is' : 'their balances are') + ' not published here \u2014 so the ' +
                gapStr + ' difference is <span class="font-medium">unattributed</span>, not shown to be ' +
                (untracked === 1 ? 'that account' : 'those accounts') + '.</div>';
        }
        var namingNote = fam.notes && fam.notes.coinbase_wallets_naming ?
            '<div class="text-xs text-slate-500 mt-1">' + fam.notes.coinbase_wallets_naming + '</div>' : '';

        function topProtocols(protocols) {
            var agg = {};
            (protocols || []).forEach(function(p) { agg[p.name] = (agg[p.name] || 0) + (p.usd || 0); });
            return Object.keys(agg).map(function(k) { return { name: k, usd: agg[k] }; })
                .filter(function(p) { return p.usd >= 1; })
                .sort(function(a, b) { return b.usd - a.usd; })
                .slice(0, 3);
        }

        // Per-wallet 30d delta (first→last) — only when ≥2 daily points exist.
        var deltaByAddr = {}, deltaDays = 0;
        if (hist.length >= 2) {
            var first = hist[0], lastH = hist[hist.length - 1];
            var ft = first.wallet_totals || {}, lt = lastH.wallet_totals || {};
            Object.keys(lt).forEach(function(addr) {
                if (ft[addr] != null) deltaByAddr[addr] = lt[addr] - ft[addr];
            });
            deltaDays = Math.max(1, Math.round((new Date(lastH.date + 'T00:00:00Z') - new Date(first.date + 'T00:00:00Z')) / 86400000));
        }

        var rows = wallets.map(function(w) {
            var topStr = EthenaRenderer._topHoldings(w);
            if (topStr == null) {
                var tops = topProtocols(w.protocols);
                topStr = tops.length ? tops.map(function(p) { return p.name + ' (' + EthenaRenderer._money(p.usd) + ')'; }).join(' · ') : '<span class="text-slate-400">raw tokens only</span>';
            }
            var stale = (w.fetch_status && w.fetch_status !== 'ok') ? ' ' + EthenaRenderer._statusPill('stale', 'warn', w.fetch_status) : '';
            var d = deltaByAddr[w.address];
            var deltaLine = (d != null && deltaDays) ?
                '<div class="text-xs text-slate-400 mt-0.5">' + (d >= 0 ? '+' : '−') + EthenaRenderer._money(Math.abs(d)).replace('$', '$') + ' · ' + deltaDays + 'd</div>' : '';
            return '<tr>' +
                '<td>' + EthenaRenderer._addrCell(w.address) + stale + '</td>' +
                '<td class="text-right font-mono">' + EthenaRenderer._money(w.total_usd) + deltaLine + '</td>' +
                '<td class="text-right font-mono">' + EthenaRenderer._money(w.defi_usd) + '</td>' +
                '<td class="text-xs">' + topStr + '</td>' +
                '<td>' + EthenaRenderer._debankLink(w.address) + '</td>' +
            '</tr>';
        }).join('');

        EthenaRenderer._set('ethena-wallets-panel',
            '<div class="panel">' +
                '<div class="flex items-start justify-between gap-3 flex-wrap">' +
                    '<div class="panel-title" style="margin-bottom:0">Coinbase Onchain Wallets <span class="text-xs font-normal text-slate-400">— ' + EthenaRenderer._money(fam.coinbase_wallets_total_usd) + ' across ' + (fam.coinbase_wallets || []).length + ' tracked wallets</span></div>' +
                    EthenaRenderer._walletFreshnessBadge(fam) +
                '</div>' +
                '<div class="text-xs text-slate-500 mt-1 mb-3">The on-chain reserve slice (' +
                    // ⚠️ WAS "(≈$2.0B of ≈$4.5B backing)", HARDCODED. The tracked total moved to
                    // $2.15B the day FarmTracker's export went from 6 wallets to 13, and the
                    // sentence sat two lines under a panel header already printing the new figure.
                    // A rounded number in prose has the same shelf life as a precise one; it just
                    // takes longer to notice. Both ends now come from the same values the panel
                    // and the custody table are drawing.
                    (fam.coinbase_wallets_total_usd != null
                        ? EthenaRenderer._money(fam.coinbase_wallets_total_usd)
                        : 'the tracked wallets') +
                    ((fam.summary || {}).total_backing_usd != null
                        ? ' of ' + EthenaRenderer._money(fam.summary.total_backing_usd) + ' backing'
                        : '') +
                ') — the only custody that can be read per-position on-chain. ' +
                    'Off-exchange custodians and the CEX hedge stay attestation / LlamaRisk-sourced. Wallet positions refresh <span class="font-medium">daily</span> (headline coverage above is hourly).</div>' +
                walletSetLine + bucketComparison + attributionNote + namingNote +
                EthenaRenderer._reserveTrendSection(hist) +
                '<table class="data-table"><thead><tr><th>Address</th><th class="text-right">Total</th><th class="text-right">In DeFi</th><th>Top holdings</th><th></th></tr></thead>' +
                '<tbody>' + rows + '</tbody></table>' +
                EthenaRenderer._reserveDriftCallouts(fam) +
            '</div>');

        // Stash history for the trend chart + its toggle (drawn post-DOM in
        // _loadFamily once the canvas exists).
        EthenaRenderer._reserveTrendCache = { history: hist, mode: 'protocol' };
    },

    // ⚠️ "raw tokens only" HID $261M OF FUND SHARES. Solana 2 has no DeFi
    // protocols, so the protocol column called it raw tokens — true, and it read
    // as idle stablecoins. It is STAC + JAAA (tokenized fund shares, NAV-priced).
    // PegTracker 2d8ddbf passes FarmTracker's per-wallet `positions` through;
    // this names the asset (and its protocol when it is a DeFi leg) from that.
    // Three shapes, kept distinct: key ABSENT → older feed, caller falls back
    // to the protocol view (return null); `positions: null` → the export had no
    // holdings for this wallet, which is not the same as holding nothing;
    // `[]` → none. Zero-value rows are published and dropped here.
    _topHoldings: function(w) {
        if (!('positions' in w)) return null;
        if (w.positions === null) return '<span class="text-slate-400">holdings not published</span>';
        var pos = (w.positions || []).filter(function(p) { return (p.usd || 0) >= 1; })
            .sort(function(a, b) { return (b.usd || 0) - (a.usd || 0); });
        if (!pos.length) return '<span class="text-slate-400">no holdings</span>';
        var esc = CommonRenderer._escapeAttr;
        var shown = pos.slice(0, 3).map(function(p) {
            var proto = p.protocol && p.protocol !== '-' ? ' <span class="text-slate-400">in ' + esc(p.protocol) + '</span>' : '';
            var tip = p.price_source ? ' title="Priced from: ' + esc(p.price_source) + '"' : '';
            return '<span' + tip + '>' + esc(p.asset || '?') + proto + ' (' + EthenaRenderer._money(p.usd) + ')</span>';
        }).join(' · ');
        var more = pos.length > 3 ? ' <span class="text-slate-400">+' + (pos.length - 3) + ' more</span>' : '';
        return shown + more;
    },

    // Freshness pill: "Wallet data as of {date} · daily", visually distinct
    // from the hourly headline. Amber when stale (>2d for a daily feed).
    _walletFreshnessBadge: function(fam) {
        var iso = fam.wallet_data_generated_at;
        if (!iso) return '';
        var d = new Date(iso);
        if (isNaN(d.getTime())) return '';
        var dateLabel = new Date(iso.slice(0, 10) + 'T00:00:00Z')
            .toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
        var cadence = fam.wallet_data_cadence || 'daily';
        var ageDays = (Date.now() - d.getTime()) / 86400000;
        var state = ageDays > 2 ? 'warn' : 'ok';
        var extra = ageDays > 2 ? Math.round(ageDays) + 'd old' : '';
        return EthenaRenderer._statusPill('Wallet data as of ' + dateLabel + ' · ' + cadence, state, extra);
    },

    // Trend chart shell (toggle + canvas) when ≥2 daily points exist; a short
    // accrual note at exactly 1 point; nothing when the history key is absent.
    _reserveTrendSection: function(hist) {
        if (hist.length >= 2) {
            var activeBtn = 'px-2.5 py-1 rounded text-xs font-medium bg-blue-600 text-white';
            var idleBtn = 'px-2.5 py-1 rounded text-xs font-medium bg-slate-100 text-slate-600 hover:bg-slate-200';
            return '<div class="mb-4">' +
                '<div class="flex items-center justify-between gap-2 mb-2 flex-wrap">' +
                    '<div class="text-sm font-semibold text-slate-700">Reserve composition trend <span class="text-xs font-normal text-slate-400">— ' + hist.length + ' daily snapshots</span></div>' +
                    '<div class="flex gap-1" id="ethena-reserve-trend-toggle">' +
                        '<button data-mode="protocol" onclick="EthenaRenderer._switchReserveTrend(\'protocol\')" class="' + activeBtn + '">By protocol</button>' +
                        '<button data-mode="wallet" onclick="EthenaRenderer._switchReserveTrend(\'wallet\')" class="' + idleBtn + '">By wallet</button>' +
                    '</div>' +
                '</div>' +
                '<div class="chart-container" style="height:240px;position:relative;"><canvas id="ethena-reserve-trend"></canvas></div>' +
                '<div class="text-xs text-slate-400 mt-2">By protocol: DeFi positions per protocol + raw tokens, stacked to the wallet total. By wallet: per-address totals. Daily from FarmTracker.</div>' +
                EthenaRenderer._walletSetChangeNote(hist) +
            '</div>';
        }
        if (hist.length === 1) {
            return '<div class="text-xs text-slate-400 italic mb-4">Per-wallet trend appears once a second daily snapshot accrues (1 so far).</div>';
        }
        return '';
    },

    // Drift flags (position appeared/disappeared) under the table. Absent or
    // empty → render nothing (no drift events yet, or older snapshot).
    _reserveDriftCallouts: function(fam) {
        var drift = Array.isArray(fam.coinbase_wallets_drift) ? fam.coinbase_wallets_drift.slice() : [];
        if (!drift.length) return '';
        drift.sort(function(a, b) { return (b.date || '').localeCompare(a.date || ''); });

        function eventLabel(ev) {
            if (ev === 'position_disappeared') return 'position disappeared';
            if (ev === 'position_appeared') return 'position appeared';
            return (ev || 'position changed').replace(/_/g, ' ');
        }

        var flags = drift.slice(0, 8).map(function(x) {
            var cls = x.event === 'position_appeared' ? 'risk-info' : 'risk-warning';
            var posLabel = x.position && x.position !== x.protocol ? ' (' + x.position + ')' : '';
            var was = (x.yesterday_value != null && x.yesterday_value > 0) ? ' · was ' + EthenaRenderer._money(x.yesterday_value) : '';
            return '<div class="risk-flag ' + cls + ' text-xs">Wallet ' + EthenaRenderer._truncAddr(x.wallet) +
                ' — ' + (x.protocol || 'Position') + posLabel + ' ' + eventLabel(x.event) +
                (x.date ? ' ' + x.date : '') + was + '</div>';
        }).join('');
        var more = drift.length > 8 ? '<div class="text-xs text-slate-400 mt-1">+ ' + (drift.length - 8) + ' more</div>' : '';

        return '<div class="mt-4">' +
            '<div class="text-sm font-semibold text-slate-700 mb-2">Position drift <span class="text-xs font-normal text-slate-400">— ' + drift.length + ' event' + (drift.length === 1 ? '' : 's') + ' (daily)</span></div>' +
            flags + more +
        '</div>';
    },

    // ⚠️ THE WALLET SET IS NOT CONSTANT ACROSS THIS HISTORY. FarmTracker's
    // export went from 6 wallets to 13 on 2026-10-11 (incl. the second Solana
    // wallet), and the stacked total stepped $1.89B → $2.33B that day. $288M of
    // that step is wallets read for the first time, not reserve growth — the
    // rest is movement inside the six that were already tracked. A reader of
    // the chart alone sees one jump, so each day whose wallet set differs from
    // the day before is marked on the chart and split out here. Derived from
    // `wallet_totals` keys: a wallet absent one day and present the next.
    _walletSetChanges: function(hist) {
        var out = [];
        for (var i = 1; i < hist.length; i++) {
            var prev = hist[i - 1].wallet_totals || {}, cur = hist[i].wallet_totals || {};
            var added = Object.keys(cur).filter(function(a) { return !(a in prev); });
            var removed = Object.keys(prev).filter(function(a) { return !(a in cur); });
            if (!added.length && !removed.length) continue;
            var addedUsd = added.reduce(function(t, a) { return t + (cur[a] || 0); }, 0);
            var removedUsd = removed.reduce(function(t, a) { return t + (prev[a] || 0); }, 0);
            var step = ((hist[i].group_totals || {}).total_usd || 0) - ((hist[i - 1].group_totals || {}).total_usd || 0);
            out.push({ date: hist[i].date, from: Object.keys(prev).length, to: Object.keys(cur).length,
                       added: added.length, removed: removed.length, addedUsd: addedUsd, removedUsd: removedUsd, step: step });
        }
        return out;
    },

    _walletSetChangeNote: function(hist) {
        var changes = EthenaRenderer._walletSetChanges(hist);
        if (!changes.length) return '';
        return changes.map(function(c) {
            var dateLabel = new Date(c.date + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
            var setPart = (c.added ? EthenaRenderer._money(c.addedUsd) + ' is ' + c.added + ' wallet' + (c.added === 1 ? '' : 's') + ' read for the first time' : '') +
                (c.added && c.removed ? ' and ' : '') +
                (c.removed ? EthenaRenderer._money(c.removedUsd) + ' left with ' + c.removed + ' wallet' + (c.removed === 1 ? '' : 's') + ' no longer read' : '');
            var rest = c.step - c.addedUsd + c.removedUsd;
            return '<div class="text-xs text-slate-500 mt-1"><span class="font-medium">Wallet set changed ' + dateLabel + '</span> (' +
                c.from + ' → ' + c.to + ' wallets, dashed line). Of that day\u2019s ' + (c.step >= 0 ? '+' : '\u2212') + EthenaRenderer._money(Math.abs(c.step)) +
                ' step, ' + setPart + ', not a change in reserves; ' + (rest >= 0 ? '+' : '\u2212') + EthenaRenderer._money(Math.abs(rest)) +
                ' is movement in the wallets tracked on both days.</div>';
        }).join('');
    },

    // Draw / redraw the reserve-trend chart for the active mode from cached
    // daily history. window._ethenaReserveTrend per the global-scope convention.
    _drawReserveTrend: function(mode) {
        var ctx = document.getElementById('ethena-reserve-trend');
        if (!ctx || typeof Chart === 'undefined') return;
        var cache = EthenaRenderer._reserveTrendCache;
        if (!cache || !Array.isArray(cache.history) || cache.history.length < 2) return;
        mode = mode || cache.mode || 'protocol';
        cache.mode = mode;
        var hist = cache.history;
        var labels = hist.map(function(h) { return new Date(h.date + 'T00:00:00Z'); });

        var datasets, stacked;
        if (mode === 'wallet') {
            stacked = false;
            // Wallet set ordered by latest total desc, for a stable legend.
            var lastW = hist[hist.length - 1].wallet_totals || {};
            var addrs = {};
            hist.forEach(function(h) { Object.keys(h.wallet_totals || {}).forEach(function(a) { addrs[a] = true; }); });
            addrs = Object.keys(addrs).sort(function(a, b) { return (lastW[b] || 0) - (lastW[a] || 0); });
            datasets = addrs.map(function(addr, i) {
                var color = ETHENA_WALLET_COLORS[i % ETHENA_WALLET_COLORS.length];
                return {
                    label: EthenaRenderer._truncAddr(addr),
                    data: hist.map(function(h) { var v = (h.wallet_totals || {})[addr]; return v == null ? null : v; }),
                    borderColor: color, backgroundColor: 'transparent', fill: false,
                    tension: 0.25, pointRadius: 0, borderWidth: 2, spanGaps: true
                };
            });
        } else {
            stacked = true;
            var lastP = hist[hist.length - 1].protocol_totals || {};
            var protos = {};
            hist.forEach(function(h) { Object.keys(h.protocol_totals || {}).forEach(function(p) { protos[p] = true; }); });
            protos = Object.keys(protos).sort(function(a, b) { return (lastP[b] || 0) - (lastP[a] || 0); });
            datasets = protos.map(function(p) {
                var color = ETHENA_PROTOCOL_COLORS[p] || '#94a3b8';
                return {
                    label: p,
                    data: hist.map(function(h) { return (h.protocol_totals || {})[p] || 0; }),
                    borderColor: color, backgroundColor: EthenaRenderer._rgba(color, 0.18), fill: true,
                    tension: 0.25, pointRadius: 0, borderWidth: 1.5
                };
            });
            // Raw (non-DeFi) tokens close the stack to the wallet total.
            datasets.push({
                label: 'Raw tokens',
                data: hist.map(function(h) { var g = h.group_totals || {}; return Math.max((g.total_usd || 0) - (g.defi_total_usd || 0), 0); }),
                borderColor: '#94a3b8', backgroundColor: 'rgba(148,163,184,0.18)', fill: true,
                tension: 0.25, pointRadius: 0, borderWidth: 1.5
            });
        }

        var setAnn = {};
        EthenaRenderer._walletSetChanges(hist).forEach(function(c, i) {
            setAnn['walletset' + i] = {
                type: 'line', xMin: new Date(c.date + 'T00:00:00Z'), xMax: new Date(c.date + 'T00:00:00Z'),
                borderColor: '#64748b', borderWidth: 1, borderDash: [4, 4],
                label: { display: true, content: c.from + '→' + c.to + ' wallets', position: 'start',
                         backgroundColor: 'rgba(100,116,139,0.85)', font: { size: 10 } }
            };
        });

        if (window._ethenaReserveTrend) window._ethenaReserveTrend.destroy();
        window._ethenaReserveTrend = new Chart(ctx, {
            type: 'line',
            data: { labels: labels, datasets: datasets },
            options: {
                responsive: true, maintainAspectRatio: false,
                scales: {
                    x: { type: 'time', time: { unit: 'day', displayFormats: { day: 'MMM d' } }, grid: { display: false }, ticks: { maxTicksLimit: 8, font: { size: 11 } } },
                    y: { stacked: stacked, grid: { color: '#f1f5f9' }, ticks: { font: { size: 11 }, callback: function(v) { return '$' + (v / 1e9).toFixed(1) + 'B'; } } }
                },
                plugins: { legend: { display: true, position: 'top', labels: { boxWidth: 12, font: { size: 11 } } },
                    tooltip: { callbacks: {
                        label: function(c) { return c.dataset.label + ': ' + (c.parsed.y != null ? EthenaRenderer._money(c.parsed.y) : '—'); },
                        footer: function(items) { var h = items.length ? hist[items[0].dataIndex] : null; return h ? Object.keys(h.wallet_totals || {}).length + ' wallets tracked' : ''; }
                    } },
                    annotation: { annotations: setAnn } },
                interaction: { intersect: false, mode: 'index' }
            }
        });
    },

    _switchReserveTrend: function(mode) {
        var active = 'px-2.5 py-1 rounded text-xs font-medium bg-blue-600 text-white';
        var idle = 'px-2.5 py-1 rounded text-xs font-medium bg-slate-100 text-slate-600 hover:bg-slate-200';
        var toggle = document.getElementById('ethena-reserve-trend-toggle');
        if (toggle) toggle.querySelectorAll('button').forEach(function(b) {
            b.className = (b.getAttribute('data-mode') === mode) ? active : idle;
        });
        EthenaRenderer._drawReserveTrend(mode);
    },

    // Hex → rgba for translucent stacked-area fills.
    _rgba: function(hex, a) {
        var h = (hex || '').replace('#', '');
        if (h.length !== 6) return 'rgba(148,163,184,' + a + ')';
        var r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
        return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
    },

    // ----- §5 CEX hedge breakdown -----
    _fillCex: function(fam) {
        if((fam.source_status || {}).allocation === 'unknown') {
            EthenaRenderer._set('ethena-cex-panel','<div class="panel"><div class="panel-title">Current CEX hedge allocation — unknown</div><p class="text-sm">The issuer positions view has its own observation time and does not reconcile to the headline snapshot. Missing balances are not zero exposure; fills and hedge effectiveness remain unproved.</p></div>');
            return;
        }
        if((fam.source_status || {}).llamarisk==='http_404'){EthenaRenderer._set('ethena-cex-panel','<div class="panel"><div class="panel-title">Live CEX hedge collateral — unavailable</div><p class="text-sm">The LlamaRisk overview returns http_404. Missing hedge balances are not zero exposure; the September 30 portfolio mix above is a dated snapshot.</p></div>');return;}
        var venues = (fam.cex_hedge_breakdown || []).slice().sort(function(a, b) { return (b.usd || 0) - (a.usd || 0); });
        var total = fam.cex_hedge_total_usd || 0;
        var top = venues[0];
        var topPct = top ? (top.pct_of_hedge || 0) : 0;
        var concState = topPct >= ETHENA_THRESHOLDS.cex_concentration_critical ? 'critical' :
                        topPct >= ETHENA_THRESHOLDS.cex_concentration_warn ? 'warn' : 'ok';

        var bars = venues.map(function(v) {
            var color = ETHENA_CEX_COLORS[v.exchange] || '#94a3b8';
            var pct = v.pct_of_hedge || 0;
            return '<div class="mb-2">' +
                '<div class="flex justify-between text-xs mb-0.5"><span class="font-medium">' + v.exchange + '</span>' +
                    '<span class="font-mono text-slate-500">' + EthenaRenderer._money(v.usd) + ' · ' + pct.toFixed(1) + '%</span></div>' +
                '<div class="pct-bar-container"><div class="pct-bar" style="width:' + Math.max(pct, 0.5) + '%;background:' + color + '"></div></div>' +
            '</div>';
        }).join('');

        EthenaRenderer._set('ethena-cex-panel',
            '<div class="panel">' +
                '<div class="panel-title">CEX Hedge Collateral <span class="text-xs font-normal text-slate-400">— ' + EthenaRenderer._money(total) + ' (delta-hedge margin)</span></div>' +
                '<div class="flex items-center gap-2 mb-3">' +
                    EthenaRenderer._statusPill('Top venue: ' + (top ? top.exchange : '—'), concState, topPct.toFixed(1) + '%') +
                    '<span class="text-xs text-slate-500">Concentration thresholds: ' + ETHENA_THRESHOLDS.cex_concentration_warn + '% watch / ' + ETHENA_THRESHOLDS.cex_concentration_critical + '% critical</span>' +
                '</div>' +
                bars +
                '<div class="text-xs text-slate-400 mt-2">Hedge margin posted to exchanges, from LlamaRisk. Counterparty concentration here is distinct from custody-venue concentration above.</div>' +
            '</div>');
    },

    // ----- §7 Attestation snapshot -----
    _attestAsOf: function(fam) {
        var a = fam.attestation_snapshot;
        if (!a || !a.snapshot_at) return null;
        var d = new Date(a.snapshot_at.endsWith('Z') ? a.snapshot_at : a.snapshot_at + 'Z');
        // Format in UTC — the attestation snapshot date is canonical in UTC
        // (Apr 25 23:59Z); local-time formatting would roll it to Apr 26 east of GMT.
        return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    },

    _normalizedAttestationHtml: function(a) {
        var n = a.normalization;
        var e = CommonRenderer._escapeAttr;
        if (!n || n.schema_version !== 'ethena-monthly-normalization/1' ||
            n.snapshot_at !== a.snapshot_at || !Array.isArray(n.rows) || !n.rows.length) {
            return '<div class="panel"><div class="panel-title">Monthly documentary evidence — unavailable</div>' +
                '<p>Selected normalization is invalid or has a different snapshot. Current custody assurance remains unverified.</p></div>';
        }
        function number(value) {
            return (typeof value === 'number' || (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value))) &&
                Number.isFinite(Number(value)) ? Number(value) : null;
        }
        function money(value) {
            var v = number(value);
            return v === null ? 'Unavailable' : v.toLocaleString('en-US', {
                style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2
            });
        }
        function link(label, url) {
            return typeof url === 'string' && /^https:\/\//.test(url)
                ? '<a href="' + e(url) + '" target="_blank" rel="noopener noreferrer">' + e(label) + ' ↗</a>'
                : e(label);
        }
        var kinds = {custody:'Custody statement', loan_principal:'Loan principal',
            onchain_issuer_bucket:'Issuer onchain bucket', issuer_contract_bucket:'Issuer contract bucket',
            exchange_margin:'Exchange margin'};
        var rows = n.rows.map(function(r) {
            return '<tr><td>' + link(r.label, r.source_url) +
                '<div class="text-xs text-slate-500 dark:text-slate-300">' + e(kinds[r.kind] || r.kind) + '</div></td>' +
                '<td class="text-right font-mono" style="white-space:nowrap;font-size:12px">' +
                (r.unit === 'USD' ? money(r.amount) : 'Unavailable') + '</td></tr>';
        }).join('');
        var notes = n.rows.filter(function(r) { return r.caveat; }).map(function(r) {
            return '<li><strong>' + e(r.label) + ':</strong> ' + e(r.caveat) +
                (r.document_issued_at ? ' Document issued ' + e(r.document_issued_at) + '.' : '') + '</li>';
        }).join('');
        var security = (n.excluded_security || []).map(function(s) {
            var row = n.rows.find(function(r) { return r.id === s.secures; });
            var children = (s.custodian_subcomponents || []).map(function(c) {
                return e(c.label) + ' ' + money(c.amount);
            }).join(' + ');
            return '<li>' + e(row ? row.label : s.secures) + ': ' + money(s.amount) +
                ' pledged security, excluded from additive backing.' +
                (children ? ' Custody subletters: ' + children + ' = ' + money(s.subcomponents_sum) + '.' : '') + '</li>';
        }).join('');
        var c = n.ceffu_scope || {}, rec = n.reconciliation || {}, h = n.issuer_headline || {}, roster = n.roster || {};
        var exchange = number(c.exchange_account_usdt_equivalent);
        return '<div id="ethena-attestation-panel-inner" class="panel">' +
            '<div class="panel-title">Monthly custody, lending and margin</div>' +
            '<p class="text-sm">Historical snapshot <strong>' + e(n.snapshot_at) + '</strong>; published ' +
            e(n.published_at || 'unavailable') + '. Provider statements and issuer buckets are not current custody assurance.</p>' +
            '<div class="overflow-x-auto" style="overflow-x:auto"><table class="data-table" style="table-layout:auto"><thead><tr><th>Component / scope</th>' +
            '<th class="text-right" style="white-space:nowrap">Reported USD</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
            '<p class="text-sm mt-3">Document components plus rounded issuer buckets: <strong>' +
            money(rec.document_components_plus_issuer_buckets_usd) + '</strong>; issuer-rounded backing ' +
            money(rec.issuer_total_usd_rounded) + '. Difference (issuer minus components): <strong>' +
            money(rec.issuer_total_minus_components_usd) + '</strong>, unreconciled. This is not proof of missing funds or a difference explained entirely by rounding.</p>' +
            '<p class="text-sm">Issuer-stated historical coverage including Reserve Fund: ' +
            (number(h.coverage_including_reserve_pct) === null ? 'Unavailable' : e(h.coverage_including_reserve_pct) + '%') +
            '; independent authenticity, current ownership, encumbrance and liability coverage remain unverified.</p>' +
            '<details class="mt-3"><summary>Loan security, account scopes and source limitations</summary>' +
            '<ul class="text-sm mt-2">' + security + '</ul>' +
            '<p class="text-sm">Ceffu custody ' + money(c.custody_usd) + '; issuer summary ' +
            money(c.issuer_summary_usd_rounded) + '; exchange screenshots ' +
            (exchange === null ? 'Unavailable' : exchange.toLocaleString('en-US', {minimumFractionDigits:2, maximumFractionDigits:2}) + ' USDT-equivalent') +
            '. These are different scopes/currencies, not additive reserves or an assumed USD/USDT conversion.</p>' +
            '<p class="text-sm">Rounded issuer lines leave ' + money(rec.issuer_total_minus_lines_usd) +
            ' before the separate margin letter, and ' + money(rec.issuer_total_minus_lines_and_margin_usd) +
            ' after including it. Neither arithmetic view proves full reconciliation.</p>' +
            '<p class="text-sm">Historical disclosure: ' + e(roster.evm_count == null ? 'unknown' : roster.evm_count) +
            ' EVM + ' + e(Array.isArray(roster.solana) ? roster.solana.length : 'unknown') +
            ' Solana accounts. Disclosure is not independent current tracking, custody or ownership verification.</p>' +
            '<ul class="text-sm mt-2">' + notes + '</ul></details>' +
            '<p class="text-xs text-slate-500 dark:text-slate-300 mt-3">Source retrieved ' + e(n.retrieved_at || 'unavailable') +
            '; normalization ' + e(n.version || 'unavailable') + '. Observation clocks are not renewed by this page. ' +
            link('Issuer article', n.source_url) + '</p></div>';
    },

    _fillAttestation: function(fam) {
        var a = fam.attestation_snapshot;
        if (!a) { EthenaRenderer._set('ethena-attestation-panel', ''); return; }
        if (a.normalization) {
            EthenaRenderer._set('ethena-attestation-panel', EthenaRenderer._normalizedAttestationHtml(a));
            EthenaRenderer._set('ethena-dependency-clock-note',
                '<div class="panel text-sm"><strong>Earlier authored dependency rationale</strong>' +
                '<p>The rationale below retains its original evidence scope. Its allocation and tracking claims do not certify the ' +
                CommonRenderer._escapeAttr(a.snapshot_at) +
                ' roster or current composition. See the separately dated documentary evidence above; scores have not changed.</p></div>');
            return;
        }
        var embeddedAge = a.embedded_age_days != null ? a.embedded_age_days : a.age_days;
        var latestAge = a.latest_published_age_days;
        var stale = (embeddedAge != null && embeddedAge > ETHENA_THRESHOLDS.attestation_stale_days);
        var ageState = stale ? 'warn' : 'ok';
        var borderStyle = stale ? 'border-left:4px solid #f59e0b;' : '';
        var asOf = EthenaRenderer._attestAsOf(fam);

        var custodians = a.custodians || {};
        var custRows = Object.keys(custodians).map(function(k) {
            return '<tr><td class="font-medium">' + k + '</td><td class="text-right font-mono">' + CommonRenderer.formatCurrencyExact(custodians[k]) + '</td></tr>';
        }).join('');

        // ⚠️ THE TABLE WAS CUSTODY ONLY AND THE ATTESTATION IS NOT. September 2026
        // added an exchange-margin line (Ripple Prime FCM, CME/CDE) that the
        // producer deliberately keeps OUT of `custodians` so it cannot
        // double-count against the CEX hedge-margin bucket — and nothing here read
        // it, so the one line explaining the classification reached no reader.
        //
        // ⚠️ Rendered as its own labelled group, never appended to the custody
        // table: merging them would undo the separation the producer made on
        // purpose. The reconciliation line below is what makes the omission
        // visible — custody + Coinbase on-chain + mint/redeem + margin is the
        // attested total, and a reader who adds the table alone comes up short.
        var margins = a.margin_accounts || {};
        var marginNames = Object.keys(margins);
        var marginRows = marginNames.map(function(k) {
            return '<tr><td class="font-medium">' + k + '</td><td class="text-right font-mono">' +
                CommonRenderer.formatCurrencyExact(margins[k]) + '</td></tr>';
        }).join('');
        var marginTable = marginNames.length
            ? '<table class="data-table mt-3"><thead><tr><th>Exchange margin (not custody)</th>' +
              '<th class="text-right">Attested (USD)</th></tr></thead><tbody>' + marginRows + '</tbody></table>'
            : '';

        function sumOf(obj) {
            return Object.keys(obj || {}).reduce(function(t, k) {
                var v = obj[k];
                return t + (typeof v === 'number' ? v : 0);
            }, 0);
        }
        var reconHtml = '';
        if (a.total_backing_at_snapshot != null) {
            var parts = [];
            var custSum = sumOf(custodians);
            if (custSum) parts.push('custody ' + EthenaRenderer._money(custSum));
            if (a.coinbase_total_at_snapshot != null) parts.push('Coinbase on-chain ' + EthenaRenderer._money(a.coinbase_total_at_snapshot));
            if (a.mintredeem_at_snapshot != null) parts.push('mint/redeem ' + EthenaRenderer._money(a.mintredeem_at_snapshot));
            var marginSum = sumOf(margins);
            if (marginSum) parts.push('margin ' + EthenaRenderer._money(marginSum));
            // Rounded source inputs can contribute to a residual, but cannot
            // establish its cause. Keep even small differences unreconciled.
            var recon = custSum + (a.coinbase_total_at_snapshot || 0) + (a.mintredeem_at_snapshot || 0) + marginSum;
            var gap = a.total_backing_at_snapshot - recon;
            var gapPct = Math.abs(gap) / a.total_backing_at_snapshot * 100;
            reconHtml = '<div class="text-xs text-slate-500 mt-2">' +
                parts.join(' + ') + ' = ' + EthenaRenderer._money(recon) +
                ' against ' + EthenaRenderer._money(a.total_backing_at_snapshot) + ' attested total backing' +
                (gapPct >= 0.5
                    ? ' \u2014 <span class="text-amber-700">' + EthenaRenderer._money(Math.abs(gap)) +
                      ' unreconciled (' + gapPct.toFixed(1) + '%)</span>.'
                    : ' (difference ' + EthenaRenderer._money(Math.abs(gap)) +
                      '; rounded inputs may contribute, but the residual is not independently reconciled).') +
                '</div>';
        }

        EthenaRenderer._set('ethena-attestation-panel',
            '<div id="ethena-attestation-panel-inner" class="panel" style="' + borderStyle + '">' +
                '<div class="panel-title">Custodian Attestation <span class="text-xs font-normal text-slate-400">— anchors the off-chain custody slices</span></div>' +
                '<div class="flex flex-wrap items-center gap-2 mb-3">' +
                    EthenaRenderer._statusPill(a.month || 'Latest', 'neutral') +
                    EthenaRenderer._statusPill('Snapshot', 'neutral', asOf || '—') +
                    EthenaRenderer._statusPill(stale ? 'Historical snapshot — aged' : 'Historical snapshot', ageState, (embeddedAge != null ? Math.round(embeddedAge) + 'd old' : '')) +
                    (latestAge != null ? EthenaRenderer._statusPill('Latest published', 'neutral', Math.round(latestAge) + 'd ago') : '') +
                    '<span class="ml-auto text-xs text-slate-500">Coverage at snapshot: <span class="font-mono text-base font-bold text-green-600">' + (a.coverage_pct_with_rf != null ? a.coverage_pct_with_rf.toFixed(2) + '%' : '—') + '</span> <span class="text-slate-400">(incl. RF)</span></span>' +
                '</div>' +
                '<table class="data-table"><thead><tr><th>Custodian (off-chain)</th><th class="text-right">Attested (USD)</th></tr></thead>' +
                '<tbody>' + custRows + '</tbody></table>' +
                marginTable +
                reconHtml +
                '<div class="text-xs text-slate-500 mt-3">' +
                    'Supply at snapshot ' + EthenaRenderer._money(a.supply_usd) + '. Off-chain custody figures refresh monthly; on-chain slices above are live. ' +
                    (a.source_url ? '<a href="' + a.source_url + '" target="_blank" rel="noopener noreferrer" class="text-blue-500 hover:underline">Full attestation post ↗</a>' : '') +
                '</div>' +
            '</div>');
    },

    // ----- §8 Risk flags (family-sourced) -----
    _fillRiskFlags: function(fam) {
        var flags = (fam.risk_flags || []).filter(function(f) { return f.active !== false; });
        if (!flags.length) {
            EthenaRenderer._set('ethena-riskflags-panel',
                '<div class="panel"><div class="panel-title">Risk Flags</div><div class="text-green-600 text-sm font-medium">No active risk flags.</div></div>');
            return;
        }
        var sevMap = { warning: 'risk-warning', warn: 'risk-warning', critical: 'risk-critical', info: 'risk-info' };
        var rows = flags.map(function(f) {
            var cls = sevMap[f.severity] || 'risk-info';
            return '<div class="risk-flag ' + cls + '">' + (f.message || f.id || 'flag') + '</div>';
        }).join('');
        EthenaRenderer._set('ethena-riskflags-panel',
            '<div class="panel"><div class="panel-title">Risk Flags <span class="text-xs font-normal text-slate-400">— ' + flags.length + ' active</span></div>' + rows + '</div>');
    },

    // ----- §9 Family panel -----
    _fillFamily: function(fam, currentSlug) {
        var s = fam.summary || {};
        function card(slug, name, lines) {
            var hi = (slug === currentSlug) ? 'border-blue-400 ring-1 ring-blue-200' : '';
            return '<a href="?asset=' + slug + '" class="summary-card block hover:shadow-sm transition-shadow ' + hi + '">' +
                '<div class="text-xs text-slate-400 uppercase font-medium">' + name + '</div>' + lines + '</a>';
        }
        var usdeCard = card('usde', 'USDe',
            '<div class="text-base font-bold text-slate-800 mt-1">' + (fam.source_metadata && fam.source_metadata.canonical_supply ? EthenaRenderer._tokenAmount(s.usde_supply_usd, 'USDe') : (s.usde_supply_usd==null ? 'Unavailable' : EthenaRenderer._money(s.usde_supply_usd))) + ' supply</div>' +
            '<div class="text-xs text-slate-500">Coverage ' + (s.coverage_ratio_with_reserve_fund != null ? (s.coverage_ratio_with_reserve_fund * 100).toFixed(2) + '%' : 'Unavailable') + ' incl. RF · $' + (s.usde_price != null ? s.usde_price.toFixed(4) : '—') + '</div>');
        var susdeCard = card('susde', 'sUSDe',
            '<div class="text-base font-bold text-slate-800 mt-1">' + (s.usde_staked_usde != null ? EthenaRenderer._tokenAmount(s.usde_staked_usde, 'USDe') : EthenaRenderer._money(s.usde_staked_usd)) + ' staked</div>' +
            '<div class="text-xs text-slate-500">' + (s.susde_supply_shares != null ? (s.susde_supply_shares / 1e6).toFixed(1) + 'M shares' : '—') + ' · $' + (s.susde_price != null ? s.susde_price.toFixed(4) : '—') + '</div>');

        EthenaRenderer._set('ethena-family-panel',
            '<div class="panel">' +
                '<div class="panel-title">Ethena Family — USDe + sUSDe</div>' +
                '<div class="grid grid-cols-1 md:grid-cols-2 gap-3 mb-4">' + usdeCard + susdeCard + '</div>' +
                '<div class="text-sm font-semibold text-slate-700 mb-2">Supply trend (90d)</div>' +
                '<div class="chart-container" style="height:240px;position:relative;"><canvas id="ethena-family-trend"></canvas></div>' +
                '<div class="text-xs text-slate-400 mt-2">USDe is the synthetic dollar; sUSDe is its staking vault. Both draw on the same reserve pool shown in Custody above — the figures are not additive.</div>' +
            '</div>');
    },

    _loadFamilyTrendChart: function() {
        var nocache = Math.floor(Date.now() / 60000);
        Promise.all([
            fetch('data/usde_backing_history.json?nocache=' + nocache).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; }),
            fetch('data/susde_backing_history.json?nocache=' + nocache).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; })
        ]).then(function(res) {
            var ctx = document.getElementById('ethena-family-trend');
            if (!ctx || typeof Chart === 'undefined') return;
            var usde = res[0] ? EthenaRenderer._historySeriesWithBreaks(res[0], 'total_backing') : [];
            var susde = res[1] ? EthenaRenderer._historySeriesWithBreaks(res[1], 'total_assets_usde') : [];
            if (usde.length < 2 && susde.length < 2) { ctx.parentElement.innerHTML = '<div class="text-xs text-slate-400 italic">Trend data unavailable.</div>'; return; }

            var datasets = [];
            if (usde.length) datasets.push({
                label: 'USDe backing', data: usde, spanGaps: false,
                borderColor: '#3b82f6', backgroundColor: 'rgba(59,130,246,0.08)', fill: false, tension: 0.25, pointRadius: 0, borderWidth: 2
            });
            if (susde.length) datasets.push({
                label: 'sUSDe assets (USDe staked)', data: susde, spanGaps: false, yAxisID: 'yUSDe',
                borderColor: '#22c55e', backgroundColor: 'rgba(34,197,94,0.08)', fill: false, tension: 0.25, pointRadius: 0, borderWidth: 2
            });

            if (window._ethenaFamilyTrend) window._ethenaFamilyTrend.destroy();
            window._ethenaFamilyTrend = new Chart(ctx, {
                type: 'line',
                data: { datasets: datasets },
                options: {
                    responsive: true, maintainAspectRatio: false,
                    scales: {
                        x: { type: 'time', time: { unit: 'day', displayFormats: { day: 'MMM d' } }, grid: { display: false }, ticks: { maxTicksLimit: 8, font: { size: 11 } } },
                        y: { grid: { color: '#f1f5f9' }, ticks: { font: { size: 11 }, callback: function(v) { return '$' + (v / 1e9).toFixed(1) + 'B'; } } },
                        yUSDe: { position: 'right', grid: { drawOnChartArea: false }, ticks: { font: { size: 11 }, callback: function(v) { return (v / 1e9).toFixed(1) + 'B USDe'; } } }
                    },
                    plugins: { legend: { display: true, position: 'top', labels: { boxWidth: 12, font: { size: 11 } } },
                        tooltip: { callbacks: { label: function(c) { return c.dataset.label + ': ' + (c.dataset.yAxisID === 'yUSDe' ? EthenaRenderer._tokenAmount(c.parsed.y, 'USDe') : EthenaRenderer._money(c.parsed.y)); } } } },
                    interaction: { intersect: false, mode: 'index' }
                }
            });
        }).catch(function() {});
    }
};
