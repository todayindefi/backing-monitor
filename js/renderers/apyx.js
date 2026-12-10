/**
 * Apyx renderer — apxUSD (non-yield) + apyUSD (ERC-4626 wrapper).
 *
 * Single renderer registered for both slugs; the two products share the
 * same Accountable proof-of-solvency feed, the same bridge admin, and the
 * same governance topology. Asset-specific divergence lives in:
 *   - asset_specific.type ('apxusd' | 'apyusd')
 *   - _renderHeadlineCard (different headline metrics)
 *   - _renderYieldTrajectory + _renderUnlockQueue (apyUSD only)
 *   - _renderLiquidity (different quote pairs)
 *   - _renderMultiChainBridge (different conservation invariants, rate limits)
 *
 * Data sources:
 *   - data/apxusd_backing.json + data/apxusd_backing_history.json
 *   - data/apyusd_backing.json + data/apyusd_backing_history.json
 *   - data/apyx_family.json   (async-loaded for the cross-asset family panel)
 *
 * Modeled on js/renderers/syrupusdc.js — same vault-share frame, same
 * Trust Stack pattern, same _suppressCommonPanels approach.
 */

var APYX_BRIDGE_INFO = {
    ccip_version: '1.6.1',
    architecture: 'LockRelease (Ethereum) + BurnMint (Base)',
    router_canonical_eth: '0x80226fc0Ee2b096224EeAc085Bb9a8cba1146f7D',
    rmn_canonical_eth: '0x411dE17f12D1A34ecC7F45f49844626267c75e81'
};

var APYX_AUDITS = {
    primary_audits: 'Quantstamp + Zellic + Certora (formal verification)',
    bug_bounty: 'none disclosed',
    total_audits: 3
};

var ACCOUNTABLE_INFO = {
    enclave_key: '0x5fd592cD004F9089ee56356BD5a46Fa0E62eAf7f',
    parent: 'Accountable (accountable.capital)',
    type: 'AWS Nitro Enclave (TEE)'
};

var APYX_RESERVES_COLORS = {
    'Cash & Equivalents': '#3b82f6',
    'STRC':               '#f59e0b',
    'Protocol Owned Liquidity': '#10b981',
    'Inventory':          '#cbd5e1',
    'SATA':               '#a855f7',
    'Other':              '#94a3b8'
};

var APYX_RESERVES_ISSUER = {
    'Cash & Equivalents': '(unitemized)',
    'STRC':               'Strategy (MSTR)',
    'Protocol Owned Liquidity': 'Apyx (reflexive)',
    'Inventory':          'net-zero',
    'SATA':               'Other DAT',
    'Other':              '—'
};

var ApyxRenderer = {

    // ============================================================
    // helpers
    // ============================================================
    _isApyx: function(t) { return t === 'apxusd' || t === 'apyusd'; },

    _truncAddr: function(addr) {
        if (!addr) return '-';
        return addr.slice(0, 6) + '...' + addr.slice(-4);
    },

    _explorerLink: function(addr, chain) {
        if (!addr) return '';
        var base = (chain === 'base') ?
            'https://basescan.org/address/' :
            'https://etherscan.io/address/';
        return '<a href="' + base + addr + '" target="_blank" rel="noopener noreferrer" ' +
            'class="text-blue-500 hover:underline text-xs" title="' + addr + '">↗</a>';
    },

    _addrCell: function(addr, chain) {
        if (!addr) return '<span class="text-slate-400">-</span>';
        return '<span class="font-mono text-xs" title="' + addr + '">' +
            ApyxRenderer._truncAddr(addr) +
            '</span> ' + ApyxRenderer._explorerLink(addr, chain);
    },

    // Three-state colored dot — uses inline span so it works without
    // additional CSS classes beyond what Tailwind already ships.
    _statusDot: function(state) {
        var color;
        if (state === 'ok')       color = '#22c55e';   // green
        else if (state === 'warn') color = '#f59e0b';  // amber
        else if (state === 'critical') color = '#ef4444'; // red
        else color = '#94a3b8';                        // slate (neutral)
        return '<span class="inline-block w-2 h-2 rounded-full align-middle" ' +
            'style="background:' + color + '"></span>';
    },

    _statusPill: function(label, state, extra) {
        var bg, fg;
        if (state === 'ok')        { bg = 'bg-green-100'; fg = 'text-green-800'; }
        else if (state === 'warn') { bg = 'bg-amber-100'; fg = 'text-amber-800'; }
        else if (state === 'critical') { bg = 'bg-red-100'; fg = 'text-red-800'; }
        else                       { bg = 'bg-slate-100'; fg = 'text-slate-700'; }
        return '<span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium ' + bg + ' ' + fg + '">' +
            ApyxRenderer._statusDot(state) +
            '<span>' + label + (extra ? ' <span class="font-mono">' + extra + '</span>' : '') + '</span>' +
        '</span>';
    },

    _provenancePill: function(kind) {
        var cfg = {
            tee: {
                label: 'TEE-attested (MTM)',
                cls: 'bg-blue-50 text-blue-700 border-blue-200',
                title: 'Accountable TEE proof-of-solvency feed. Values are mark-to-market per Accountable NAV docs; per-instrument pricing rules are not disclosed in the public feed.'
            },
            cpa: {
                label: 'CPA-attested',
                cls: 'bg-violet-50 text-violet-700 border-violet-200',
                title: 'Wolf & Company monthly AICPA examination.'
            },
            onchain: {
                label: 'On-chain',
                cls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
                title: 'Read directly from contract state by the analyzer.'
            }
        }[kind];
        if (!cfg) return '';
        return '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-medium border ' + cfg.cls + ' cursor-help" title="' + cfg.title + '">' + cfg.label + '</span>';
    },

    // R13: inject an id into the outermost <div class="panel"> of a
    // rendered panel so the anchor nav can jump-link to it. Idempotent —
    // if the html doesn't lead with <div class="panel">, it's returned
    // unchanged (e.g. the family-panel placeholder, which is a bare div).
    _anchor: function(id, html) {
        if (!html || typeof html !== 'string') return html;
        return html.replace(/^(<div class="panel")/, '<div id="' + id + '" class="panel"');
    },

    // Amber trust banner injected above the CR History chart. Pairs with the
    // tidresearch report disclaimer so a reader who jumps between dashboard
    // and report sees the same caveats with the same framing. Apyx-only —
    // other dashboards short-circuit. Idempotent — the #apyx-trust-disclaimer
    // id guard means re-renders (5-minute auto-refresh, anchor-nav clicks)
    // don't stack copies.
    _renderTrustDisclaimer: function(slug, specific) {
        if (!ApyxRenderer._isApyx(slug)) return;
        var chartPanel = document.getElementById('chart-panel');
        if (!chartPanel || !chartPanel.parentNode) return;
        if (document.getElementById('apyx-trust-disclaimer')) return;

        var banner = document.createElement('div');
        banner.id = 'apyx-trust-disclaimer';
        banner.className = 'risk-flag risk-warning mb-4';
        banner.innerHTML =
            '<strong>Trust posture — read before acting:</strong> ' +
            'apxUSD is issuer-push — every token was minted by an Apyx team transaction with ' +
            'no atomic USDC settlement at the mint moment; backing depends on Apyx selling ' +
            'inventory and routing USDC through a Kraken off-ramp to its Alpaca brokerage ' +
            'off-chain, not on a per-mint on-chain invariant. ' +
            'Solvency is published via Accountable\'s real-time TEE-attested proof-of-solvency ' +
            'feed — not on-chain proof-of-reserves and not a PCAOB-firm audit. ' +
            'Cash composition is not itemized, and the bridge-admin Safe (' + ApyxRenderer._maintainerThreshold(specific) + ') can re-configure ' +
            'rate limits, chain peers, and RMN with no timelock. Treat panels below as analyst ' +
            'inference over the public attestation and on-chain state; the full report ' +
            '(link in header) carries the sourcing and limitations.';
        chartPanel.parentNode.insertBefore(banner, chartPanel);
    },

    _chainBadge: function(chain) {
        var label = chain.charAt(0).toUpperCase() + chain.slice(1);
        var cls = (chain === 'base') ? 'bg-blue-50 text-blue-700' : 'bg-slate-100 text-slate-700';
        return '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ' + cls + '">' + label + '</span>';
    },

    // "3m 34s ago" / "1h 04m ago" — used for the attestation-age pill.
    _formatAge: function(seconds) {
        if (seconds == null) return '—';
        var s = Math.max(0, Math.floor(seconds));
        if (s < 60) return s + 's ago';
        if (s < 3600) {
            var m = Math.floor(s / 60);
            var r = s - m * 60;
            return m + 'm ' + (r < 10 ? '0' + r : r) + 's ago';
        }
        if (s < 86400) {
            var h = Math.floor(s / 3600);
            var m2 = Math.floor((s - h * 3600) / 60);
            return h + 'h ' + (m2 < 10 ? '0' + m2 : m2) + 'm ago';
        }
        var d = Math.floor(s / 86400);
        return d + (d === 1 ? ' day ago' : ' days ago');
    },

    _formatToken: function(num, decimals) {
        if (num === null || num === undefined) return '-';
        decimals = decimals !== undefined ? decimals : 2;
        return num.toLocaleString('en-US', { maximumFractionDigits: decimals, minimumFractionDigits: decimals });
    },

    _formatShares: function(num) {
        if (num == null) return '-';
        if (Math.abs(num) >= 1e6) return (num / 1e6).toFixed(2) + 'M shares';
        if (Math.abs(num) >= 1e3) return (num / 1e3).toFixed(2) + 'K shares';
        return num.toFixed(0) + ' shares';
    },

    // ⚠️ The 18 here is an ASSUMPTION, and the feed does not let us check it.
    //
    // Every caller omits `decimals`, so all five scaling sites silently use 18.
    // That is correct for apxUSD today — supply_eth_raw scales to ~312M and
    // rate_limit_outbound_capacity_raw to a round 5,000,000, which only works at
    // 18 — but none of the *_raw fields ship a sibling `decimals`, so nothing
    // verifies it and nothing would notice if a value arrived from a 6-decimal
    // token. A wrong scale produces a well-formed, plausible, wrong number.
    //
    // riskAnalyst hit this exact failure reading USDat on-chain: dividing by 1e18
    // on a 6-decimal token returned "totalSupply 0.00" — a phantom total collapse
    // on the asset where a real collapse was being investigated. They caught it
    // because 0.00 was implausible, not because they checked decimals. An
    // off-by-1e2 would simply have become the number.
    //
    // So: prefer a declared value, fall back explicitly, and make the fallback a
    // named constant rather than a `||` nobody reads. The durable fix is the
    // producer publishing decimals beside each *_raw field; raised there.
    RAW_DECIMALS_ASSUMED: 18,

    _rawToTokens: function(raw, decimals) {
        if (raw == null) return null;
        var d = (typeof decimals === 'number') ? decimals : ApyxRenderer.RAW_DECIMALS_ASSUMED;
        // Large integers may arrive as Number from JSON; we still divide as
        // floats. Precision is more than enough for display rounding.
        return Number(raw) / Math.pow(10, d);
    },

    _attestationFreshness: function(ageSeconds) {
        if (ageSeconds == null) return 'critical';
        if (ageSeconds <= 1800) return 'ok';       // <=30m
        if (ageSeconds <= 14400) return 'warn';     // <=4h
        return 'critical';
    },

    _escapeText: function(value) {
        return String(value).replace(/[&<>"']/g, function(c) {
            return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c];
        });
    },

    _maintainerThreshold: function(specific) {
        var g = (specific || {}).governance || {};
        return /^(\d+)-of-(\d+)$/.test(g.maintainer_threshold || '') ? g.maintainer_threshold : 'threshold unavailable';
    },

    // A successful fetch or newly generated payload cannot reset the source clock.
    _attestationAge: function(ba, now) {
        var timestamp = Date.parse(ba.attestation_timestamp);
        return Number.isFinite(timestamp) ? Math.max(0, ((now == null ? Date.now() : now) - timestamp) / 1000) : null;
    },

    _renderRatioBasis: function(ba, slug) {
        var reserves = ba.total_reserves_usd, supply = ba.total_supply_usd;
        var inventory = ba.inventory_usd, pol = ba.pol_usd;
        var valid = [reserves, supply, inventory, pol].every(function(v) { return typeof v === 'number' && Number.isFinite(v); });
        if (!valid || supply <= 0 || supply - inventory - pol <= 0) {
            return '<div class="risk-flag risk-warning">Ratio reconciliation unavailable: reserve, supply or netting operands are missing or invalid.</div>';
        }
        var gross = reserves / supply * 100;
        var netted = (reserves - inventory) / (supply - inventory) * 100;
        var publishedBasis = (reserves - inventory - pol) / (supply - inventory - pol) * 100;
        var residual = typeof ba.collateralization_pct === 'number' ? ba.collateralization_pct - publishedBasis : null;
        return '<div class="risk-flag risk-info mt-3" id="apyx-ratio-basis">' +
            '<strong>Collateralization basis:</strong> Inventory is removed from both sides: ' +
            '(reserves − inventory) / (supply − inventory) = <strong>' + netted.toFixed(4) + '%</strong>. ' +
            'Gross reserves / gross supply = <strong>' + gross.toFixed(4) + '%</strong>. ' +
            'Netted denominator: ' + CommonRenderer.formatCurrencyExact(supply - inventory) + '. ' +
            'After also removing protocol-owned liquidity, the same-issuer arithmetic gives <strong>' + publishedBasis.toFixed(4) +
            '%</strong>. This is arithmetic from the same issuer inputs, not independent reserve or custody verification. Reserve marks do not establish available cash. ' +
            (residual == null ? 'Attested ratio unavailable.' : 'Attested minus reconstructed ratio: ' + residual.toFixed(5) + ' percentage points' + (Math.abs(residual) > 0.01 ? ' — source disagreement unresolved.' : '.')) +
            (slug === 'apyusd' ? ' The wrapper’s 100% share-accounting ratio is definitional, not independent solvency evidence; reserve coverage inherits apxUSD.' : '') +
            '</div>';
    },

    _slippageState: function(pct) {
        if (pct == null) return 'critical';
        if (pct < 0.5) return 'ok';
        if (pct < 2.0) return 'warn';
        return 'critical';
    },

    // Peg / NAV-spread helpers — canonical implementations live in CommonRenderer
    // (shared with the OUSD renderer). These pass-throughs preserve the existing
    // ApyxRenderer._peg* call sites.
    // R4: apyUSD trades a steady ~−40 bp structural cooldown discount per
    // assets/apyusd.md and the alerter's exclude-band policy. Widen the
    // healthy band to ±50 bps (vs ±25 bps for apxUSD's true peg) so the
    // visual matches the alerter — otherwise the operating norm renders
    // as amber Watch every snapshot.
    _pegStatusClass: function(pctValue, slug) {
        if (slug === 'apyusd') {
            if (pctValue == null) return 'unknown';
            var abs = Math.abs(pctValue);
            if (abs < 0.50) return 'ok';
            if (abs < 1.00) return 'warn';
            return 'critical';
        }
        return CommonRenderer.pegStatusClass(pctValue);
    },
    _pegStatusLabel: function(state) { return CommonRenderer.pegStatusLabel(state); },
    _pegPctText: function(pct, decimals) { return CommonRenderer.pegPctText(pct, decimals); },
    _pegPctClass: function(state) { return CommonRenderer.pegPctClass(state); },

    // ============================================================
    // pre-render — runs before common renderer paints summary cards.
    // ============================================================
    // The apxUSD/apyUSD summary blocks don't carry collateral_ratio_alt or
    // backing_breakdown (the analyzer leaves them out — neither concept
    // maps cleanly onto a vault-share + reserve-attestation product). We
    // synthesize minimal values here so common.js doesn't crash, then the
    // per-asset panels below carry the rich view.
    preRender: function(data) {
        var specific = data.asset_specific || {};
        if (!ApyxRenderer._isApyx(specific.type)) return;
        var s = data.summary;
        if (!s) return;

        // Synthesize collateral_ratio_alt — common renderSummaryCards reads
        // .label unconditionally, so the field must exist. We immediately
        // hide the card via card_overrides; the rich version lives in §1
        // Headline below (capture ratio / buffer over par).
        var altLabel = (specific.type === 'apxusd') ? '_apyxAltBuffer' : '_apyxAltCapture';
        if (!s.collateral_ratio_alt) {
            s.collateral_ratio_alt = { label: altLabel, value: 0, is_currency: false };
        }
        specific.card_overrides = specific.card_overrides || {};
        specific.card_overrides[altLabel] = { hidden: true };

        // Surplus / Deficit is structurally 0 for apyUSD (ERC-4626 wrapper)
        // and already prominent in the §1 Headline card for apxUSD — hide
        // the duplicated common card on both pages.
        specific.card_overrides['Surplus / Deficit'] = { hidden: true };

        // Add a NAV card for apyUSD so the common top-strip immediately
        // surfaces share-price (1 share = N apxUSD).
        if (specific.type === 'apyusd') {
            specific.extra_summary_cards = specific.extra_summary_cards || [];
            var vs = specific.vault_state || {};
            var nav = (vs.nav != null) ? vs.nav : s.nav;
            specific.extra_summary_cards.push({
                label: 'NAV per share',
                value: (nav != null) ? nav.toFixed(4) : '-',
                subtext: 'apxUSD per share'
            });
        }

        // Empty backing_breakdown — common.renderBreakdownTable iterates
        // this array and would NPE without it. The actual reserve breakdown
        // lives in §2 Backing Attestation as a custom donut + table.
        if (!Array.isArray(data.backing_breakdown)) {
            data.backing_breakdown = [];
        }

        // Mirror syrupusdc: collateral_ratio is already on summary and
        // common will color it green/red against 100 — fine as-is.

        // R1: tighten CR chart for the actual asset shape. common.js defaults
        // to Y=[80,150]% with a 130% "healthy" line — calibrated for
        // over-collateralized lending. For Apyx, the meaningful range is
        // much tighter, par (100%) is the floor not a critical threshold,
        // and the 130% line is irrelevant. app.js reads these fields off
        // asset_specific when present.
        if (specific.type === 'apxusd') {
            specific.chart_y_min = 99;
            specific.chart_y_max = 103;
            specific.chart_bands = {
                // ⚠ display_only: these bands keep the CR chart legible; they are not a
                // rating scale. backingRating honours chart_bands as an override and
                // preRender runs first, so without this flag a drawing decision silently
                // becomes a scoring one — a shading boundary makes a poor rating boundary.
                display_only: true,
                critical: [0, 99.5],
                thin: [99.5, 100],
                amber: [100, 100.5],
                healthy: [100.5, 200],
                min_line: 100,
                max_line: null
            };
        } else if (specific.type === 'apyusd') {
            specific.chart_y_min = 99;
            specific.chart_y_max = 101;
            specific.chart_bands = {
                // ⚠ display_only: these bands keep the CR chart legible; they are not a
                // rating scale. backingRating honours chart_bands as an override and
                // preRender runs first, so without this flag a drawing decision silently
                // becomes a scoring one — a shading boundary makes a poor rating boundary.
                display_only: true,
                critical: [0, 99],
                thin: [99, 99.9],
                amber: [99.9, 100.1],
                healthy: [100.1, 200],
                min_line: 100,
                max_line: null
            };
        }
    },

    // ============================================================
    // entry point
    // ============================================================
    render: function(data) {
        var container = document.getElementById('asset-specific-panels');
        if (!container) return;
        var specific = data.asset_specific || {};
        if (!ApyxRenderer._isApyx(specific.type)) return;

        ApyxRenderer._suppressCommonPanels(data);

        var slug = data.asset_slug;
        var s = data.summary;
        var html = '';

        // Top-of-page trust banner — mirrors the framing on the tidresearch
        // report so a reader who jumps between dashboard and report sees the
        // same language. Apyx-only; idempotent.
        ApyxRenderer._renderTrustDisclaimer(slug, specific);

        // R1: apyUSD CR is ~100% by ERC-4626 construction — annotate the
        // chart so visible rounding-level drift isn't misread as volatility.
        if (slug === 'apyusd') {
            var chartPanel = document.getElementById('chart-panel');
            if (chartPanel && !chartPanel.querySelector('.cr-note-apyusd')) {
                var note = document.createElement('p');
                note.className = 'cr-note-apyusd text-xs text-slate-500 mt-2 italic';
                note.textContent = 'CR is ~100% by ERC-4626 construction; visible drift is rounding-level. ' +
                                   'See Liquidity panel below for the price-vs-NAV chart that actually matters.';
                chartPanel.appendChild(note);
            }
        }

        var anc = ApyxRenderer._anchor;

        // Build each panel's HTML once, then route to the matching 5-axis section
        // slot when the common layer is in 5-axis mode (apxUSD/apyUSD carry the
        // Layer-1 blocks). Mapping (handoff Part 3):
        //   Backing      ← headline · attestation · stress · yield
        //   Liquidity    ← DEX pools / slippage (liquidity) · bridge · unlock
        //   Issuer       ← Trust Stack (admin Safes / AccessManager / bridge posture)
        //   Dependencies ← family panel · external watch (STRC/MSTR)
        // The §STRCx reserve exposure surfaces as the common Dependencies→upstream
        // STRCx card. The family placeholder + all chart canvases keep their ids,
        // so the post-render async loaders below are unaffected by the relocation.
        var familyPlaceholder = '<div id="apyx-family-panel"></div>';
        var pHeadline    = anc('panel-headline',    ApyxRenderer._renderHeadlineCard(specific, s, slug));
        var pAttestation = anc('panel-attestation', ApyxRenderer._renderBackingAttestation(specific, slug));
        var pStress      = anc('panel-stress',      ApyxRenderer._renderStressLens(specific, slug));
        var pWatch       = anc('panel-watch',       ApyxRenderer._renderExternalWatch(specific, slug));
        var pYield = '', pUnlock = '';
        if (slug === 'apyusd') {
            pYield  = anc('panel-yield',  ApyxRenderer._renderYieldTrajectory(specific, s));
            pUnlock = anc('panel-unlock', ApyxRenderer._renderUnlockQueue(specific));
        }
        var pLiquidity = anc('panel-liquidity', ApyxRenderer._renderLiquidity(specific, s, slug));
        var rung = ((((data.liquidity || {}).exit_mark || {}).quotes || {})['100000']) || {};
        var sizing = rung.sizing_reference || {};
        var amountIn = Number(rung.amount_in_raw) / Math.pow(10, rung.input_decimals);
        var amountOut = Number(rung.amount_out_raw) / Math.pow(10, rung.output_decimals);
        if (sizing.basis === 'market' && sizing.input_reference_currency === 'USD' &&
            sizing.nominal_size_usd === 100000 && Number.isFinite(sizing.input_reference_value) &&
            Number.isFinite(amountIn) && amountIn > 0 && Number.isFinite(amountOut) &&
            String(rung.token_out).toLowerCase() === '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' &&
            Number.isFinite(Date.parse(rung.received_at))) {
            pLiquidity += '<div class="panel"><div class="panel-title">Ethereum secondary quote basis</div>' +
                '<p>At ' + new Date(rung.received_at).toISOString() + ', $100,000 sized at a market reference of $' +
                sizing.input_reference_value.toFixed(6) + ' returned ' +
                amountOut.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2}) +
                ' USDC, or ' + (amountOut / amountIn).toFixed(4) +
                ' USDC per input token before gas. Indicative quote. Primary settlement remains separately qualified.</p></div>';
        }
        var datedReview = '<div class="panel" id="apyx-dated-review"><div class="panel-title">November 26 reviewed snapshot</div>' +
            (slug === 'apyusd' ?
                '<p>06:46 UTC export. Standard vault: 88.727m shares, 129.940m apxUSD and 1.464489 apxUSD per share. The standard request-to-claim cooldown was 20 days.</p>' +
                '<p>Separate flexible receipt, Ethereum block 26,497,662: 15.862m apxUSD held against matching face liabilities, 15.733m net at the reported fee, and 194 of 213 receipts time-eligible. The 06:45:23 UTC block clock follows the 06:45:02.188925 UTC recorded observation by 20.811 seconds. Clock reconciliation, claim execution and issuer cash settlement remain open.</p>' +
                '<p>04:31 UTC indicative market-sized quote: $100,000 at $1.403184 returned 99,424.90 USDC, or about 1.3951 USDC per share before gas.</p>' :
                '<p>06:44:42 UTC Accountable marks in the 06:46 UTC export. Gross reserves / supply: $256.574m / $258.572m = 99.2272%. Inventory only removed: $192.694m / $194.692m = 98.9737%. Inventory and protocol-owned liquidity removed: $122.134m / $124.132m = 98.3903%. These marks leave available cash unverified.</p>' +
                '<p>04:31 UTC indicative market-sized quote: $100,000 at $0.973738 returned 99,593.85 USDC, or about 0.9698 USDC per token before gas. Primary redemption funding remains unverified.</p>') +
            '<p class="text-xs text-slate-500">This dated review has its own evidence clocks. Rolling dashboard feeds retain their separately displayed observations.</p></div>';
        var pBridge    = anc('panel-bridge',    ApyxRenderer._renderMultiChainBridge(specific, slug));
        var pTrust     = anc('panel-trust',     ApyxRenderer._renderTrustStack(specific));

        var axisMode = (typeof CommonRenderer !== 'undefined' &&
                        CommonRenderer.hasAxisBlocks && CommonRenderer.hasAxisBlocks(data) &&
                        document.getElementById('backing-extra-panels'));

        if (axisMode) {
            var setSlot = function(id, markup) {
                var el = document.getElementById(id);
                if (el) el.innerHTML = markup;
            };
            setSlot('backing-extra-panels',      datedReview + pHeadline + pAttestation + pStress + pYield);
            setSlot('liquidity-extra-panels',    pLiquidity + pBridge + pUnlock);
            var share = slug === 'apyusd';
            setSlot('issuer-extra-panels', pTrust +
                '<div class="panel"><div class="panel-title">November 26 issuer evidence review</div>' +
                '<p>Wolf &amp; Company’s November 10 examination covers specified Preference Foundation asset assertions dated October 28 and 31. ' +
                (share ? 'Receipt liabilities, legal priority and executable proceeds remain unverified by the examination. Standard cooldown claims and flexible receipts have separate terms.' :
                    'The examination covers preferred securities, STRCx and derivatives. STRCx uses the underlying STRC closing price. Token liabilities, derivative recourse, holder priority and executable cash remain unverified by the examination.') +
                '</p><p><a href="https://docs.apyx.fi/collateral-and-custody/third-party-attestation">Apyx assurance</a></p></div>');
            var controlSlot = document.getElementById('contract-extra-panels');
            if (controlSlot) controlSlot.insertAdjacentHTML('beforeend',
                '<div class="panel"><div class="panel-title">November 26 documentary control review</div><p>' +
                (share ? 'Zellic’s historical scope includes ApyUSD and UnlockToken. Quantstamp and Halborn reviews are separately scoped. Exact audit and fix correspondence for the flexible receipt remains unverified.' :
                    'Zellic’s historical scope includes ApxUSD, MinterV0 and selected freeze and role components. Apyx lists Certora and Halborn reviews. Exact installed fix ancestry remains unverified.') +
                ' Build-matched tests and proof receipts and current bounty scope remain unverified. November 2 authority observations retain their own dates.</p></div>');
            setSlot('dependencies-extra-panels', familyPlaceholder + pWatch);
            container.innerHTML = '';  // bottom dump unused in 5-axis mode
        } else {
            // Legacy single-column dump (kept for any non-5-axis context).
            html += pHeadline + familyPlaceholder + pAttestation + pStress + pWatch +
                    pYield + pUnlock + pLiquidity + pBridge + pTrust;
            container.innerHTML = html;
        }

        // R13/R14: populate sticky nav + companion-asset header link.
        ApyxRenderer._setupAnchorNav(slug);
        ApyxRenderer._setupCompanionLink(slug);

        // Post-render chart renders — DOM nodes must exist first.
        // Exit cost / slippage is owned by the common Liquidity section's
        // exit_mark ladder; apxUSD peg history is owned by the
        // common Peg section. Both bespoke par-basis charts were removed, so
        // their loaders (apyx-slippage-chart, apyx-peg-history) are no longer
        // invoked here.
        ApyxRenderer._renderReservesDonut(specific, slug);
        ApyxRenderer._renderAttestationTimeline(specific, slug);
        if (slug === 'apyusd') {
            ApyxRenderer._loadMarketPriceTrajectory(slug);
            ApyxRenderer._loadMarketDiscountChart(slug);
        }
        ApyxRenderer._loadStressLensStrcAnchor();
        ApyxRenderer._loadFamilyPanel(slug);
        ApyxRenderer._loadWolfSection();
    },

    _suppressCommonPanels: function(data) {
        // R2: drop the top summary-card strip. The §1 Headline card below
        // already carries Supply / Backing / Collateralization / Status with
        // richer context (chain pills, asset tagline, status pill, NAV for
        // apyUSD). The top strip is pure duplication.
        // 5-axis mode: #summary-cards is now the 5-card risk band (rendered by
        // CommonRenderer.renderAxisBand) — keep it; only the legacy CR strip is
        // the duplication we suppress.
        var axisMode = (typeof CommonRenderer !== 'undefined' &&
                        CommonRenderer.hasAxisBlocks && CommonRenderer.hasAxisBlocks(data));
        var summaryCards = document.getElementById('summary-cards');
        if (summaryCards && !axisMode) summaryCards.style.display = 'none';

        // §2 Backing Attestation supplies a custom reserves donut + table —
        // hide the default breakdown panel and the default pie panel.
        var bd = document.getElementById('breakdown-table');
        if (bd) {
            var p = bd.closest('.panel');
            if (p) p.style.display = 'none';
        }
        var pie = document.getElementById('pie-chart');
        if (pie) {
            var p2 = pie.closest('.panel');
            if (p2) p2.style.display = 'none';
        }

        // R3: hide Risk Flags panel when only the "No risk flags" placeholder
        // would render. Structural caveats are surfaced in Trust Stack +
        // Backing Attestation; a green "No risk flags" pill here misleads.
        // When real exception flags fire, keep the panel and stretch it.
        var hasRealFlags = data && Array.isArray(data.risk_flags) && data.risk_flags.length > 0;
        var risk = document.getElementById('risk-flags');
        if (risk) {
            var riskPanel = risk.closest('.panel');
            if (riskPanel) {
                if (!hasRealFlags) {
                    riskPanel.style.display = 'none';
                } else {
                    var wrapper = riskPanel.parentElement;
                    if (wrapper && !wrapper.classList.contains('lg:col-span-3')) {
                        wrapper.classList.add('lg:col-span-3');
                    }
                }
            }
        }
    },

    // R13: build and reveal the sticky anchor nav. Per-slug item lists —
    // apxUSD has Peg Performance where apyUSD has Secondary Market + Yield
    // + Unlock. #chart-panel is the common CR-history panel rendered by
    // common.js and is linked by its hard-coded id.
    _setupAnchorNav: function(slug) {
        var navEl = document.getElementById('asset-anchor-nav');
        var inner = document.getElementById('asset-anchor-nav-inner');
        if (!navEl || !inner) return;

        var items;
        if (slug === 'apxusd') {
            items = [
                { id: 'chart-panel',       label: 'CR' },
                { id: 'panel-headline',    label: 'Asset' },
                { id: 'apyx-family-panel', label: 'Family' },
                { id: 'panel-attestation', label: 'Backing' },
                { id: 'panel-stress',      label: 'Stress' },
                { id: 'panel-watch',       label: 'Watch' },
                { id: 'panel-liquidity',   label: 'Liquidity' },
                { id: 'panel-bridge',      label: 'Bridge' },
                { id: 'panel-trust',       label: 'Trust' }
            ];
        } else if (slug === 'apyusd') {
            items = [
                { id: 'chart-panel',       label: 'CR' },
                { id: 'panel-headline',    label: 'Asset' },
                { id: 'apyx-family-panel', label: 'Family' },
                { id: 'panel-attestation', label: 'Backing' },
                { id: 'panel-stress',      label: 'Stress' },
                { id: 'panel-watch',       label: 'Watch' },
                { id: 'panel-yield',       label: 'Yield' },
                { id: 'panel-unlock',      label: 'Unlock' },
                { id: 'panel-liquidity',   label: 'Liquidity' },
                { id: 'panel-bridge',      label: 'Bridge' },
                { id: 'panel-trust',       label: 'Trust' }
            ];
        } else {
            return;
        }

        inner.innerHTML = items.map(function(item) {
            return '<a href="#' + item.id + '" ' +
                   'class="text-slate-600 hover:text-blue-600 dark:text-slate-300 dark:hover:text-blue-400 ' +
                   'px-2 py-0.5 rounded transition-colors">' +
                   item.label +
                   '</a>';
        }).join('');

        navEl.classList.remove('hidden');
    },

    // R14: point the header "View companion" link at the sibling asset.
    // Same-tab navigation (no target="_blank") — both pages are this
    // dashboard, not external.
    _setupCompanionLink: function(slug) {
        var link = document.getElementById('header-companion-link');
        if (!link) return;
        var sibling, label;
        if (slug === 'apxusd') {
            sibling = 'apyusd';
            label = 'View apyUSD ↗';
        } else if (slug === 'apyusd') {
            sibling = 'apxusd';
            label = 'View apxUSD ↗';
        } else {
            return;
        }
        link.setAttribute('href', '?asset=' + sibling);
        link.textContent = label;
        link.classList.remove('hidden');
    },

    // ============================================================
    // §1 Headline card
    // ============================================================
    _renderHeadlineCard: function(specific, s, slug) {
        var vs = specific.vault_state || {};
        var pausedState = vs.paused ? 'critical' : 'ok';
        var pausedLabel = vs.paused ? 'PAUSED' : 'Active';
        var chainBadges = ApyxRenderer._chainBadge('ethereum') + ' ' + ApyxRenderer._chainBadge('base');
        var teePill = ApyxRenderer._provenancePill('tee');

        var headerLeft, metricsRow, captureRow = '';

        if (slug === 'apxusd') {
            headerLeft = '<div class="text-xl font-bold text-slate-800">apxUSD</div>' +
                '<div class="text-xs text-slate-500 mt-1">Apyx · RWA-backed synthetic stablecoin (non-yield)</div>';
            // Supply / Backing / Collateralization / Buffer are owned by the
            // 5-axis summary band (Backing card carries CR + surplus/deficit).
            // This card keeps only the non-redundant identity context: status
            // and reserve-proof provenance (TEE-signed Accountable attestation).
            metricsRow =
                '<div class="flex flex-wrap items-center gap-2 mt-4">' +
                    ApyxRenderer._statusPill(pausedLabel, pausedState) +
                    teePill +
                    '<span class="text-xs text-slate-500">Reserves proof: Accountable TEE attestation</span>' +
                '</div>';
        } else {
            // apyUSD
            headerLeft = '<div class="text-xl font-bold text-slate-800">apyUSD</div>' +
                '<div class="text-xs text-slate-500 mt-1">Apyx · ERC-4626 yield wrapper over apxUSD</div>';
            var nav = vs.nav;
            var tvl = s.total_supply_usd_at_nav || s.total_backing;
            metricsRow =
                '<div class="grid grid-cols-2 md:grid-cols-4 gap-3 mt-4">' +
                    '<div><div class="text-xs text-slate-400 font-medium uppercase">Shares</div>' +
                        '<div class="text-lg font-bold text-slate-800">' + ApyxRenderer._formatShares(s.total_supply) + '</div></div>' +
                    '<div><div class="text-xs text-slate-400 font-medium uppercase">NAV</div>' +
                        '<div class="text-lg font-bold text-slate-800">' + (nav != null ? nav.toFixed(4) : '-') +
                        '<span class="text-xs text-slate-400 font-normal ml-1">apxUSD</span></div></div>' +
                    '<div><div class="text-xs text-slate-400 font-medium uppercase">TVL</div>' +
                        '<div class="text-lg font-bold text-slate-800">' + CommonRenderer.formatCurrency(tvl) + '</div></div>' +
                    '<div><div class="text-xs text-slate-400 font-medium uppercase">Status</div>' +
                        '<div class="text-lg">' + ApyxRenderer._statusPill(pausedLabel, pausedState) + '</div></div>' +
                '</div>';
            var cap = specific.capture_ratio_pct;
            if (cap != null) {
                captureRow =
                    '<div class="mt-3">' +
                        '<span class="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium bg-indigo-50 text-indigo-700">' +
                            'Captures <span class="font-mono mx-1">' + cap.toFixed(1) + '%</span> of apxUSD supply' +
                        '</span>' +
                    '</div>';
            }
        }

        return '<div class="panel">' +
            '<div class="flex items-start justify-between gap-4">' +
                '<div>' + headerLeft + '</div>' +
                '<div class="flex flex-wrap gap-1 justify-end">' + chainBadges + '</div>' +
            '</div>' +
            metricsRow +
            captureRow +
        '</div>';
    },

    // ============================================================
    // §2 Backing Attestation (the marquee panel)
    // ============================================================
    _renderBackingAttestation: function(specific, slug) {
        var ba = specific.backing_attestation;
        if (!ba) {
            return '<div class="panel"><div class="panel-title">Backing Attestation</div>' +
                '<div class="risk-flag risk-warning">Accountable feed data not available in this snapshot.</div></div>';
        }

        var feedState  = ba.fetch_status === 'ok' ? 'ok' : 'critical';
        var keyState   = ba.signing_key_match ? 'ok' : 'critical';
        var age = ApyxRenderer._attestationAge(ba);
        var freshState = ApyxRenderer._attestationFreshness(age);
        var crossState = ba.cross_source_supply_consistency ? 'ok' : 'warn';
        var collat = ba.collateralization_pct;
        var collatCls = (collat != null && collat >= 100) ? 'text-green-600' : 'text-red-600';
        var teePill = ApyxRenderer._provenancePill('tee');
        var cpaPill = ApyxRenderer._provenancePill('cpa');
        var onchainPill = ApyxRenderer._provenancePill('onchain');

        var truncKey = ba.signing_key ? (ba.signing_key.slice(0, 10) + '...' + ba.signing_key.slice(-4)) : '—';

        var statusRow =
            '<div class="flex flex-wrap items-center gap-2 mb-4">' +
                ApyxRenderer._statusPill('Accountable feed', feedState, ba.source || '') +
                ApyxRenderer._statusPill('Signing key', keyState, truncKey) +
                '<span title="Accountable enclave signing timestamp for this proof-of-solvency snapshot; underlying custodian and pricing observations may have their own observation times.">' +
                    ApyxRenderer._statusPill('Last attested', freshState, ApyxRenderer._formatAge(age)) +
                '</span>' +
                '<span class="ml-auto text-xs text-slate-500">' +
                    'Collateralization <span class="text-slate-400">(Accountable, as-attested)</span>: ' +
                    '<span class="font-mono text-base font-bold ' + collatCls + '">' +
                        CommonRenderer.formatPercent(collat, 2) +
                    '</span> ' + teePill +
                '</span>' +
            '</div>' +
            '<div class="risk-flag ' + (age == null || age > 3600 ? 'risk-warning' : 'risk-info') + '">' +
                '<strong>Source observation:</strong> ' + ApyxRenderer._escapeText(ba.attestation_timestamp || 'unavailable') +
                (age == null ? ' — freshness unavailable.' : age > 3600 ? ' — STALE Accountable attestation.' : ' — within the one-hour source freshness window.') +
                ' Payload generation and successful fetch do not establish fresh backing.</div>' +
            ApyxRenderer._renderRatioBasis(ba, slug);

        // Reserves table — uses the canonical order in APYX_RESERVES_COLORS
        // so even an unexpected analyzer ordering renders predictably.
        var splitUsd = ba.reserves_split || {};
        var splitPct = ba.reserves_split_pct || {};
        var totalReserves = ba.total_reserves_usd || 0;
        var reserveOrder = ['Cash & Equivalents', 'STRC', 'Protocol Owned Liquidity', 'SATA', 'Other', 'Inventory'];
        var splitPctEx = ba.reserves_split_pct_ex_inventory || {};
        var inventoryUsd = (ba.inventory_usd != null) ? ba.inventory_usd : (splitUsd['Inventory'] || 0);
        var netBacking = (ba.reserves_ex_inventory_usd != null) ? ba.reserves_ex_inventory_usd : (totalReserves - inventoryUsd);
        // Preserve any unknown keys at the end so the renderer doesn't silently drop them.
        Object.keys(splitUsd).forEach(function(k) {
            if (reserveOrder.indexOf(k) < 0) reserveOrder.push(k);
        });
        var resRows = reserveOrder.filter(function(k) { return splitUsd[k] != null; }).map(function(k) {
            var usd = splitUsd[k] || 0;
            var isInv = (k === 'Inventory');
            // % is over NET backing (ex-Inventory) so STRC reads at its true ~74% weight,
            // not diluted by the net-zero Inventory line.
            var pct = (splitPctEx[k] != null) ? (splitPctEx[k] * 100)
                    : (splitPct[k] != null ? (splitPct[k] * 100) : (netBacking > 0 ? (usd / netBacking * 100) : 0));
            var color = APYX_RESERVES_COLORS[k] || '#94a3b8';
            var issuer = APYX_RESERVES_ISSUER[k] || '—';
            // R5: promote "(unitemized)" from faint gray to an amber
            // disclosure-gap badge. Public Accountable attestation doesn't
            // break Cash & Equivalents into deposits / T-bills / USDC, so
            // the cash-side risk profile is unobservable. Pattern-matches
            // on the magic string so any future unitemized component
            // (APYX_RESERVES_ISSUER) inherits the badge.
            var issuerCell = (issuer === '(unitemized)')
                ? '<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium bg-amber-50 text-amber-700 border border-amber-200" ' +
                  'title="Cash composition is not itemized in the public Accountable attestation — could be bank deposits, T-bills, USDC, or another instrument. ' +
                  'Disclosure gap flagged in assets/apxusd.md §Key Risk Notes.">⚠ unitemized</span>'
                : '<span class="text-xs text-slate-500">' + issuer + '</span>';
            // STRC bucket bundles brokerage STRC + on-chain STRCx — Accountable's
            // reserves_split rolls them into one figure. Surface the disclosure
            // inline so a reader doesn't miss the brokerage-vs-on-chain split.
            // The STRCx Safe is identified on-chain (0x37b0779a…) — see Wolf
            // section below for the split's last attested breakdown.
            var nameBadge = '';
            if (k === 'STRC') {
                nameBadge = ' <span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium bg-amber-50 text-amber-700 border border-amber-200 ml-1 cursor-help" ' +
                    'title="Bundles brokerage-custodied STRC (at Alpaca) and on-chain STRCx (in a 3-of-6 Gnosis Safe at 0x37b0779a…323a555 — same six owners as Apyx\'s MAINTAINER + ADMIN Safes, verified on-chain). Accountable publishes this as one mark-to-market STRC-family bucket; the public feed does not disclose the per-instrument pricing rule. Wolf & Company discloses the brokerage-vs-on-chain split monthly (latest: 4/30/2026 — $76.8M STRC + $51.5M STRCx). The STRCx slice is directly observable via balanceOf() on the Safe — see the On-Chain Verified tile below.">ⓘ incl. STRCx</span>';
            } else if (k === 'Protocol Owned Liquidity') {
                nameBadge = ' <span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 ml-1 cursor-help" ' +
                    'title="Protocol-deployed liquidity: DEX LP plus USDC lent into Morpho markets collateralized by Apyx\'s own assets (capped at 15% of reserves per the June-2026 post-mortem). Real, liquid (USDC) backing but reflexively deployed — quality between cash and STRC.">⟳ reflexive</span>';
            } else if (isInv) {
                nameBadge = ' <span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium bg-slate-100 text-slate-500 border border-slate-300 ml-1 cursor-help" ' +
                    'title="Minted-but-unsold apxUSD held by the protocol — an asset offset by an equal burnable liability, netting to zero. Not net backing: excluded from the backing %s and the composition donut. Per Apyx June-2026 post-mortem.">⊘ net-zero</span>';
            }
            var nameCell = '<td class="font-medium' + (isInv ? ' text-slate-400' : '') + '">' +
                '<span class="inline-block w-2.5 h-2.5 rounded-sm mr-2 align-middle" style="background:' + color + (isInv ? ';opacity:0.5' : '') + '"></span>' +
                k + nameBadge +
            '</td>';
            var pctCell = isInv
                ? '<td class="text-right text-xs text-slate-400 italic">net-zero</td>'
                : '<td class="text-right font-mono">' + pct.toFixed(2) + '%</td>';
            return '<tr' + (isInv ? ' class="text-slate-400"' : '') + '>' +
                nameCell +
                '<td class="text-right font-mono' + (isInv ? ' text-slate-400' : '') + '">' + CommonRenderer.formatCurrencyExact(usd) + '</td>' +
                pctCell +
                '<td>' + issuerCell + '<div class="mt-1">' + teePill + '</div></td>' +
            '</tr>';
        }).join('');
        resRows += '<tr class="font-bold border-t-2 border-slate-200">' +
            '<td>Net backing <span class="text-xs font-normal text-slate-500">(ex-Inventory)</span></td>' +
            '<td class="text-right font-mono">' + CommonRenderer.formatCurrencyExact(netBacking) + '</td>' +
            '<td class="text-right">100.00%</td>' +
            '<td></td>' +
        '</tr>';
        // ⚠️ ONE $170.2M STRC POSITION, THREE DEFENSIBLE DENOMINATORS — and the
        // page quoted one of them without saying so. The table's basis is net
        // backing (ex-Inventory), which puts STRC at 67.78%; Apyx's own dashboard
        // is reported to quote ~86.3%, which is the same numerator over reserves
        // that ALSO exclude Protocol Owned Liquidity. A reader comparing the two
        // surfaces sees a 19-point gap and no way to reconcile it.
        //
        // ⚠️ NEITHER FIGURE IS WRONG, so this states the bases rather than picking
        // one — whether reflexively-deployed POL dilutes a concentration measure
        // is a judgement, not a calculation. All three come from published fields
        // and reconcile exactly; nothing here is attributed to Accountable's
        // dashboard, which is not a surface this repo can read.
        var strcUsd = splitUsd['STRC'];
        var polUsd = (ba.pol_usd != null) ? ba.pol_usd : splitUsd['Protocol Owned Liquidity'];
        var basisNote = '';
        if (strcUsd != null && polUsd != null && netBacking > polUsd && totalReserves > 0) {
            var pGross = strcUsd / totalReserves * 100;
            var pNet = strcUsd / netBacking * 100;
            var pExPol = strcUsd / (netBacking - polUsd) * 100;
            basisNote =
                '<div class="text-xs text-slate-500 mt-2 leading-relaxed">' +
                    '<strong>STRC concentration depends on what counts as a reserve.</strong> The same ' +
                    '<span class="font-mono">' + CommonRenderer.formatCurrency(strcUsd) + '</span> position reads ' +
                    '<span class="font-mono">' + pGross.toFixed(2) + '%</span> of gross reserves, ' +
                    '<span class="font-mono font-semibold">' + pNet.toFixed(2) + '%</span> of net backing ' +
                    '(the basis used in the table above), and ' +
                    '<span class="font-mono">' + pExPol.toFixed(2) + '%</span> if Protocol Owned Liquidity is ' +
                    'excluded as well. ' +
                    'POL is real USDC, but it is deployed against Apyx\'s own assets — whether that dilutes a ' +
                    'concentration measure is a judgement, not a calculation, and published figures elsewhere ' +
                    'may use any of the three. <strong>All three are the same numerator over three ' +
                    'denominators</strong>, so a gap between surfaces is a basis difference, not a disagreement ' +
                    'about the position.' +
                '</div>';
        }

        resRows += '<tr class="text-xs text-slate-400">' +
            '<td>Gross reserves <span class="font-normal">(incl. net-zero Inventory)</span></td>' +
            '<td class="text-right font-mono">' + CommonRenderer.formatCurrencyExact(totalReserves) + '</td>' +
            '<td class="text-right">—</td>' +
            '<td></td>' +
        '</tr>';

        // Donut + table side-by-side on desktop, stacked on mobile.
        var donutBlock =
            '<div class="grid grid-cols-1 lg:grid-cols-5 gap-6">' +
                '<div class="lg:col-span-3">' +
                    '<div class="text-sm font-semibold text-slate-700 mb-2">Reserves split</div>' +
                    '<div class="data-table-scroll">' +
                        '<table class="data-table">' +
                            '<thead><tr>' +
                                '<th>Asset</th>' +
                                '<th class="text-right">USD</th>' +
                                '<th class="text-right">%</th>' +
                                '<th>Issuer</th>' +
                            '</tr></thead>' +
                            '<tbody>' + resRows + '</tbody>' +
                        '</table>' +
                    '</div>' +
                    basisNote +
                '</div>' +
                '<div class="lg:col-span-2">' +
                    '<div class="text-sm font-semibold text-slate-700 mb-2">Composition</div>' +
                    '<div style="height: 240px; position: relative;">' +
                        '<canvas id="apyx-reserves-donut"></canvas>' +
                    '</div>' +
                '</div>' +
            '</div>';

        // Timeline chart — 21-day Accountable supply vs reserves.
        var timelineBlock =
            '<div class="mt-6">' +
                '<div class="flex items-center justify-between mb-2">' +
                    '<div class="text-sm font-semibold text-slate-700">21-day supply vs reserves (Accountable)</div>' +
                    ApyxRenderer._statusPill('Cross-source supply check', crossState,
                        (ba.cross_source_drift_pct != null) ? (ba.cross_source_drift_pct.toFixed(3) + '% drift') : '') +
                '</div>' +
                '<div style="height: 260px; position: relative;">' +
                    '<canvas id="apyx-attestation-timeline"></canvas>' +
                '</div>' +
            '</div>';

        var attTs = CommonRenderer.formatDate(ba.attestation_timestamp);
        var methodology =
            '<div class="text-xs text-slate-500 italic leading-relaxed mt-4 pt-3 border-t border-slate-200">' +
                '<div class="not-italic flex flex-wrap gap-2 mb-2">' + teePill + cpaPill + onchainPill + '</div>' +
                '<strong>TEE-attested (MTM):</strong> Accountable proof-of-solvency feed (' + ACCOUNTABLE_INFO.type + ', on-chain-registered signing key). ' +
                'Values are mark-to-market per Accountable NAV docs; the public feed does not disclose the per-instrument pricing rule. ' +
                'The enclave signature proves the feed processed and signed the data shown; it is not a CPA-firm audit. ' +
                'Last attested ' + attTs + ' · enclave key <span class="font-mono">' + truncKey + '</span>.' +
                '<br><br>' +
                '<strong>CPA-attested:</strong> Wolf & Company monthly AICPA examinations, with reports and scope detail in the Wolf section above.' +
                '<br>' +
                '<strong>On-chain:</strong> STRCx Safe balance, bridge supply, pause state, and governance topology are read directly by this analyzer where contract state exposes them.' +
            '</div>';

        // Layer B (Wolf) — extends this panel as a sibling section. Static
        // JSON (data/apyx_wolf_attestations.json) is manually maintained;
        // panel-attestation id intentionally unchanged so existing anchor
        // links (#panel-attestation) keep working.
        var wolfPlaceholder = '<div id="apyx-wolf-section" class="mt-6"></div>';

        return '<div class="panel">' +
            '<div class="panel-title">Backing Attestations <span class="text-xs font-normal text-slate-500">— Accountable feed + Wolf & Company CPA examinations</span></div>' +
            statusRow +
            donutBlock +
            timelineBlock +
            wolfPlaceholder +
            ApyxRenderer._renderOnChainVerifiedSection(specific) +
            methodology +
        '</div>';
    },

    // On-Chain Verified sub-section — promotes the STRCx Safe verifiability
    // story from a tooltip in the STRC bucket to a first-class artifact:
    // STRCx is the only Apyx reserve component directly readable on-chain
    // via a single balanceOf() call. Sub-section pattern mirrors the
    // Liquidity-panel consolidation (H3 + divider). Renders empty when the
    // upstream onchain_verified_usd field is missing — analyzer fields ship
    // via PegTracker apyx-strcx-verification-fields-pegtracker handoff.
    _renderOnChainVerifiedSection: function(specific) {
        var ba = (specific && specific.backing_attestation) || {};
        var safe = ba.strcx_safe || {};
        var verifiedUsd = safe.onchain_verified_usd;
        if (verifiedUsd == null) return '';
        var onchainPill = ApyxRenderer._provenancePill('onchain');

        var balanceTokens = safe.balance_strcx;
        // ⚠️ THESE THREE `_pct` FIELDS ARE FRACTIONS, AND THEY WERE RENDERED RAW —
        // four wrong numbers on the live page for both apxUSD and apyUSD: coverage
        // showed 0.23% (true 23.42%), 0.43% of the STRC family (true 42.69%), the
        // methodology footnote read "approximately 0% is directly readable on-chain"
        // (true ~23%), and the Wolf delta showed +0.4% (true +41.19%), which put the
        // reconciliation badge in the emerald "Reconciles" band when +41% is the
        // amber one. The defect understated the verifiable share by 100x.
        //
        // ⚠️ `_pct` IS NOT A UNIT IN THIS FEED. The same backing_attestation block
        // carries collateralization_pct = 100.2615 (a PERCENT) beside
        // reserves_split_pct = {STRC: 0.5486} (a FRACTION). _renderBackingAttestation
        // 150 lines above ALREADY multiplies reserves_split_pct by 100; this section
        // shipped later (fields added via the PegTracker apyx-strcx-verification-fields
        // handoff) and did not pick up the convention its own file had established.
        //
        // ⚠️ RESOLVED BY CROSS-CHECK AGAINST THE USD FIGURES, NEVER BY MAGNITUDE —
        // onchain_verified_usd / total_reserves_usd = 72,745,565.7 / 310,588,223.02 =
        // 23.4219%, which matches coverage_pct_of_total_reserves x 100 exactly. A
        // magnitude guard ("if it looks small, scale it") inverts the first time
        // coverage legitimately sits under 1%.
        // ⚠️ PREFER THE DECLARED UNIT NOW THAT ONE EXISTS. PegTracker adopted a
        // `_units` map in backing_attestation (2026-09-13, via riskAnalyst's handoff)
        // and their validator enforces it — so the unit is PUBLISHED rather than
        // inferred, and a published field beats a constant in this renderer.
        //
        // ⚠️ THEY FOUND A THIRD UNIT WE HAD NOT NAMED. The handoff described percent
        // and fraction; their map also carries `percentage_points`
        // (attested_basis_residual_pp). Three units in one object, which is why
        // "scale everything by 100" would have been wrong as a blanket rule and why
        // this reads per field.
        //
        // The fraction default stands for payloads without the map — as of this
        // commit data/ still carries the pre-`_units` shape, because the analyzer
        // source is fixed and its next run has not happened. Both shapes render
        // correctly; check_feeds.py's cross-check against the USD ratio still guards
        // the values themselves either way.
        var _units = (ba && ba._units) || {};
        function pctOf(field) {
            var v = safe[field];
            if (v == null) return null;
            var declared = _units[field];
            if (declared === 'percent' || declared === 'percentage_points') return v;
            // 'fraction', or undeclared — the shape this section shipped against.
            return v * 100;
        }
        var coverageTotal = pctOf('coverage_pct_of_total_reserves');
        var coverageStrc = pctOf('coverage_pct_of_strc_bucket');
        var delta = pctOf('delta_vs_last_wolf_attestation_pct');
        var priceSource = safe.implied_price_source;
        var addr = safe.address;
        var etherscanUrl = safe.etherscan_url ||
            (addr ? 'https://etherscan.io/address/' + addr : null);

        var balanceTxt = (balanceTokens != null) ?
            balanceTokens.toLocaleString('en-US', { maximumFractionDigits: 0 }) :
            '—';
        var usdTxt = CommonRenderer.formatCurrency(verifiedUsd);
        var parAnnotation = (priceSource === 'par_fallback') ?
            ' <span class="text-xs text-slate-400 italic font-normal">(par-priced)</span>' : '';

        var deltaTxt = '';
        if (delta != null) {
            var deltaArrow = delta >= 0 ? '↑' : '↓';
            var deltaCls = delta >= 0 ? 'text-emerald-700' : 'text-red-600';
            var deltaSign = (delta > 0) ? '+' : (delta < 0 ? '−' : '');
            deltaTxt = '<div class="text-xs ' + deltaCls + ' mt-1">' +
                deltaArrow + ' ' + deltaSign + Math.abs(delta).toFixed(1) + '% vs last Wolf attestation' +
            '</div>';
        }

        var coverageTotalTxt = (coverageTotal != null) ? coverageTotal.toFixed(2) + '%' : '—';
        var coverageStrcRow = (coverageStrc != null) ?
            '<div class="text-xs text-slate-400 mt-1">' + coverageStrc.toFixed(2) + '% of STRC family</div>' : '';

        var balanceTile =
            '<div class="summary-card">' +
                '<div class="card-label">STRCx Safe balance</div>' +
                '<div class="card-value text-base">' + balanceTxt + ' <span class="text-xs text-slate-400 font-normal">STRCx</span></div>' +
                '<div class="text-xs text-slate-400 mt-1">at the Apyx 3-of-6 Safe</div>' +
            '</div>';

        var usdTile =
            '<div class="summary-card">' +
                '<div class="card-label">Implied USD value</div>' +
                '<div class="card-value">' + usdTxt + parAnnotation + '</div>' +
                deltaTxt +
            '</div>';

        var coverageTile =
            '<div class="summary-card">' +
                '<div class="card-label">Coverage of total reserves</div>' +
                '<div class="card-value">' + coverageTotalTxt + '</div>' +
                coverageStrcRow +
            '</div>';

        var tilesRow =
            '<div class="grid grid-cols-1 md:grid-cols-3 gap-3 mt-4">' +
                balanceTile + usdTile + coverageTile +
            '</div>';

        var badgeHtml = ApyxRenderer._strcxReconciliationBadge(delta);
        var addrShort = addr ? (addr.slice(0, 10) + '…' + addr.slice(-7)) : '—';
        var addrLink = etherscanUrl ?
            '<a href="' + etherscanUrl + '" target="_blank" rel="noopener noreferrer" ' +
                'class="text-blue-500 hover:underline">view on Etherscan ↗</a>' : '';
        var addressRow =
            '<div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mt-4 text-xs">' +
                '<div class="text-slate-600">' +
                    'Address: <span class="font-mono text-slate-700" title="' + (addr || '') + '">' + addrShort + '</span> ' +
                    '<span class="text-slate-400">(3-of-6 Safe)</span>' +
                    (addrLink ? ' · ' + addrLink : '') +
                '</div>' +
                (badgeHtml ? '<div>' + badgeHtml + '</div>' : '') +
            '</div>';

        // Methodology footnote + the scope caveat beneath it.
        //
        // ⚠️ THE FALLBACK CONSTANTS ARE GONE. They read "approximately 16%" / "84%"
        // — a hand-computed pair with no producer and no as_of, and already wrong
        // (the figure is ~23% today). A constant standing in for a live number is
        // how a stale figure outlives the balance it described; the sentence now
        // drops the proportion clause entirely when the field is absent rather
        // than asserting one nothing refreshes.
        var coveragePctTxt = (coverageTotal != null)
            ? 'approximately ' + coverageTotal.toFixed(0) + '%' : null;
        var remainingPctTxt = (coverageTotal != null)
            ? 'approximately ' + (100 - coverageTotal).toFixed(0) + '%' : null;

        // ⚠️ DROPPED: "This makes STRCx the only Apyx reserve component combining TEE
        // attestation + CPA examination + direct on-chain readability." That sentence
        // was the over-claim riskAnalyst flagged — `balanceOf` returns a SHARE COUNT
        // and the section spent it as a claim about RESERVES. The caveat below is
        // theirs, authored on their side and rendered here; the sentence it replaces
        // is not restated anywhere.
        var methodology =
            '<div class="text-xs text-slate-500 italic leading-relaxed mt-4">' +
                'Of Apyx\'s total reserves, ' + (coveragePctTxt || 'a share the feed does not currently publish') +
                ' is directly readable on-chain via a single ' +
                '<span class="font-mono not-italic">balanceOf</span> call on the STRCx contract at the Apyx Safe. The remaining ' +
                (remainingPctTxt ? '' : 'balance ') +
                // ⚠️ WAS '(brokerage STRC, cash & equivalents, SATA)'. SATA IS ZERO — $0 on
                // both 7/20 and 7/31 in Apyx's July 2026 Wolf attestation, and it is not a
                // line in backing.breakdown at all (STRC / Inventory / Protocol Owned
                // Liquidity / Cash & Equivalents / Other). So this named a reserve
                // component that does not exist, in prose no data recomputes.
                //
                // ⚠️ The enumeration itself was the defect, not the entry. This function
                // only receives asset_specific and cannot see backing.breakdown, so any
                // list here is a constant that drifts as composition changes — exactly what
                // happened. Non-enumerating now; the composition panel above already shows
                // the real lines, live.
                (remainingPctTxt || '') + ' (brokerage STRC, cash &amp; equivalents and the other reserve lines) is verifiable only through the Accountable ' +
                'TEE-attested proof-of-solvency feed and monthly Wolf &amp; Company CPA examinations.' +
            '</div>' +
            ApyxRenderer._renderOnChainScopeCaveat(safe, coverageTotal, delta);

        var divider = '<div class="border-t border-slate-200 pt-6 mt-6"></div>';
        return divider +
            '<div class="flex flex-wrap items-center gap-2 mt-0 mb-3">' +
                '<h3 class="text-sm font-semibold text-slate-900">On-Chain Verified</h3>' +
                onchainPill +
            '</div>' +
            tilesRow +
            addressRow +
            methodology;
    },

    // ⚠️ AUTHORED BY riskAnalyst, RENDERED VERBATIM IN WORDING — see the apyx trust
    // banner retraction (PR #2 -> PR #4) for why this side does not write claims
    // about a custodian's attestation scope. What this function owns is BINDING THE
    // FIGURES TO THE FEED: their draft carried nine hardcoded numbers (the balance,
    // $72.75M, ~23%, the 1.08089 multiplier, $103.0454, $98.27, 4.9%, $3.37M, ~41%),
    // every one of which is a live field. Freezing them into prose is how a page ends
    // up asserting a four-month-old figure in the present tense — which is the very
    // defect this paragraph exists to describe.
    //
    // ⚠️ TWO VALUES ARE DERIVED, and deliberately: the price premium and its dollar
    // cost are not published by the feed. They are arithmetic on two published prices
    // (implied vs live), not a re-derivation of something already published — the
    // distinction that matters is whether a canonical figure exists to prefer, and
    // here none does.
    //
    // Degrades clause by clause: any leg whose field is missing is omitted rather
    // than guessed, and the paragraph disappears entirely if the price legs are absent.
    _renderOnChainScopeCaveat: function(safe, coverageTotal, delta) {
        if (!safe) return '';
        var impliedPx = safe.implied_price_per_token_usd;
        var livePx = safe.price_usd;
        var balance = safe.balance_strcx;
        var mult = safe.strcx_multiplier;
        if (impliedPx == null || livePx == null || balance == null) return '';

        var b = function(t) { return '<strong class="not-italic">' + t + '</strong>'; };
        var num = function(v, d) {
            return (v == null) ? null : v.toLocaleString('en-US',
                { minimumFractionDigits: d, maximumFractionDigits: d });
        };

        // "wolf_april_2026" -> "the April 2026 Wolf attestation". Falls back to the
        // raw source string rather than inventing a date it cannot parse.
        var vintage = (function(src) {
            if (!src) return null;
            var parts = String(src).split('_');
            var MONTHS = ['january','february','march','april','may','june','july',
                          'august','september','october','november','december'];
            var mi = -1, yr = null, i;
            for (i = 0; i < parts.length; i++) {
                if (MONTHS.indexOf(parts[i].toLowerCase()) >= 0) mi = i;
                if (/^(19|20)\d{2}$/.test(parts[i])) yr = parts[i];
            }
            if (mi < 0 || !yr) return '<span class="font-mono not-italic">' + src + '</span>';
            var month = parts[mi].charAt(0).toUpperCase() + parts[mi].slice(1).toLowerCase();
            var who = parts[0].charAt(0).toUpperCase() + parts[0].slice(1).toLowerCase();
            return 'the ' + month + ' ' + yr + ' ' + who + ' attestation';
        })(safe.implied_price_source);

        var premiumPct = (livePx > 0) ? ((impliedPx / livePx) - 1) * 100 : null;
        var premiumUsd = balance * (impliedPx - livePx);
        var verifiedUsd = safe.onchain_verified_usd;

        var valueClause = (verifiedUsd != null)
            ? b(CommonRenderer.formatCurrency(verifiedUsd)) +
              (coverageTotal != null ? ' (~' + coverageTotal.toFixed(0) + '% of total reserves)' : '')
            : 'the dollar figure';

        var legTwo = 'those shares are already scaled by Backed\'s rebasing ' +
            '<span class="font-mono not-italic">multiplier()</span>' +
            (mult != null ? ' — observed multiplier ' + b(num(mult, 5)) + ' — ' : ' — ') +
            'which is an issuer-set input, not a deterministic accrual, and Backed attests ' +
            'reserves at the xStocks-family level rather than per token, so STRCx\'s own 1:1 ' +
            'backing is not independently checkable at a moment in time';

        var legThree = 'the per-token price used is ' + b('$' + num(impliedPx, 4)) +
            (vintage ? ', derived from ' + vintage : '') +
            ', while the snapshot’s multiplier-adjusted market mark is ' + b('$' + num(livePx, 2)) +
            (premiumPct != null
                ? ' — the applied price is ' + b(premiumPct.toFixed(1) + '% higher') +
                  ', worth about ' + b(CommonRenderer.formatCurrency(premiumUsd)) + ' of the figure above'
                : '');

        var driftClause = (delta != null)
            ? ' The Safe\'s balance has grown ' + b('~' + delta.toFixed(0) + '%') +
              ' since that attestation, so the anchor prices a materially different ' +
              'position than the one in the selected snapshot.'
            : '';

        return '<div class="text-xs text-slate-500 italic leading-relaxed mt-3 pt-3 ' +
                    'border-t border-slate-200">' +
            b('What the on-chain read establishes, and what it does not.') + ' A single ' +
            '<span class="font-mono not-italic">balanceOf</span> call on the STRCx contract ' +
            'at the Apyx Safe returns ' + b(num(balance, 2) + ' tokens') + ', and that read is ' +
            'genuine and independent — it is the balance, from the chain, with no issuer in ' +
            'the path. What it does not establish is a dollar figure. Converting that count ' +
            'into the ' + valueClause + ' shown above passes through two issuer inputs and one ' +
            'stale one, and none of the three is verified by the on-chain read: ' +
            '(1) <span class="font-mono not-italic">balanceOf</span> returns ' +
            b('shares, not dollars') + '; (2) ' + legTwo + '; (3) ' + legThree + '.' +
            driftClause +
            ' The honest claim is therefore narrower than “verified reserves”: the token ' +
            b('count') + ' is independently verifiable on-chain; its ' + b('value per unit') +
            // ⚠️ Their draft read "a four-month-old anchor". That is a RELATIVE age
            // frozen into prose — correct the day it was written and wrong every
            // month after, on a page whose whole subject is a stale mark. Names the
            // anchor instead, from the same field the price vintage comes from.
            ' is set by the issuer and marked at ' +
            (vintage ? 'an anchor from ' + vintage : 'a stale anchor') +
            '. Both can be true ' +
            'while the backing is real — this is a statement about what a third party can ' +
            'check without trusting Backed, not a statement that the assets are absent.' +
        '</div>';
    },

    // Reconciliation badge for the STRCx Safe vs last Wolf attestation.
    // Asymmetric on direction: positive delta is accumulation between
    // monthly Wolf snapshots and is benign by default — emerald through
    // +20%, amber through +100% (notable but expected), red only beyond
    // +100% (verify). Negative delta is outflow from the Safe — any
    // shrinkage greater than 2% in magnitude is significant enough to
    // warrant red regardless of size, since unexplained Safe outflow is
    // the signal that genuinely matters here.
    _strcxReconciliationBadge: function(delta) {
        if (delta == null) return '';
        var label, bg, fg, icon;
        if (delta < -2) {
            label = 'Outflow detected — investigate';
            bg = 'bg-red-50';     fg = 'text-red-800';     icon = '⚠';
        } else if (delta <= 20) {
            label = 'Reconciles to Wolf attestation';
            bg = 'bg-emerald-50'; fg = 'text-emerald-800'; icon = '✓';
        } else if (delta <= 100) {
            label = 'Tracking (notable accumulation since attestation)';
            bg = 'bg-amber-50';   fg = 'text-amber-800';   icon = '△';
        } else {
            label = 'Extreme growth — verify';
            bg = 'bg-red-50';     fg = 'text-red-800';     icon = '⚠';
        }
        return '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold ' + bg + ' ' + fg + '">' +
            '<span>' + icon + '</span><span>' + label + '</span>' +
        '</span>';
    },

    // ============================================================
    // §2a' Wolf & Company section (Layer B, point-in-time)
    //
    // Extends panel-attestation as a sibling block to the Accountable
    // (Layer A) view above. Reads data/apyx_wolf_attestations.json —
    // a manually-maintained static file updated whenever a new monthly
    // attestation lands. Degrades gracefully to a link-only tile if the
    // JSON is missing.
    // ============================================================
    _loadWolfSection: function() {
        var target = document.getElementById('apyx-wolf-section');
        if (!target) return;
        var nocache = Math.floor(Date.now() / 60000);
        fetch('data/apyx_wolf_attestations.json?nocache=' + nocache)
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(wolf) {
                target.innerHTML = ApyxRenderer._renderWolfSectionHtml(wolf);
            })
            .catch(function() {
                target.innerHTML = ApyxRenderer._renderWolfSectionHtml(null);
            });
    },

    // "2026-07" -> "July 2026". Returns the input unchanged if it is not a
    // YYYY-MM, so a hand-edited value never renders as "undefined NaN".
    _periodLabel: function(ym) {
        var m = /^(\d{4})-(\d{2})$/.exec(String(ym || ''));
        if (!m) return String(ym || '');
        var names = ['January','February','March','April','May','June',
                     'July','August','September','October','November','December'];
        var idx = parseInt(m[2], 10) - 1;
        return (names[idx] ? names[idx] + ' ' + m[1] : String(ym));
    },

    _renderWolfSectionHtml: function(wolf) {
        // Phase-1 fallback when the static JSON is missing — link tile only.
        if (!wolf) {
            return '<div class="rounded-lg border border-slate-200 dark:border-slate-700 p-4 bg-slate-50/50 dark:bg-slate-800/40">' +
                '<div class="text-sm font-semibold text-slate-700 dark:text-slate-200 mb-1">' +
                    'Third-Party CPA Attestations (Wolf &amp; Company)' +
                '</div>' +
                '<div class="text-xs text-slate-500 dark:text-slate-400 mb-3">' +
                    'AICPA-standards monthly examination engagements · ' +
                    '<a href="https://docs.apyx.fi/collateral-and-custody/third-party-attestation" ' +
                        'target="_blank" rel="noopener noreferrer" ' +
                        'class="text-blue-600 hover:underline">' +
                        'View attestations &rarr; docs.apyx.fi/collateral-and-custody/third-party-attestation' +
                    '</a>' +
                '</div>' +
            '</div>';
        }

        var auditor = wolf.auditor || {};
        var reports = Array.isArray(wolf.reports) ? wolf.reports : [];

        // Auditor identity row.
        var auditorLine =
            '<div class="text-xs text-slate-500 dark:text-slate-400 mb-3">' +
                '<strong class="text-slate-700 dark:text-slate-200">' + (auditor.name || 'Wolf & Company, P.C.') + '</strong>' +
                ' — ' + (auditor.standard || 'AICPA attestation standards') + ' examinations · ' +
                (auditor.city || 'Boston, MA') +
                (auditor.affiliation ? ' · ' + auditor.affiliation + ' member' : '') +
                (wolf.issuer_entity ? ' · Issuer entity: <span class="font-medium">' + wolf.issuer_entity + '</span>' : '') +
            '</div>';

        // ⚠️ THIS PILL ACCUSED AN AUDIT FIRM OF A CADENCE IT DID NOT MISS.
        // It read "Stale — 119d since April 2026", computed correctly from the
        // newest row in this file. But the file is MANUALLY MAINTAINED, was
        // seeded 2026-05-20 from a riskAnalyst handoff covering March + April,
        // and was never extended — while our own issuer axis records the May,
        // June and July 2026 opinions as published, the July one signed
        // 2026-08-12 on a ~12-day lag, with the PDF read directly on 2026-09-10.
        //
        // ⚠️ THE ENUMERATION NEVER CLAIMED TO BE COMPLETE; the renderer inferred
        // "latest published" from "latest enumerated" and printed the difference
        // as a finding about someone else's conduct. On a panel naming a firm and
        // an issuer, that is the costliest direction to be wrong in.
        // `enumeration` now declares the file's own scope, so a real lapse still
        // pages and a stale FILE does not masquerade as one.
        var enumInfo = wolf.enumeration || {};
        var recordIncomplete = enumInfo.is_complete_record === false ||
            (enumInfo.known_published_through && enumInfo.complete_through &&
             enumInfo.known_published_through > enumInfo.complete_through);

        var latest = reports[0] || null;
        var freshState = 'unknown';
        var freshLabel = 'No reports';
        if (recordIncomplete) {
            // Not a verdict — a statement about what is listed below.
            freshState = 'unknown';
            freshLabel = 'Partial record' +
                (enumInfo.known_published_through
                    ? ' — published through ' + ApyxRenderer._periodLabel(enumInfo.known_published_through)
                    : '');
        } else if (latest && latest.signed_date) {
            var ageDays = (Date.now() - new Date(latest.signed_date).getTime()) / 86400000;
            if (ageDays <= 35)      { freshState = 'ok';       freshLabel = 'Latest: ' + latest.period; }
            else if (ageDays <= 45) { freshState = 'warn';     freshLabel = 'Latest: ' + latest.period + ' (' + Math.round(ageDays) + 'd ago)'; }
            else                    { freshState = 'critical'; freshLabel = 'Stale — ' + Math.round(ageDays) + 'd since ' + latest.period; }
        }

        // Reports table.
        function totalForReport(r) {
            if (!r || !r.balances) return null;
            var dates = Object.keys(r.balances).sort();
            if (dates.length === 0) return null;
            var last = r.balances[dates[dates.length - 1]];
            return last && last.total_securities != null ? last.total_securities :
                   last && last.total != null            ? last.total :
                   null;
        }
        function snapshotDate(r) {
            if (!r || !r.balances) return '—';
            var dates = Object.keys(r.balances).sort();
            return dates.length ? dates[dates.length - 1] : '—';
        }
        function scopePill(scope) {
            if (scope === 'full_balance') {
                return '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-800">full-scope</span>';
            }
            if (scope === 'securities_only') {
                return '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-800">securities-only</span>';
            }
            return '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-700">' + (scope || '—') + '</span>';
        }

        var rowsHtml = reports.map(function(r) {
            var total = totalForReport(r);
            var snap = snapshotDate(r);
            var pdfCell = r.pdf_url ?
                '<a href="' + r.pdf_url + '" target="_blank" rel="noopener noreferrer" ' +
                    'class="text-blue-600 hover:underline text-xs">PDF &uarr;</a>' :
                '<span class="text-slate-400">—</span>';
            return '<tr>' +
                '<td class="font-medium">' + (r.period || '—') + '</td>' +
                '<td>' + scopePill(r.scope) + '</td>' +
                '<td class="text-right font-mono">' + (total != null ? CommonRenderer.formatCurrencyExact(total) : '—') + '</td>' +
                '<td class="text-xs text-slate-500">' + snap + '</td>' +
                '<td class="text-xs text-slate-500">' + (r.signed_date || '—') + '</td>' +
                '<td>' + pdfCell + '</td>' +
            '</tr>';
        }).join('');

        var tableBlock =
            '<div class="data-table-scroll">' +
                '<table class="data-table">' +
                    '<thead><tr>' +
                        '<th>Period</th>' +
                        '<th>Scope</th>' +
                        '<th class="text-right">Snapshot total</th>' +
                        '<th>Snapshot date</th>' +
                        '<th>Signed</th>' +
                        '<th>PDF</th>' +
                    '</tr></thead>' +
                    '<tbody>' + rowsHtml + '</tbody>' +
                '</table>' +
            '</div>';

        // STRC vs STRCx breakout — only when the latest report is securities-only
        // and carries the split. Surfaces the figures the Accountable feed hides.
        var breakoutBlock = '';
        if (latest && latest.scope === 'securities_only' && latest.balances) {
            var dates = Object.keys(latest.balances).sort();
            var last = latest.balances[dates[dates.length - 1]] || {};
            if (last.STRC != null || last.STRCx != null) {
                breakoutBlock =
                    '<div class="mt-3 text-xs text-slate-600 dark:text-slate-300">' +
                        '<strong>Latest STRC-family breakout (' + dates[dates.length - 1] + '):</strong> ' +
                        'STRC <span class="font-mono">' + CommonRenderer.formatCurrencyExact(last.STRC || 0) + '</span> · ' +
                        'STRCx <span class="font-mono">' + CommonRenderer.formatCurrencyExact(last.STRCx || 0) + '</span>' +
                        (last.SATA != null ? ' · SATA <span class="font-mono">' + CommonRenderer.formatCurrencyExact(last.SATA) + '</span>' : '') +
                        ' <span class="text-slate-400">(Wolf-attested; the public Accountable feed bundles STRC + STRCx into a single STRC figure)</span>' +
                    '</div>';
            }
        }

        // ⚠️ I REMOVED THIS CLAIM AND I WAS WRONG TO. Finding the staleness pill
        // false, I retracted the cash-coverage sentence beside it on the same
        // momentum — but the two rested on DIFFERENT evidence and only one was
        // wrong. riskAnalyst read all five opinion PDFs on 2026-09-14: April, May,
        // June and July all carry the identical "limited to … Marketable Preferred
        // Equity Securities (STRC, SATA) / On-Chain Tokenized Securities (STRCx)"
        // criteria clause. Cash, stablecoin and dividends-in-motion appear in March
        // and in nothing after it. ⚠️ The conservative render was suppressing a TRUE
        // and CONTINUING finding about ~43.6% of the reserve — the cost of
        // over-correcting is a silence that reads as an all-clear.
        //
        // Now DERIVED from the scope fields rather than asserted, so it retires
        // itself the moment a full_balance report lands instead of needing an edit.
        var lastFull = null, lastFullIdx = -1;
        for (var li = 0; li < reports.length; li++) {
            if (reports[li].scope === 'full_balance') { lastFull = reports[li]; lastFullIdx = li; break; }
        }
        var firstNarrow = (lastFullIdx > 0) ? reports[lastFullIdx - 1] : null;
        var narrowRunLength = (lastFullIdx > 0) ? lastFullIdx : 0;

        // SATA reaching zero and staying there: the examined leg collapsing to a
        // single issuer. Read off the balances, oldest first.
        var sataZeroFrom = null;
        var chron = reports.slice().reverse();
        for (var ci = 0; ci < chron.length; ci++) {
            var bal = chron[ci].balances || {};
            var ds = Object.keys(bal).sort();
            for (var dj = 0; dj < ds.length; dj++) {
                var sata = bal[ds[dj]].SATA;
                if (sata == null) continue;
                if (sata === 0 && sataZeroFrom === null) sataZeroFrom = ds[dj];
                else if (sata > 0) sataZeroFrom = null;  // reset: only a standing run counts
            }
        }

        // Scope-regression warning. ⚠️ THE GUARD USED TO REQUIRE THE NARROWING TO
        // SIT BETWEEN THE TWO NEWEST ROWS (`reports[1].scope === 'full_balance'`).
        // That held only while April and March were the entire file — adding May,
        // June and July would have made reports[1] securities_only and DROPPED THE
        // WARNING ENTIRELY, retiring a live finding as a side effect of filling in
        // data. A regression is "latest is narrow and some earlier report was
        // wide", not "the last two rows differ".
        var scopeWarning = '';
        if (latest && latest.scope === 'securities_only' && lastFull && firstNarrow) {
            scopeWarning =
                '<div class="risk-flag risk-warning mt-3">' +
                    '<strong>⚠ Scope regression:</strong> ' +
                    'narrowed to securities only in ' + firstNarrow.period + ' — cash, stablecoin and ' +
                    'dividends-in-motion (covered in ' + lastFull.period + ') all dropped out' +
                    (narrowRunLength > 1
                        ? ', and <strong>every examination since has kept that scope (' +
                          narrowRunLength + ' consecutive reports through ' + latest.period + ')</strong>'
                        : '') +
                    '. The largest reserve component (Cash &amp; Equivalents) has no CPA-firm coverage ' +
                    'for any date after ' + snapshotDate(lastFull) + '.' +
                    (sataZeroFrom
                        ? ' <strong>SATA has been examined at $0 since ' + sataZeroFrom + '</strong>, so the ' +
                          'examined securities leg is now STRC plus its own on-chain wrapper (STRCx) and ' +
                          'nothing else — a single-issuer leg.'
                        : '') +
                '</div>';
        }

        // Header row with auditor identity + freshness pill + landing-page link.
        var landing = wolf.landing_page || 'https://docs.apyx.fi/collateral-and-custody/third-party-attestation';
        var headerRow =
            '<div class="flex flex-wrap items-center justify-between gap-2 mb-2">' +
                '<div class="text-sm font-semibold text-slate-700 dark:text-slate-200">' +
                    'Third-Party CPA Attestations (Wolf &amp; Company)' +
                '</div>' +
                '<div class="flex items-center gap-2">' +
                    ApyxRenderer._statusPill(freshLabel, freshState) +
                    '<a href="' + landing + '" target="_blank" rel="noopener noreferrer" ' +
                        'class="text-xs text-blue-600 hover:underline">' +
                        'All attestations &uarr;' +
                    '</a>' +
                '</div>' +
            '</div>';

        // ⚠️ The notice is VISIBLE TEXT, not a tooltip. A reader who takes the
        // newest row as "the latest examination" is reading the table the way it
        // invites, so the correction has to sit where the table is read — and
        // these dashboards are embedded elsewhere, where hover does not exist.
        var partialNotice = '';
        if (recordIncomplete) {
            var through = enumInfo.known_published_through
                ? ApyxRenderer._periodLabel(enumInfo.known_published_through) : null;
            partialNotice =
                '<div class="text-xs text-slate-500 dark:text-slate-400 mt-2 leading-relaxed">' +
                    'ⓘ <strong>Partial record.</strong> This table lists the opinions enumerated in ' +
                    'the dashboard\'s own static file' +
                    (enumInfo.complete_through
                        ? ' (complete through ' + ApyxRenderer._periodLabel(enumInfo.complete_through) + ')'
                        : '') +
                    ', which is maintained by hand and is not a feed. ' +
                    (through
                        ? '<strong>Wolf &amp; Company opinions are published through ' + through +
                          '</strong> and the later ones are not listed here. '
                        : '') +
                    'The absence of a row is a gap in this file — it is not evidence that an ' +
                    'examination was missed.' +
                '</div>';
        }

        return headerRow +
            auditorLine +
            tableBlock +
            partialNotice +
            breakoutBlock +
            scopeWarning;
    },

    // ============================================================
    // §2b STRC Concentration Stress Lens
    //
    // Splits the Accountable mark-to-market baseline from relative STRC-bucket
    // downside shocks. The sibling STRC dashboard quote is shown as a price-
    // source/freshness check only; the public Apyx feed does not expose the raw
    // STRC share count needed to reprice the whole bundled STRC + STRCx bucket.
    // ============================================================
    _renderStressLens: function(specific, slug) {
        var ba = specific.backing_attestation || {};
        var split = ba.reserves_split || {};
        var supplyUsd = ba.total_supply_usd;
        var strc = split['STRC'] || 0;
        var nonStrc = (split['Cash & Equivalents'] || 0) +
                      (split['SATA'] || 0) +
                      (split['Other'] || 0);

        if (!supplyUsd || strc === 0) return '';

        var scenarios = [
            { label: 'Accountable mark',        mult: 1.00, kind: 'attested' },
            { label: 'External quote check',    mult: null, kind: 'live' },
            { label: '−5% from current mark',   mult: 0.95, kind: 'hypothetical' },
            { label: '−7% from current mark',   mult: 0.93, kind: 'hypothetical' },
            { label: '−10% from current mark',  mult: 0.90, kind: 'hypothetical' }
        ];

        var fmtUsdM = function(v) {
            var sign = v >= 0 ? '+' : '−';
            return sign + '$' + (Math.abs(v) / 1e6).toFixed(2) + 'M';
        };

        var tierClasses = function(cr) {
            if (cr >= 100) {
                return {
                    crCls: 'text-green-600',
                    badgeCls: 'bg-green-50 border-green-200'
                };
            }
            if (cr >= 90) {
                return {
                    crCls: 'text-amber-600',
                    badgeCls: 'bg-amber-50 border-amber-200'
                };
            }
            return {
                crCls: 'text-red-600',
                badgeCls: 'bg-red-50 border-red-200'
            };
        };
        var mutedClasses = {
            crCls: 'text-slate-600 dark:text-slate-300',
            badgeCls: 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700'
        };

        var cardsHtml = scenarios.map(function(sc) {
            var isLive = sc.kind === 'live';
            var backing = isLive ? null : nonStrc + strc * sc.mult;
            var cr = isLive ? null : (backing / supplyUsd) * 100;
            var buffer = isLive ? null : backing - supplyUsd;

            var classes = (sc.kind === 'attested' || sc.kind === 'hypothetical')
                ? mutedClasses
                : mutedClasses;
            var labelEmphasis = (sc.kind === 'attested')
                ? 'text-slate-700 font-semibold'
                : 'text-slate-500';
            var label = (sc.kind === 'hypothetical') ? 'If ' + sc.label : sc.label;
            var subLine = '';
            var hereIndicator = '';
            var cardId = '';
            var extraAttrs = '';
            var crHtml = isLive ? '—' : cr.toFixed(2) + '%';
            var bufferHtml = isLive ? '—' : fmtUsdM(buffer);

            if (sc.kind === 'attested') {
                subLine = '<div class="text-[10px] text-slate-400 mt-0.5">TEE MTM feed</div>';
            } else if (sc.kind === 'live') {
                cardId = ' id="apyx-stress-card-live"';
                extraAttrs =
                    ' data-supply-usd="' + supplyUsd + '"' +
                    ' data-strc-usd="' + strc + '"' +
                    ' data-nonstrc-usd="' + nonStrc + '"';
                subLine = '<div class="apyx-stress-card-live-subline text-[10px] text-slate-400 mt-0.5">loading…</div>';
                hereIndicator = '<div class="apyx-stress-card-live-here text-[10px] text-slate-500 font-medium mt-0.5 hidden"></div>';
            }

            return '<div' + cardId + extraAttrs + ' class="rounded-lg border ' + classes.badgeCls + ' p-3">' +
                '<div class="apyx-stress-card-label text-xs uppercase ' + labelEmphasis + '">' + label + '</div>' +
                subLine +
                hereIndicator +
                '<div class="apyx-stress-card-cr text-2xl font-bold ' + classes.crCls + ' mt-1">' + crHtml + '</div>' +
                '<div class="apyx-stress-card-buffer text-xs text-slate-500 mt-0.5 font-mono">' + bufferHtml + '</div>' +
            '</div>';
        }).join('');

        var methodology;
        if (slug === 'apxusd') {
            methodology =
                '<strong>Current mark anchor</strong> — scenarios are hypothetical writedown stress, not observed. ' +
                'STRC is Strategy\'s variable-rate perpetual preferred and the largest single-issuer ' +
                'concentration in Apyx\'s reserves. Accountable publishes the STRC-family bucket as a TEE-attested ' +
                'mark-to-market USD value; the public feed does not disclose the per-instrument pricing rule. ' +
                'The external quote card is a price-source / freshness check against the sibling STRC dashboard, ' +
                'not a valuation override. Downside cards shock the current Accountable STRC-family mark by ' +
                '5% / 7% / 10% to model what happens if STRC tape moves lower from here. At current composition (STRC ≈ 61% of reserves on ' +
                'the $' + (supplyUsd / 1e6).toFixed(1) + 'M supply, with a low single-digit $M absolute buffer), ' +
                'modest relative moves push CR meaningfully under par — this lens is for ' +
                'normal STRC-tape sensitivity, not tail risk. The buffer is the binding constraint: each ' +
                'card shows the resulting USD buffer, which is the figure that ultimately decides whether ' +
                'apxUSD can clear redemptions at $1. MSTR equity price and STRC dividend health ' +
                'are the leading indicators per assets/apxusd.md §Key Risk Notes.';
        } else {
            methodology =
                '<strong>Current mark anchor</strong> — scenarios are hypothetical writedown stress, not observed. ' +
                'apyUSD inherits backing through the apxUSD wrapper, so the same STRC band applies to ' +
                'your shares. Accountable publishes the STRC-family bucket as a TEE-attested mark-to-market USD value; ' +
                'the public feed does not disclose the per-instrument pricing rule. The external quote card is a ' +
                'price-source / freshness check against the sibling STRC dashboard, not a valuation override. ' +
                'Downside cards shock the current Accountable STRC-family mark by 5% / 7% / 10% to model what happens ' +
                'if STRC tape moves lower from here. Cards show ' +
                'resulting apxUSD-side collateralization and USD buffer; in stressed ' +
                'redemption your NAV per share would proportionally reflect the backing shortfall. ' +
                'MSTR equity price and STRC dividend health are the leading indicators per ' +
                'assets/apxusd.md §Key Risk Notes; the 20-day UnlockToken cooldown amplifies this — by ' +
                'the time you can exit, the underlying may have moved further than any card on the grid shows.';
        }

        return '<div class="panel">' +
            '<div class="panel-title">Concentration Stress Lens — STRC writedown scenarios</div>' +
            '<div id="apyx-strc-live-anchor" class="text-xs text-slate-500 leading-relaxed mt-2">' +
                'STRC secondary price loading…' +
            '</div>' +
            '<div class="grid grid-cols-2 md:grid-cols-5 gap-3 mt-4">' +
                cardsHtml +
            '</div>' +
            '<div class="text-xs text-slate-500 italic leading-relaxed mt-4 pt-3 border-t border-slate-200">' +
                methodology +
            '</div>' +
        '</div>';
    },

    _loadStressLensStrcAnchor: function() {
        var target = document.getElementById('apyx-strc-live-anchor');
        var liveCard = document.getElementById('apyx-stress-card-live');
        if (!target && !liveCard) return;
        var nocache = Math.floor(Date.now() / 60000);

        var fmtUsdM = function(v) {
            var sign = v >= 0 ? '+' : '−';
            return sign + '$' + (Math.abs(v) / 1e6).toFixed(2) + 'M';
        };
        var tierClasses = function(cr) {
            if (cr >= 100) {
                return {
                    crCls: 'text-green-600',
                    badgeCls: 'bg-green-50 border-green-200'
                };
            }
            if (cr >= 90) {
                return {
                    crCls: 'text-amber-600',
                    badgeCls: 'bg-amber-50 border-amber-200'
                };
            }
            return {
                crCls: 'text-red-600',
                badgeCls: 'bg-red-50 border-red-200'
            };
        };
        var setLiveUnavailable = function() {
            if (!liveCard) return;
            var sub = liveCard.querySelector('.apyx-stress-card-live-subline');
            var crEl = liveCard.querySelector('.apyx-stress-card-cr');
            var bufEl = liveCard.querySelector('.apyx-stress-card-buffer');
            var here = liveCard.querySelector('.apyx-stress-card-live-here');
            if (sub) {
                sub.innerHTML = 'Market mark unavailable — <a href="?asset=strc" class="text-blue-500 hover:underline">STRC dashboard &rarr;</a>';
            }
            if (crEl) crEl.textContent = '—';
            if (bufEl) bufEl.textContent = '—';
            if (here) {
                here.textContent = '';
                here.classList.add('hidden');
            }
        };

        Promise.all([
            fetch('data/strc_backing.json?nocache=' + nocache)
                .then(function(r) { return r.ok ? r.json() : null; })
                .catch(function() { return null; })
        ]).then(function(results) {
            var strcData = results[0];
            var secondary = strcData && strcData.tradfi && strcData.tradfi.strc_secondary;
            var price = secondary ? Number(secondary.price_usd) : NaN;
            if (!secondary || secondary.price_usd == null || !isFinite(price)) {
                if (target) {
                    target.innerHTML =
                        'STRC secondary price unavailable; scenario cards remain hypothetical writedown marks. ' +
                        '<a href="?asset=strc" class="text-blue-500 hover:underline">STRC dashboard &rarr;</a>';
                }
                setLiveUnavailable();
                return;
            }

            var bps = secondary.discount_to_par_bps;
            var bpsTxt = '';
            if (bps != null) {
                bpsTxt = ' (' + (bps > 0 ? '+' : '') + bps + ' bps to par)';
            }
            if (target) {
                var isRegularSession = secondary.market_session === 'regular';
                var quoteLabel = secondary.quote_label || (isRegularSession ? 'Live market quote' : 'Latest market quote');
                // Same STRC quote, same venue problem — see CommonRenderer.sanitizeQuoteDetail.
                var cleanDetail = CommonRenderer.sanitizeQuoteDetail(secondary.quote_detail);
                var quoteDetail = cleanDetail ? ' · ' + cleanDetail : '';
                target.innerHTML =
                    quoteLabel + ': STRC <span class="font-mono font-semibold text-slate-700 dark:text-slate-200">$' +
                    price.toFixed(2) + '</span>' + bpsTxt +
                    quoteDetail +
                    ' · <a href="?asset=strc" class="text-blue-500 hover:underline">STRC dashboard &rarr;</a>';
            }

            if (liveCard) {
                var supplyUsd = Number(liveCard.getAttribute('data-supply-usd'));
                var strcUsd = Number(liveCard.getAttribute('data-strc-usd'));
                var nonStrcUsd = Number(liveCard.getAttribute('data-nonstrc-usd'));
                if (!isFinite(supplyUsd) || !isFinite(strcUsd) || !isFinite(nonStrcUsd)) {
                    setLiveUnavailable();
                    return;
                }

                var liveBacking = nonStrcUsd + strcUsd;
                var liveCr = (liveBacking / supplyUsd) * 100;
                var liveBuffer = liveBacking - supplyUsd;
                var cls = tierClasses(liveCr);
                liveCard.className = 'rounded-lg border bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 p-3';
                var crEl = liveCard.querySelector('.apyx-stress-card-cr');
                var bufEl = liveCard.querySelector('.apyx-stress-card-buffer');
                var sub = liveCard.querySelector('.apyx-stress-card-live-subline');
                var here = liveCard.querySelector('.apyx-stress-card-live-here');
                var labelEl = liveCard.querySelector('.apyx-stress-card-label');
                var isLiveSession = secondary.market_session === 'regular';
                if (labelEl) labelEl.textContent = 'External quote check';
                if (crEl) {
                    crEl.className = 'apyx-stress-card-cr text-2xl font-bold ' + cls.crCls + ' mt-1';
                    crEl.textContent = liveCr.toFixed(2) + '%';
                }
                if (bufEl) bufEl.textContent = fmtUsdM(liveBuffer);
                if (sub) sub.textContent = '$' + price.toFixed(2) + ' · ' + (isLiveSession ? 'live STRC quote' : 'latest STRC quote');
                if (here) {
                    here.textContent = 'Accountable bucket already MTM; raw units not public';
                    here.classList.remove('hidden');
                }
            }
        });
    },

    // ============================================================
    // §2c External Watch — STRC leading indicators
    //
    // Pairs with the Stress Lens above. Stress Lens shows hypothetical
    // writedowns; this panel surfaces the observed inputs a reader should
    // check to anticipate which scenario is moving toward realized. Per
    // assets/apxusd.md §Key Risk Notes: MSTR equity price, STRC's
    // monthly-reset dividend rate, Strategy's 10-Q filing cadence.
    //
    // R12.minimal: three click-through tiles, no live data. Upgradeable
    // in-place to value-and-context displays if demand emerges.
    // ============================================================
    _renderExternalWatch: function(specific, slug) {
        var tiles = [
            {
                label: 'MSTR price',
                source: 'Yahoo Finance',
                href: 'https://finance.yahoo.com/quote/MSTR',
                why: 'Strategy\'s underlying equity. Drawdown is the binding stress trigger for STRC.'
            },
            {
                label: 'STRC dividend rate',
                source: 'Strategy IR',
                href: 'https://www.strategy.com/investor-relations',
                why: 'Monthly-reset variable-rate preferred. Watch for moves outside the historical 11–15% band.'
            },
            {
                label: 'Strategy 10-Q filings',
                source: 'SEC EDGAR',
                href: 'https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=0001050446&type=10-Q',
                why: 'Quarterly disclosure of BTC holdings, STRC outstanding, and dividend coverage.'
            }
        ];

        var tilesHtml = tiles.map(function(t) {
            return '<a href="' + t.href + '" target="_blank" rel="noopener noreferrer" ' +
                   'class="block rounded-lg border border-slate-200 dark:border-slate-700 p-3 ' +
                   'hover:border-blue-400 hover:bg-blue-50 dark:hover:bg-slate-700 transition-colors">' +
                '<div class="flex items-baseline justify-between gap-2">' +
                    '<div class="text-sm font-semibold text-slate-800 dark:text-slate-200">' + t.label + '</div>' +
                    '<div class="text-xs text-blue-600 dark:text-blue-400">' + t.source + ' &#8599;</div>' +
                '</div>' +
                '<div class="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">' + t.why + '</div>' +
            '</a>';
        }).join('');

        return '<div class="panel">' +
            '<div class="panel-title">External Watch <span class="text-xs font-normal text-slate-500">— STRC leading indicators</span></div>' +
            '<div class="grid grid-cols-1 md:grid-cols-3 gap-3 mt-4">' +
                tilesHtml +
            '</div>' +
            '<div class="text-xs text-slate-500 italic leading-relaxed mt-4 pt-3 border-t border-slate-200">' +
                'These are the report\'s named leading indicators for STRC concentration risk ' +
                '(see assets/apxusd.md §Key Risk Notes). They sit alongside the Stress Lens above ' +
                'to let you correlate observed inputs with hypothetical writedown scenarios — ' +
                'e.g. a sharp MSTR drawdown or STRC rate cut should move the relevant Stress Lens ' +
                'scenarios from hypothetical toward "watch closely." Links open in a new tab.' +
            '</div>' +
        '</div>';
    },

    _renderReservesDonut: function(specific, slug) {
        var ctx = document.getElementById('apyx-reserves-donut');
        if (!ctx || typeof Chart === 'undefined') return;
        var ba = specific.backing_attestation || {};
        var split = ba.reserves_split || {};
        // Inventory is net-zero (minted-but-unsold, burnable) — exclude it so the
        // composition donut shows real backing weights (STRC ~74%, not diluted).
        var order = ['Cash & Equivalents', 'STRC', 'Protocol Owned Liquidity', 'SATA', 'Other'];
        Object.keys(split).forEach(function(k) { if (order.indexOf(k) < 0 && k !== 'Inventory') order.push(k); });
        var labels = order.filter(function(k) { return split[k] != null && split[k] > 0; });
        var values = labels.map(function(k) { return split[k]; });
        var colors = labels.map(function(k) { return APYX_RESERVES_COLORS[k] || '#94a3b8'; });

        if (window._apyxReservesDonut) window._apyxReservesDonut.destroy();
        window._apyxReservesDonut = new Chart(ctx, {
            type: 'doughnut',
            data: {
                labels: labels,
                datasets: [{ data: values, backgroundColor: colors, borderWidth: 0 }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                cutout: '55%',
                plugins: {
                    legend: { display: true, position: 'bottom', labels: { boxWidth: 10, font: { size: 11 } } },
                    tooltip: {
                        callbacks: {
                            label: function(c) {
                                var total = c.dataset.data.reduce(function(a, b) { return a + b; }, 0);
                                var pct = total > 0 ? (c.raw / total * 100).toFixed(2) : '0.00';
                                return c.label + ': ' + CommonRenderer.formatCurrencyExact(c.raw) + ' (' + pct + '%)';
                            }
                        }
                    }
                }
            }
        });
    },

    _renderAttestationTimeline: function(specific, slug) {
        var ctx = document.getElementById('apyx-attestation-timeline');
        if (!ctx || typeof Chart === 'undefined') return;
        var ba = specific.backing_attestation || {};
        var timeline = ba.timeline || [];
        if (timeline.length < 2) {
            ctx.parentElement.innerHTML = '<div class="text-xs text-slate-400 italic">Timeline data unavailable.</div>';
            return;
        }
        var labels = timeline.map(function(p) {
            // ts is millis-as-string; date field is already a YYYY-MM-DD string.
            return new Date(Number(p.ts));
        });
        var supplySeries = timeline.map(function(p) { return p.supply; });
        var reservesSeries = timeline.map(function(p) { return p.reserves; });
        var collatSeries = timeline.map(function(p) {
            return (p.supply > 0) ? (p.reserves / p.supply * 100) : null;
        });

        if (window._apyxAttestationTimeline) window._apyxAttestationTimeline.destroy();
        window._apyxAttestationTimeline = new Chart(ctx, {
            data: {
                labels: labels,
                datasets: [
                    {
                        type: 'line',
                        label: 'Supply (USD)',
                        data: supplySeries,
                        borderColor: '#3b82f6',
                        backgroundColor: 'rgba(59, 130, 246, 0.08)',
                        fill: false,
                        tension: 0.25,
                        pointRadius: 0,
                        borderWidth: 2,
                        yAxisID: 'y'
                    },
                    {
                        type: 'line',
                        label: 'Reserves (USD)',
                        data: reservesSeries,
                        borderColor: '#22c55e',
                        backgroundColor: 'rgba(34, 197, 94, 0.08)',
                        fill: false,
                        tension: 0.25,
                        pointRadius: 0,
                        borderWidth: 2,
                        yAxisID: 'y'
                    },
                    {
                        type: 'line',
                        label: 'Collateralization (%)',
                        data: collatSeries,
                        borderColor: '#a855f7',
                        backgroundColor: 'transparent',
                        borderDash: [4, 3],
                        tension: 0.25,
                        pointRadius: 0,
                        borderWidth: 1.5,
                        yAxisID: 'yPct'
                    }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    x: {
                        type: 'time',
                        time: { unit: 'day', displayFormats: { day: 'MMM d' } },
                        grid: { display: false },
                        ticks: { maxTicksLimit: 8, font: { size: 11 } }
                    },
                    y: {
                        position: 'left',
                        grid: { color: '#f1f5f9' },
                        ticks: {
                            font: { size: 11 },
                            callback: function(v) {
                                if (Math.abs(v) >= 1e6) return '$' + (v / 1e6).toFixed(0) + 'M';
                                if (Math.abs(v) >= 1e3) return '$' + (v / 1e3).toFixed(0) + 'K';
                                return '$' + v;
                            }
                        }
                    },
                    yPct: {
                        position: 'right',
                        grid: { display: false },
                        suggestedMin: 99,
                        suggestedMax: 102,
                        ticks: {
                            font: { size: 11 },
                            callback: function(v) { return v.toFixed(2) + '%'; }
                        }
                    }
                },
                plugins: {
                    legend: { display: true, position: 'top', labels: { boxWidth: 12, font: { size: 11 } } },
                    tooltip: {
                        callbacks: {
                            label: function(c) {
                                if (c.dataset.yAxisID === 'yPct') {
                                    return c.dataset.label + ': ' + (c.raw != null ? c.raw.toFixed(3) + '%' : '—');
                                }
                                return c.dataset.label + ': ' + CommonRenderer.formatCurrencyExact(c.raw);
                            }
                        }
                    }
                },
                interaction: { intersect: false, mode: 'index' }
            }
        });
    },

    // ============================================================
    // §2b Peg Performance (apxUSD)
    //
    // Surface market-price drift vs the $1 theoretical for apxUSD. Conditionally
    // hidden (replaced with a placeholder note) when peg.market_price is null —
    // the source feed (peg_tracker_latest_usd.json) doesn't yet carry the
    // Apyx tokens, so the analyzer emits an empty peg block.
    // ============================================================
    // ============================================================
    // §4 Liquidity (consolidated parent — apxUSD + apyUSD)
    //
    // One panel mapped to the report's "Liquidity" axis, replacing the
    // prior per-asset pair (apxUSD: Peg Performance + Secondary Liquidity;
    // apyUSD: Secondary Market + Secondary Liquidity, with APY tiles relocated
    // to the Yield Trajectory panel where they belong). Sub-sections render
    // summary → detail: Derived Score (summary tile + components reveal)
    // → Peg Performance / Discount to NAV → Secondary Market Depth.
    // Mirrors saturn.js's consolidation (commits c578741e + 1a640777).
    // ============================================================
    _renderLiquidity: function(specific, s, slug) {
        var divider = '<div class="border-t border-slate-200 pt-6 mt-6"></div>';
        var html = '<div class="panel">' +
            '<div class="panel-title">Liquidity</div>' +
            ApyxRenderer._renderLiquidityScoreSection(specific, s, slug);

        // Peg sub-section: the common 5-axis Peg section now owns apxUSD's
        // market price / premium-discount / peg-history chart (market-basis).
        // Only apyUSD keeps a sub-section here — its contract-NAV-vs-Curve-market
        // "Discount to NAV" (redemption-cooldown story) is a distinct metric the
        // common Peg card (CoinGecko premium/discount) does not cover.
        if (slug === 'apyusd') {
            html += divider +
                '<h3 class="text-sm font-semibold text-slate-900 mt-0 mb-3">Discount to NAV</h3>' +
                ApyxRenderer._renderApyusdDiscountBody(specific);
        }

        html += divider +
            '<h3 class="text-sm font-semibold text-slate-900 mt-0 mb-3">Secondary Market Depth</h3>' +
            ApyxRenderer._renderLiquidityDepthSection(specific, slug) +
        '</div>';
        return html;
    },

    // Score sub-section — live-derived liquidity score + its component breakdown
    // (the "How this score is computed" reveal). No editorial reference: the
    // score is fully derivable (depth + peg + venues) and recomputed each
    // refresh, so the dashboard shows the live number only — qualitative
    // judgment lives in the linked report, not a stale-prone constant here.
    _renderLiquidityScoreSection: function(specific, s, slug) {
        var ld = (s && s.liquidity_depth_derived) || null;
        if (!ld) {
            return '<div class="risk-flag" style="background:#f1f5f9;color:#475569;border-left:4px solid #94a3b8;">' +
                '<strong>Liquidity derivation pending.</strong> Formula codified, awaiting analyzer wire-up. ' +
                'See <span class="font-mono">specs/handoffs/apyx-liquidity-derivation-pegtracker.md</span>.' +
            '</div>';
        }

        var derived = ld.score;
        var derivedTxt = (derived != null) ? derived.toFixed(1) + ' / 10' : '—';

        var comp = ld.components || {};

        // Pull Curve pool TVL for the depth-tier context "capped to 5% × $X
        // Curve TVL". apxUSD uses Curve apxUSD/USDC; apyUSD uses Curve
        // apyUSD/apxUSD as its analyzer-anchor pair.
        var pools = (specific.liquidity || {}).pools || [];
        var curvePair = (slug === 'apxusd') ? 'apxUSD/USDC' : 'apyUSD/apxUSD';
        var curvePool = null;
        for (var i = 0; i < pools.length; i++) {
            var p = pools[i];
            if (p.venue === 'curve' && p.pair && p.pair.indexOf(curvePair) >= 0) {
                curvePool = p;
                break;
            }
        }
        var poolTvl = curvePool ? curvePool.depth_usd : null;

        function fmtUsdShort(v) {
            if (v == null) return '—';
            if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
            if (v >= 1e3) return '$' + (v / 1e3).toFixed(0) + 'K';
            return '$' + v.toFixed(0);
        }
        function fmtAdj(v) {
            if (v == null) return '—';
            if (v === 0) return '0.0';
            return (v > 0 ? '+' : '−') + Math.abs(v).toFixed(1);
        }
        function adjCls(v) {
            if (v == null) return 'text-slate-500';
            if (v === 0) return 'text-slate-600';
            return v > 0 ? 'text-emerald-700' : 'text-red-600';
        }

        var rows = [
            {
                label: 'Depth tier',
                value: comp.depth_tier != null ? comp.depth_tier.toFixed(1) : '—',
                valueCls: 'text-slate-800',
                context: (comp.effective_max_under_25bps_usd != null ?
                          fmtUsdShort(comp.effective_max_under_25bps_usd) + ' under 25 bps' :
                          '—') +
                         (poolTvl != null ?
                          ', capped to 5% × ' + fmtUsdShort(poolTvl) + ' Curve TVL' :
                          '')
            },
            {
                label: 'Peg band 30d',
                value: fmtAdj(comp.peg_adj),
                valueCls: adjCls(comp.peg_adj),
                context: (comp.peg_band_30d_bps != null ?
                          comp.peg_band_30d_bps.toFixed(2) + ' bps over window' :
                          '—') +
                         (comp.peg_band_30d_partial === true ?
                          ' · <em>partial 30d window</em>' :
                          '')
            },
            {
                label: 'Venues ≥ $1M TVL',
                value: fmtAdj(comp.venue_adj),
                valueCls: adjCls(comp.venue_adj),
                context: (comp.deep_venues_count != null ?
                          comp.deep_venues_count + ' deep venue' + (comp.deep_venues_count === 1 ? '' : 's') :
                          '—')
            },
            {
                label: 'Turnover (24h vol / TVL)',
                value: fmtAdj(comp.turnover_adj),
                valueCls: adjCls(comp.turnover_adj),
                context: comp.turnover_ratio_24h != null ? (comp.turnover_ratio_24h * 100).toFixed(1) + '%' : '—'
            },
            {
                label: 'Pool / supply ratio',
                value: fmtAdj(comp.pool_adj),
                valueCls: adjCls(comp.pool_adj),
                context: comp.pool_supply_ratio != null ? (comp.pool_supply_ratio * 100).toFixed(1) + '%' : '—'
            }
        ];

        var compRows = rows.map(function(r) {
            return '<tr>' +
                '<td class="font-medium text-slate-700">' + r.label + '</td>' +
                '<td class="text-right font-mono ' + r.valueCls + '">' + r.value + '</td>' +
                '<td class="text-xs text-slate-500">' + r.context + '</td>' +
            '</tr>';
        }).join('');

        var scoreHeader =
            '<div class="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">' +
                '<div>' +
                    '<h3 class="text-sm font-semibold text-slate-900" style="margin:0;">Derived Score</h3>' +
                    '<div class="text-xs text-slate-500 mt-1">Live metric — recomputed each refresh from depth · peg · venues</div>' +
                '</div>' +
                '<div class="text-2xl font-bold text-slate-800 sm:text-right whitespace-nowrap">' + derivedTxt + '</div>' +
            '</div>';

        var componentsReveal =
            '<details class="mt-3 group">' +
                '<summary class="cursor-pointer text-xs font-medium text-blue-700 hover:text-blue-900 select-none" style="list-style:none;">' +
                    '<span class="inline-block transform group-open:rotate-90 transition-transform">▶</span> How this score is computed' +
                '</summary>' +
                '<div class="mt-3 data-table-scroll">' +
                    '<table class="data-table">' +
                        '<thead><tr>' +
                            '<th>Component</th>' +
                            '<th class="text-right">Contribution</th>' +
                            '<th>Detail</th>' +
                        '</tr></thead>' +
                        '<tbody>' + compRows + '</tbody>' +
                    '</table>' +
                '</div>' +
                '<div class="text-xs text-slate-500 italic leading-relaxed mt-3">' +
                    'Pure-data formula — observed depth + peg behavior + venue diversification. ' +
                    'Permissioning and addressable-universe constraints score in the <strong>Issuer</strong> axis, not here.' +
                '</div>' +
            '</details>';

        return scoreHeader + componentsReveal;
    },

    // Discount-to-NAV body for apyUSD. Contract NAV vs Curve market price
    // (apyUSD/apxUSD) — no APY tile row; the Yield Trajectory panel is the
    // canonical home for yield metrics, this sub-section covers exit cost.
    // Field reads use Layer-1 names with a fallback to legacy:
    //   dex_market_price ?? dex_implied_nav
    //   market_discount_pct ?? nav_spread_pct
    _renderApyusdDiscountBody: function(specific) {
        var vs = specific.vault_state || {};
        var contractNav = vs.nav;
        var marketPrice = (vs.dex_market_price != null) ? vs.dex_market_price : vs.dex_implied_nav;
        var discountPct = (vs.market_discount_pct != null) ? vs.market_discount_pct : vs.nav_spread_pct;

        var state = ApyxRenderer._pegStatusClass(discountPct, 'apyusd');
        var discountCls = ApyxRenderer._pegPctClass(state);

        var contractTxt = (contractNav != null) ? contractNav.toFixed(4) : '—';
        var marketTxt = (marketPrice != null) ? marketPrice.toFixed(4) : '—';

        var contractUnit = (contractNav != null) ?
            '<span class="text-xs text-slate-400 font-normal ml-1">apxUSD/share</span>' : '';
        var marketUnit = (marketPrice != null) ?
            '<span class="text-xs text-slate-400 font-normal ml-1">apxUSD/share</span>' : '';

        var statCards =
            '<div class="grid grid-cols-1 md:grid-cols-3 gap-3 mt-4">' +
                '<div class="summary-card"><div class="card-label">Contract NAV</div>' +
                    '<div class="card-value">' + contractTxt + contractUnit + '</div>' +
                    '<div class="text-xs text-slate-400 mt-1">on-chain ERC-4626 share price</div></div>' +
                '<div class="summary-card"><div class="card-label">Market Price</div>' +
                    '<div class="card-value">' + marketTxt + marketUnit + '</div>' +
                    '<div class="text-xs text-slate-400 mt-1">Curve apyUSD/apxUSD spot, apxUSD/share</div></div>' +
                '<div class="summary-card"><div class="card-label">Market Discount</div>' +
                    '<div class="card-value ' + discountCls + '">' + ApyxRenderer._pegPctText(discountPct) + '</div>' +
                    '<div class="mt-1">' + ApyxRenderer._statusPill(ApyxRenderer._pegStatusLabel(state), state) + '</div></div>' +
            '</div>';

        var trajectoryBlock =
            '<div class="mt-4">' +
                '<div class="text-sm font-semibold text-slate-700 mb-2">Market price vs contract NAV (7 days)</div>' +
                '<div style="height: 320px; position: relative;">' +
                    '<canvas id="apyx-market-price-trajectory"></canvas>' +
                '</div>' +
            '</div>';

        var discountChartBlock =
            '<div class="mt-4">' +
                '<div class="text-sm font-semibold text-slate-700 mb-2">Market discount over time</div>' +
                '<div style="height: 200px; position: relative;">' +
                    '<canvas id="apyx-market-discount"></canvas>' +
                '</div>' +
            '</div>';

        var methodology =
            '<div class="text-xs text-slate-500 italic leading-relaxed mt-4 pt-3 border-t border-slate-200">' +
                'Contract NAV is the on-chain ERC-4626 share price (how many apxUSD each apyUSD share ' +
                'represents). Market Price is the live Curve apyUSD/apxUSD spot — what the secondary ' +
                'market actually pays for one share right now. A persistent market discount typically ' +
                'reflects arb-bounded redemption inefficiency from the 20-day UnlockToken cooldown ' +
                '(arbs can\'t close the gap atomically), not a peg break. Reference bands are widened ' +
                'vs the apxUSD true-peg panel — ±50 bps healthy / ±100 bps watch / ±200 bps stress — ' +
                'because the cooldown imposes a structural discount floor of roughly −40 bps that is ' +
                'not stress and should not alert.' +
            '</div>';

        return statCards + trajectoryBlock + discountChartBlock + methodology;
    },

    _pegBandAnnotations: function(slug) {
        if (slug !== 'apyusd') return CommonRenderer.pegBandAnnotations();
        // apyUSD bands are 2× the apxUSD true-peg bands.
        // ±50 bps healthy / ±100 bps watch / ±200 bps stress.
        return {
            healthyBand:   { type: 'box', yMin: -0.50, yMax: 0.50,  backgroundColor: 'rgba(34, 197, 94, 0.07)', borderWidth: 0 },
            watchBandPos:  { type: 'box', yMin: 0.50,  yMax: 1.00,  backgroundColor: 'rgba(245, 158, 11, 0.06)', borderWidth: 0 },
            watchBandNeg:  { type: 'box', yMin: -1.00, yMax: -0.50, backgroundColor: 'rgba(245, 158, 11, 0.06)', borderWidth: 0 },
            stressBandPos: { type: 'box', yMin: 1.00,  yMax: 2.00,  backgroundColor: 'rgba(239, 68, 68, 0.06)', borderWidth: 0 },
            stressBandNeg: { type: 'box', yMin: -2.00, yMax: -1.00, backgroundColor: 'rgba(239, 68, 68, 0.06)', borderWidth: 0 },
            line50pos:  { type: 'line', yMin: 0.50,  yMax: 0.50,  borderColor: '#22c55e', borderWidth: 1, borderDash: [3, 3], label: { content: '+50 bps',  display: true, position: 'end', font: { size: 9 }, color: '#16a34a' } },
            line50neg:  { type: 'line', yMin: -0.50, yMax: -0.50, borderColor: '#22c55e', borderWidth: 1, borderDash: [3, 3], label: { content: '-50 bps',  display: true, position: 'end', font: { size: 9 }, color: '#16a34a' } },
            line100pos: { type: 'line', yMin: 1.00,  yMax: 1.00,  borderColor: '#f59e0b', borderWidth: 1, borderDash: [3, 3], label: { content: '+100 bps', display: true, position: 'end', font: { size: 9 }, color: '#d97706' } },
            line100neg: { type: 'line', yMin: -1.00, yMax: -1.00, borderColor: '#f59e0b', borderWidth: 1, borderDash: [3, 3], label: { content: '-100 bps', display: true, position: 'end', font: { size: 9 }, color: '#d97706' } },
            line200pos: { type: 'line', yMin: 2.00,  yMax: 2.00,  borderColor: '#ef4444', borderWidth: 1, borderDash: [3, 3], label: { content: '+200 bps', display: true, position: 'end', font: { size: 9 }, color: '#dc2626' } },
            line200neg: { type: 'line', yMin: -2.00, yMax: -2.00, borderColor: '#ef4444', borderWidth: 1, borderDash: [3, 3], label: { content: '-200 bps', display: true, position: 'end', font: { size: 9 }, color: '#dc2626' } },
            zero: { type: 'line', yMin: 0, yMax: 0, borderColor: '#94a3b8', borderWidth: 1 }
        };
    },

    // (Removed: _loadPegHistoryChart / _drawPegHistory — the apxUSD peg-history
    // chart is now owned by the common 5-axis Peg section. _pegBandAnnotations()
    // is still used by the apyUSD market-discount chart below.)

    _loadMarketPriceTrajectory: function(slug) {
        var ctx = document.getElementById('apyx-market-price-trajectory');
        if (!ctx || typeof Chart === 'undefined') return;
        var nocache = Math.floor(Date.now() / 60000);
        fetch('data/' + slug + '_backing_history.json?nocache=' + nocache)
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(hist) {
                if (!hist || !Array.isArray(hist.entries) || hist.entries.length < 2) {
                    ctx.parentElement.innerHTML = '<div class="text-xs text-slate-400 italic">Market price history not yet available.</div>';
                    return;
                }
                var cutoff = Date.now() - 7 * 24 * 3600 * 1000;
                var windowed = hist.entries.filter(function(e) {
                    var ts = e.timestamp.endsWith('Z') ? e.timestamp : (e.timestamp + 'Z');
                    return new Date(ts).getTime() >= cutoff;
                });
                if (windowed.length < 2) {
                    ctx.parentElement.innerHTML = '<div class="text-xs text-slate-400 italic">Market price history not yet available.</div>';
                    return;
                }
                ApyxRenderer._drawMarketPriceTrajectory(ctx, windowed);
            })
            .catch(function() {
                ctx.parentElement.innerHTML = '<div class="text-xs text-slate-400 italic">Market price history unavailable.</div>';
            });
    },

    _drawMarketPriceTrajectory: function(ctx, entries) {
        var labels = entries.map(function(e) {
            var ts = e.timestamp.endsWith('Z') ? e.timestamp : (e.timestamp + 'Z');
            return new Date(ts);
        });
        var navSeries = entries.map(function(e) { return e.nav; });
        // Layer 1 emits dex_market_price; fall back to legacy dex_implied_nav
        // until all live JSONs carry the new name.
        var marketSeries = entries.map(function(e) {
            return (e.dex_market_price != null) ? e.dex_market_price : e.dex_implied_nav;
        });

        if (window._apyxMarketPriceChart) {
            try { window._apyxMarketPriceChart.destroy(); } catch (e) {}
        }
        window._apyxMarketPriceChart = new Chart(ctx, {
            type: 'line',
            data: {
                labels: labels,
                datasets: [
                    {
                        label: 'Contract NAV',
                        data: navSeries,
                        borderColor: '#3b82f6',
                        backgroundColor: 'rgba(59, 130, 246, 0.08)',
                        fill: false,
                        tension: 0.25,
                        pointRadius: 0,
                        borderWidth: 2,
                        spanGaps: true
                    },
                    {
                        label: 'Market Price',
                        data: marketSeries,
                        borderColor: '#f59e0b',
                        backgroundColor: 'transparent',
                        borderDash: [5, 4],
                        fill: false,
                        tension: 0.25,
                        pointRadius: 0,
                        borderWidth: 2,
                        spanGaps: true
                    }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    x: {
                        type: 'time',
                        time: { unit: 'day', displayFormats: { day: 'MMM d' } },
                        grid: { display: false },
                        ticks: { maxTicksLimit: 8, font: { size: 11 } }
                    },
                    y: {
                        grid: { color: '#f1f5f9' },
                        ticks: {
                            font: { size: 11 },
                            callback: function(v) { return Number(v).toFixed(4); }
                        }
                    }
                },
                plugins: {
                    legend: { display: true, position: 'top', labels: { boxWidth: 12, font: { size: 11 } } },
                    tooltip: {
                        callbacks: {
                            label: function(c) { return c.dataset.label + ': ' + (c.raw != null ? Number(c.raw).toFixed(6) : '—'); }
                        }
                    },
                    annotation: {
                        annotations: {
                            baseline: {
                                type: 'line', yMin: 1.0, yMax: 1.0,
                                borderColor: '#cbd5e1', borderWidth: 1, borderDash: [4, 4],
                                label: { content: 'launch baseline 1.0', display: true, position: 'start', font: { size: 9 }, color: '#94a3b8' }
                            }
                        }
                    }
                },
                interaction: { intersect: false, mode: 'index' }
            }
        });
    },

    _loadMarketDiscountChart: function(slug) {
        var ctx = document.getElementById('apyx-market-discount');
        if (!ctx || typeof Chart === 'undefined') return;
        var nocache = Math.floor(Date.now() / 60000);
        fetch('data/' + slug + '_backing_history.json?nocache=' + nocache)
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(hist) {
                if (!hist || !Array.isArray(hist.entries)) {
                    ctx.parentElement.innerHTML = '<div class="text-xs text-slate-400 italic">Market discount history unavailable.</div>';
                    return;
                }
                // Layer 1 field market_discount_pct, fallback to legacy nav_spread_pct.
                var cutoff = Date.now() - 7 * 24 * 3600 * 1000;
                var pts = hist.entries.filter(function(e) {
                    if (e.market_discount_pct == null && e.nav_spread_pct == null) return false;
                    var ts = e.timestamp.endsWith('Z') ? e.timestamp : (e.timestamp + 'Z');
                    return new Date(ts).getTime() >= cutoff;
                });
                if (pts.length < 2) {
                    ctx.parentElement.innerHTML = '<div class="text-xs text-slate-400 italic">' +
                        'Market discount history is accumulating — chart will populate after a few hours of samples.</div>';
                    return;
                }
                ApyxRenderer._drawMarketDiscountChart(ctx, pts);
            })
            .catch(function() {
                ctx.parentElement.innerHTML = '<div class="text-xs text-slate-400 italic">Market discount history unavailable.</div>';
            });
    },

    _drawMarketDiscountChart: function(ctx, entries) {
        var labels = entries.map(function(e) {
            var ts = e.timestamp.endsWith('Z') ? e.timestamp : (e.timestamp + 'Z');
            return new Date(ts);
        });
        var discountSeries = entries.map(function(e) {
            return (e.market_discount_pct != null) ? e.market_discount_pct : e.nav_spread_pct;
        });
        var pointColors = discountSeries.map(function(v) {
            var st = ApyxRenderer._pegStatusClass(v, 'apyusd');
            if (st === 'ok') return '#3b82f6';
            if (st === 'warn') return '#f59e0b';
            if (st === 'critical') return '#ef4444';
            return '#94a3b8';
        });

        if (window._apyxMarketDiscountChart) {
            try { window._apyxMarketDiscountChart.destroy(); } catch (e) {}
        }
        var marketDiscountAnnotations = ApyxRenderer._pegBandAnnotations('apyusd');
        window._apyxMarketDiscountChart = new Chart(ctx, {
            type: 'line',
            data: {
                labels: labels,
                datasets: [{
                    label: 'Market discount',
                    data: discountSeries,
                    borderColor: '#3b82f6',
                    backgroundColor: 'rgba(59, 130, 246, 0.08)',
                    pointBackgroundColor: pointColors,
                    pointBorderColor: pointColors,
                    fill: false,
                    tension: 0.25,
                    pointRadius: 2,
                    borderWidth: 2
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    x: {
                        type: 'time',
                        time: { unit: 'day', displayFormats: { day: 'MMM d' } },
                        grid: { display: false },
                        ticks: { maxTicksLimit: 8, font: { size: 11 } }
                    },
                    y: {
                        grid: { color: '#f1f5f9' },
                        suggestedMin: -1.0,
                        suggestedMax: 1.0,
                        ticks: {
                            font: { size: 11 },
                            callback: function(v) { return (v > 0 ? '+' : '') + Number(v).toFixed(2) + '%'; }
                        }
                    }
                },
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            label: function(c) { return c.dataset.label + ': ' + (c.raw != null ? c.raw.toFixed(3) + '%' : '—'); }
                        }
                    },
                    annotation: { annotations: marketDiscountAnnotations }
                },
                interaction: { intersect: false, mode: 'index' }
            }
        });
    },

    // ============================================================
    // §3a Yield Trajectory  (apyUSD only)
    // ============================================================
    _renderYieldTrajectory: function(specific, s) {
        var y = specific.yield || {};
        var apy7 = y.implied_apy_7d_pct;
        var apy30 = y.implied_apy_30d_pct;
        var headline = (apy30 != null) ? apy30 : apy7;

        var headlineHtml;
        if (headline != null) {
            headlineHtml = '<div class="text-2xl font-bold text-slate-800">~' +
                headline.toFixed(2) + '% APY</div>' +
                '<div class="text-xs text-slate-500 mt-1">Trailing implied APY · NAV-delta rolling window</div>';
        } else {
            headlineHtml = '<div class="text-base text-slate-500 italic">' +
                'Insufficient history — yield chart will populate after 7 days of NAV samples' +
                '</div>';
        }

        var apyRow =
            '<div class="grid grid-cols-3 gap-3 mt-4">' +
                '<div class="summary-card"><div class="card-label">7d implied APY</div>' +
                    '<div class="card-value">' + (apy7 != null ? CommonRenderer.formatPercent(apy7, 2) : '—') + '</div></div>' +
                '<div class="summary-card"><div class="card-label">30d implied APY</div>' +
                    '<div class="card-value">' + (apy30 != null ? CommonRenderer.formatPercent(apy30, 2) : '—') + '</div></div>' +
                '<div class="summary-card"><div class="card-label">Since inception</div>' +
                    '<div class="card-value text-base text-slate-500 italic">(awaiting history)</div></div>' +
            '</div>';

        // NAV trajectory chart lives inside the Liquidity panel's Discount-to-NAV
        // sub-section — it overlays the Curve apyUSD/apxUSD market price alongside
        // contract NAV, which subsumes the standalone contract-only chart that
        // used to live here.
        var methodology =
            '<div class="text-xs text-slate-500 italic leading-relaxed mt-4 pt-3 border-t border-slate-200">' +
                'Yield is real STRC dividend pass-through. NAV growth in the first week of operations ' +
                '(Feb 20-27 2026) included a one-time ~33% launch seed from donation-pattern apxUSD ' +
                'inflows; the post-launch trajectory is the recurring rate (~13% APY, consistent with ' +
                'STRC\'s 11-15% indicated-rate range). <strong>New buyers earn the ongoing rate, not the ' +
                'headline.</strong> See the Liquidity panel below for the live market-price-vs-NAV overlay.' +
            '</div>';

        return '<div class="panel">' +
            '<div class="panel-title">Yield Trajectory</div>' +
            headlineHtml +
            apyRow +
            methodology +
        '</div>';
    },

    // ============================================================
    // §3b Unlock Queue  (apyUSD only)
    // ============================================================
    _activeReceiptState: function(r, now) {
        r = r || {};
        var clock = typeof r.source_timestamp === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(r.source_timestamp) ? Date.parse(r.source_timestamp) : NaN;
        var age = ((now == null ? Date.now() : now) - clock) / 1000;
        var limit = Math.min(3600, r.maximum_source_age_seconds);
        var raw = ['face_liabilities_apxusd_raw', 'net_at_current_fee_apxusd_raw', 'held_apxusd_raw', 'vault_upfront_fee_raw'];
        var valid = r.status === 'complete' && Number.isFinite(clock) && Number.isFinite(limit) && limit > 0 && age >= 0 && age <= limit;
        valid = valid && Number.isSafeInteger(r.source_block) && r.source_block > 0 && /^0x[0-9a-f]{64}$/i.test(r.source_block_hash || '');
        valid = valid && String(r.implementation).toLowerCase() === '0x54f1c7ffe10bc392f08ae9432a7e21a6e86bb982' && r.runtime_hash === 'ae89d4b99f8590a5045c314350c7e1a0a7fdd69fd1adeb11aa554d6e2edeb1eb';
        valid = valid && raw.every(function(k) { return typeof r[k] === 'string' && /^\d+$/.test(r[k]); }) && r.asset_decimals === 18;
        valid = valid && Array.isArray(r.fee_curve_raw) && r.fee_curve_raw.length === 5 && r.fee_curve_raw.every(function(v) { return typeof v === 'string' && /^\d+$/.test(v); });
        var c = r.counts || {};
        valid = valid && ['live','burned_or_nonexistent','time_eligible','locked_up_to_1d','locked_1_to_3d','locked_over_3d'].every(function(k) { return Number.isSafeInteger(c[k]) && c[k] >= 0; });
        valid = valid && Number.isSafeInteger(r.counter) && r.counter >= 0 && r.counter === r.ids_examined && c.live + c.burned_or_nonexistent === r.counter && c.time_eligible + c.locked_up_to_1d + c.locked_1_to_3d + c.locked_over_3d === c.live;
        valid = valid && typeof r.vault_paused === 'boolean' && typeof r.receipt_paused === 'boolean';
        return valid ? 'complete' : (Number.isFinite(age) && age > 0 && Number.isFinite(limit) && age > limit ? 'stale' : 'unavailable');
    },

    _renderActiveReceipt: function(specific) {
        var r = specific.active_receipt || {}, state = ApyxRenderer._activeReceiptState(r);
        var esc = function(v) { return String(v).replace(/[&<>"']/g, function(c) { return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); };
        var observed = Date.parse(r.observed_at), sourceTime = Date.parse(r.source_timestamp);
        var inverted = Number.isFinite(observed) && Number.isFinite(sourceTime) && sourceTime > observed;
        var html = '<div class="risk-flag risk-warning break-words" id="apyx-unlock-scope"><strong>Flexible receipt coverage: ' +
            (inverted ? 'clock discrepancy' : state) + '</strong>';
        if (r.observed_at) html += '<div>Recorded observation: ' + esc(r.observed_at) + '</div>';
        if (inverted) html += '<div>Source block time follows the recorded observation by ' +
            ((sourceTime - observed) / 1000).toFixed(1) + ' seconds. Treat this as a dated snapshot pending clock reconciliation.</div>';
        if (r.source_timestamp) html += '<div>Original source: ' + esc(r.source_timestamp) + ' · Ethereum block ' + esc(r.source_block) + '</div>';
        if (state === 'complete') {
            html += '<div>IDs reconciled: ' + r.ids_examined + '/' + r.counter + '; live: ' + r.counts.live + '; time-eligible: ' + r.counts.time_eligible + '. Time eligibility does not establish authorization, claim success or cash eligibility.</div>';
            html += '<div>Face liabilities / current-fee net / held apxUSD (raw 18-decimal units): ' + esc(r.face_liabilities_apxusd_raw) + ' / ' + esc(r.net_at_current_fee_apxusd_raw) + ' / ' + esc(r.held_apxusd_raw) + '.</div>';
            html += '<div>Vault upfront fee (raw 1e18): ' + esc(r.vault_upfront_fee_raw) + '. Additional receipt fee curve (min fee, max fee, min seconds, max seconds, curvature; fee/curvature scale 1e18): ' + r.fee_curve_raw.map(esc).join(', ') + '. Vault paused: ' + r.vault_paused + '; receipt paused: ' + r.receipt_paused + '.</div>';
        } else html += '<div>Current receipt liabilities and configuration coverage are unavailable or stale; legacy queue observations do not replace them.</div>';
        return html + '<div>Held apxUSD units do not establish issuer reserves or fiat solvency. Final issuer/fiat eligibility remains unverified. PT maturity pays through SY into apyUSD; unlock fees and an apxUSD cash exit remain separate. Claim history is not enumerated.</div></div>';
    },

    _renderUnlockQueue: function(specific) {
        var u = specific.unlock_queue || {};
        var depth = u.queue_depth_apxusd;
        var wow = u.week_over_week_growth_x;
        // Prefer live cooldown_days from the analyzer (2026-04-15 lever flip); fall back to legacy doc field; final default 20 (current on-chain).
        var docDays = u.cooldown_days != null ? u.cooldown_days
                    : u.duration_documented_days != null ? u.duration_documented_days
                    : 20;
        var known = u.duration_known;

        var wowState = (wow != null && wow > 2.0) ? 'critical' : (wow != null && wow > 1.5) ? 'warn' : 'ok';
        var wowPill = (wow != null) ?
            ApyxRenderer._statusPill('Week-over-week growth', wowState, wow.toFixed(2) + '×') :
            ApyxRenderer._statusPill('Week-over-week growth', 'warn', 'no history');

        var durationCaveat = '';
        if (!known) {
            durationCaveat =
                '<div class="text-xs text-amber-700 mt-2">' +
                    '<strong>Note:</strong> Live <span class="font-mono">unlockingDelay()</span> ' +
                    'read failed on this snapshot; displaying last-known value.' +
                '</div>';
        }

        // R10 layer-2: drain rate + implied wait. Analyzer emits a 7-day
        // rolling sum of UnlockToken Withdraw events as drain_rate; implied
        // wait = queue depth / drain rate (null when drain is zero). Wait
        // card color-tiers against docDays: green within docDays+5, amber
        // up to 2× nominal (back-loading visible), red beyond 2× or stalled.
        var drainRate = u.drain_rate_7d_apxusd_per_day;
        var impliedWait = u.implied_wait_days;

        var drainCard = '';
        if (drainRate != null) {
            drainCard =
                '<div class="summary-card">' +
                    '<div class="card-label">7d drain rate</div>' +
                    '<div class="card-value">' + CommonRenderer.formatCurrency(drainRate) +
                        '<span class="text-xs text-slate-400 font-normal ml-1">/day</span>' +
                    '</div>' +
                    '<div class="text-xs text-slate-400 mt-1">apxUSD exiting cooldown (7-day rolling)</div>' +
                '</div>';
        }

        var waitCard = '';
        if (impliedWait != null || drainRate === 0) {
            var waitValue, waitValueCls, waitSubtext;
            if (impliedWait == null || drainRate === 0) {
                waitValue = 'stalled';
                waitValueCls = 'text-red-600';
                waitSubtext = 'no exits in 7-day window';
            } else {
                var ratio = impliedWait / docDays;
                waitValue = impliedWait.toFixed(1) + ' days';
                if (impliedWait <= docDays + 5) {
                    waitValueCls = 'text-green-600';
                    waitSubtext = 'queue tracking nominal cooldown';
                } else if (ratio <= 2.0) {
                    waitValueCls = 'text-amber-600';
                    waitSubtext = ratio.toFixed(2) + '× nominal — queue back-loaded';
                } else {
                    waitValueCls = 'text-red-600';
                    waitSubtext = ratio.toFixed(2) + '× nominal — heavy back-loading';
                }
            }
            waitCard =
                '<div class="summary-card">' +
                    '<div class="card-label">Implied wait</div>' +
                    '<div class="card-value ' + waitValueCls + '">' + waitValue + '</div>' +
                    '<div class="text-xs text-slate-400 mt-1">' + waitSubtext + '</div>' +
                '</div>';
        }

        var methodology =
            '<div class="text-xs text-slate-500 italic leading-relaxed mt-4 pt-3 border-t border-slate-200">' +
                '<strong>Cooldown</strong> is read live from the UnlockToken\'s ' +
                '<span class="font-mono">unlockingDelay()</span> getter on each snapshot. ' +
                'The cooldown was 30 days at deploy; Apyx admin reduced it to 20 days on 2026-04-15 ' +
                'via <span class="font-mono">setUnlockingDelay()</span>. The setting is admin-mutable ' +
                'The documented 72-hour AccessManager delay reflects the dated authority review. ' +
                '<strong>Drain rate</strong> is a 7-day rolling sum of UnlockToken Withdraw events; ' +
                '<strong>implied wait</strong> = queue depth ÷ drain rate. When implied wait exceeds ' +
                'the nominal cooldown, this describes the legacy queue inventory. The derived quotient ' +
                'is not a measured holder waiting time and does not describe current receipt-NFT unlocks.' +
            '</div>';

        return '<div class="panel">' +
            '<div class="panel-title">Standard and flexible unlock paths</div>' +
            '<p>Standard request and claim follows the separately measured cooldown below. The flexible receipt has its own fees and timing. Both paths deliver apxUSD before any separate cash exit.</p>' +
            ApyxRenderer._renderActiveReceipt(specific) +
            '<details class="mt-3"><summary>Legacy UnlockToken observations — not the current receipt queue</summary>' +
            '<div class="grid grid-cols-2 md:grid-cols-5 gap-3">' +
                '<div class="summary-card"><div class="card-label">Queue depth</div>' +
                    '<div class="card-value">' + CommonRenderer.formatCurrency(depth) + '</div>' +
                    '<div class="text-xs text-slate-400 mt-1">apxUSD locked in cooldown</div></div>' +
                '<div class="summary-card"><div class="card-label">W-o-W growth</div>' +
                    '<div class="mt-1">' + wowPill + '</div></div>' +
                '<div class="summary-card"><div class="card-label">Cooldown</div>' +
                    '<div class="card-value">' + docDays + ' days</div>' +
                    (known
                        ? '<div class="text-xs text-slate-400 mt-1">live on-chain</div>'
                        : '<div class="text-xs text-amber-600 mt-1">last known</div>') +
                '</div>' +
                drainCard +
                waitCard +
            '</div>' +
            durationCaveat +
            methodology +
            '</details>' +
        '</div>';
    },

    // ============================================================
    // Depth sub-section — per-venue pool tables (depth_usd + Curve balance
    // ratio), split into primary-exit (→USDC) vs cross-asset for apxUSD.
    // Exit-cost/slippage is owned by the common Liquidity section's exit_mark
    // ladder, so no slippage chart is rendered here.
    // ============================================================
    _renderLiquidityDepthSection: function(specific, slug) {
        var liq = specific.liquidity || {};
        var pools = liq.pools || [];

        function poolRowHtml(p) {
            var venueName = (p.venue === 'pcs_v3') ? 'PancakeSwap V3' :
                            (p.venue === 'curve') ? 'Curve' :
                            (p.venue ? p.venue.charAt(0).toUpperCase() + p.venue.slice(1) : '—');
            var ratio = (p.balance_ratio != null) ? p.balance_ratio.toFixed(4) : '—';
            var ratioCls = (p.balance_ratio != null && Math.abs(p.balance_ratio - 1) < 0.1) ? '' :
                           (p.balance_ratio != null && p.balance_ratio < 0.5) ? 'text-amber-600' : 'text-slate-500';
            return '<tr>' +
                '<td class="font-medium">' + venueName + '</td>' +
                '<td>' + ApyxRenderer._chainBadge(p.chain || 'ethereum') + '</td>' +
                '<td class="font-mono text-xs">' + (p.pair || '—') + '</td>' +
                '<td class="text-right font-mono">' + CommonRenderer.formatCurrencyExact(p.depth_usd || 0) + '</td>' +
                '<td class="text-right font-mono ' + ratioCls + '">' + ratio + '</td>' +
                '<td>' + ApyxRenderer._addrCell(p.address, p.chain) + '</td>' +
            '</tr>';
        }

        function sectionHtml(title, sectionPools, subtitle) {
            if (!sectionPools.length) return '';
            var depthEth = sectionPools.filter(function(p) { return p.chain === 'ethereum'; })
                .reduce(function(s, p) { return s + (p.depth_usd || 0); }, 0);
            var depthBase = sectionPools.filter(function(p) { return p.chain === 'base'; })
                .reduce(function(s, p) { return s + (p.depth_usd || 0); }, 0);
            var subtotal = '~' + CommonRenderer.formatCurrency(depthEth + depthBase) +
                ' across ' + sectionPools.length + ' pool' + (sectionPools.length === 1 ? '' : 's') +
                ' (' + CommonRenderer.formatCurrency(depthEth) + ' Ethereum';
            if (depthBase > 0) subtotal += ' · ' + CommonRenderer.formatCurrency(depthBase) + ' Base';
            subtotal += ')';

            return '<div class="mt-4">' +
                '<div class="text-sm font-semibold text-slate-700">' + title + '</div>' +
                (subtitle ? '<div class="text-xs text-slate-500 mt-0.5">' + subtitle + '</div>' : '') +
                '<div class="text-sm text-slate-600 mt-1 mb-2">' + subtotal + '</div>' +
                '<div class="data-table-scroll">' +
                    '<table class="data-table">' +
                        '<thead><tr>' +
                            '<th>Venue</th><th>Chain</th><th>Pair</th>' +
                            '<th class="text-right">Depth (USD)</th>' +
                            '<th class="text-right">Balance ratio</th>' +
                            '<th>Pool</th>' +
                        '</tr></thead>' +
                        '<tbody>' + sectionPools.map(poolRowHtml).join('') + '</tbody>' +
                    '</table>' +
                '</div>' +
            '</div>';
        }

        var sectionsHtml = '';
        if (slug === 'apxusd') {
            // R8: split apxUSD secondary liquidity into primary-exit (USDC-quoted)
            // and cross-asset (apxUSD without USDC) sections. Per-section subtotals
            // keep the actual USDC-exit depth from being masked by cross-asset
            // depth that doesn't help an apxUSD holder reach dollars. Filter is
            // USDC-substring rather than "any dollar stable" — a future USDT/DAI
            // pool would need the predicate broadened by hand.
            var primaryPools = pools.filter(function(p) {
                return p.pair && p.pair.indexOf('USDC') >= 0;
            });
            var crossPools = pools.filter(function(p) {
                return p.pair && p.pair.indexOf('apxUSD') >= 0 && p.pair.indexOf('USDC') < 0;
            });
            // ⚠️ THE LADDER ON THIS PAGE CONTRADICTS THIS SECTION'S SUBTOTAL, and
            // until the exit-mark ladder started rendering (it was being reported
            // as absent — see common.js _unwrapLadderQuotes) nothing on the page
            // exposed that. Enumerated apxUSD/USDC depth is ~$5.7K, while the
            // KyberSwap ladder fills $100K at under 1 bp. Both are measurements;
            // only one can be the capacity of the retail exit path.
            //
            // The router is the harder evidence: it QUOTED the fill. So the honest
            // reading is that the pool list is incomplete — it enumerates Curve and
            // PancakeSwap and the route is finding depth elsewhere (the analyst
            // reports a Uniswap V4 apxUSD/USDC pool carrying most of the volume,
            // which we cannot confirm in-repo and so do not name here).
            //
            // Computed from the two rendered figures, never hardcoded, and shown
            // only when the gap is real — so it disappears the moment the
            // enumeration catches up rather than needing an edit.
            var ladderQuotes = (liq.quotes && (liq.quotes['apxUSD_to_USDC'] || liq.quotes)) || {};
            var maxFilled = 0, maxFilledBps = null;
            Object.keys(ladderQuotes).forEach(function(k) {
                var sz = Number(k); var q = ladderQuotes[k];
                if (isNaN(sz) || !q || q.error) return;
                if (sz > maxFilled) {
                    maxFilled = sz;
                    maxFilledBps = (q.slippage_pct != null) ? q.slippage_pct * 100 : q.slippage_bps;
                }
            });
            var primaryDepth = primaryPools.reduce(function(a, p) { return a + (p.depth_usd || 0); }, 0);
            var enumGap = (maxFilled > 0 && primaryDepth > 0 && maxFilled > primaryDepth * 2)
                ? '<div class="risk-flag risk-info mt-2">' +
                      'ⓘ <strong>This subtotal and the exit ladder on this page disagree.</strong> ' +
                      'The enumerated apxUSD→USDC venues total ' + CommonRenderer.formatCurrency(primaryDepth) +
                      ', while the KyberSwap ladder above quotes a filled ' +
                      CommonRenderer.formatCurrency(maxFilled) +
                      (maxFilledBps != null ? ' at ' + Math.abs(maxFilledBps).toFixed(1) + ' bps' : '') +
                      '. <strong>A router that quotes a fill is the harder evidence</strong>, so treat this ' +
                      'list as incomplete rather than the ladder as optimistic — the route is reaching ' +
                      'depth this enumeration does not contain. The venue behind it is not identified in ' +
                      'our feed, so it is not named here.' +
                  '</div>'
                : '';

            sectionsHtml =
                sectionHtml(
                    'Primary exit (→ USDC)',
                    primaryPools,
                    'Direct apxUSD-to-USDC venues — the actual retail exit path to dollars.'
                ) + enumGap +
                sectionHtml(
                    'Cross-asset (apyUSD ↔ apxUSD)',
                    crossPools,
                    'apyUSD holders use these to convert into apxUSD (then exit via the primary venues above). Not an apxUSD-side exit.'
                );
        } else if (slug === 'apyusd') {
            var apyusdPools = pools.filter(function(p) {
                return p.pair && p.pair.indexOf('apyUSD') >= 0;
            });
            sectionsHtml = sectionHtml('Secondary depth', apyusdPools, null);
        } else {
            sectionsHtml = sectionHtml('Pools', pools, null);
        }

        // Exit cost / slippage is intentionally NOT shown here — it lives in
        // exactly one place, the common Liquidity section's `exit_mark`. This
        // sub-section keeps only the per-venue depth / balance-ratio tables.
        //
        // ⚠️ THE REASON THIS COMMENT USED TO GIVE IS NO LONGER TRUE, and it is
        // worth saying why rather than deleting it. It described two distinct
        // objects — a par-basis `liquidity.quotes[...].slippage_pct` (~7.9% at
        // $100K, peg discount bundled) versus a market-basis `exit_mark`
        // (~0.7–1.1%). ⚠️ TODAY THEY ARE THE SAME OBJECT: `exit_mark.quotes` is
        // byte-identical to `asset_specific.liquidity.quotes` on both assets,
        // and the apxUSD ladder is quoted against apxUSD's LIVE MARKET MARK, so
        // it reads ~0.9 bps at $100K, not 7.9%. Verified 2026-09-14 against the
        // feed and against the analyzer's own scoring docstring.
        // ⚠️ Do not restore the par-basis reading from this comment's history —
        // the published `fair_value_basis: "par_fallback"` on apxUSD is WRONG
        // (hardcoded upstream); the numbers reconcile to the market mark.
        return (sectionsHtml || '<div class="text-xs text-slate-400 italic mt-2">No pools enumerated in this snapshot.</div>');
    },

    // (Removed: _renderSlippageChart — exit cost is owned solely by the common
    // Liquidity section's exit_mark ladder. ⚠️ Its old justification — that this
    // ladder was "par-basis ~7.9% at $100K" — no longer describes the feed; see
    // the note in the pools sub-section above.)

    // ============================================================
    // §5 Multi-chain + CCIP Bridge
    // ============================================================
    _renderMultiChainBridge: function(specific, slug) {
        var mc = specific.multi_chain || {};
        var bridge = specific.bridge || {};
        var isApyUsd = slug === 'apyusd';
        var unit = isApyUsd ? ' shares' : '';

        var supplyEth, supplyBase, lockedEth, totalEth;
        // Prefer the on-chain LockRelease pool balance (ccip_locked_eth_raw)
        // as the "locked" display value — it's the same number the
        // conservation invariant compares against base supply. Falling
        // back to canonical - user_circulating keeps older snapshots
        // working but the derived value diverges when conservation breaks.
        var lockedFromPool = ApyxRenderer._rawToTokens(mc.ccip_locked_eth_raw);
        if (isApyUsd) {
            totalEth = mc.canonical_total_supply_shares;
            supplyEth = mc.ethereum && mc.ethereum.user_circulating_shares;
            lockedEth = (lockedFromPool != null) ? lockedFromPool :
                (mc.ethereum && (mc.canonical_total_supply_shares - mc.ethereum.user_circulating_shares));
            supplyBase = mc.base && mc.base.supply_shares;
        } else {
            totalEth = mc.canonical_total_supply;
            supplyEth = mc.ethereum && mc.ethereum.user_circulating;
            lockedEth = (lockedFromPool != null) ? lockedFromPool :
                (mc.ethereum && (mc.canonical_total_supply - mc.ethereum.user_circulating));
            supplyBase = mc.base && mc.base.supply;
        }

        function fmtAmt(n) {
            if (n == null) return '—';
            return isApyUsd ? ApyxRenderer._formatShares(n) : CommonRenderer.formatCurrency(n);
        }

        // Distribution row
        var distRow =
            '<div class="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">' +
                '<div class="summary-card"><div class="card-label">Ethereum circulating</div>' +
                    '<div class="card-value">' + fmtAmt(supplyEth) + '</div>' +
                    '<div class="text-xs text-slate-400 mt-1">user-held</div></div>' +
                '<div class="summary-card"><div class="card-label">Ethereum locked</div>' +
                    '<div class="card-value">' + fmtAmt(lockedEth) + '</div>' +
                    '<div class="text-xs text-slate-400 mt-1">in CCIP LockRelease pool</div></div>' +
                '<div class="summary-card"><div class="card-label">Base supply</div>' +
                    '<div class="card-value">' + fmtAmt(supplyBase) + '</div>' +
                    '<div class="text-xs text-slate-400 mt-1">BurnMint mirror</div></div>' +
                '<div class="summary-card"><div class="card-label">Canonical total</div>' +
                    '<div class="card-value">' + fmtAmt(totalEth) + '</div>' +
                    '<div class="text-xs text-slate-400 mt-1">Ethereum totalSupply</div></div>' +
            '</div>';

        // Conservation invariant banner — the live signal.
        var consBanner;
        if (mc.ccip_conservation_match === true) {
            consBanner =
                '<div class="risk-flag" style="background:#dcfce7;color:#166534;border-left:4px solid #22c55e;">' +
                    '<strong>✓ Conservation invariant satisfied</strong> — locked-on-ETH equals Base supply (exact match).' +
                '</div>';
        } else if (mc.ccip_conservation_match === false) {
            var lockedTok = ApyxRenderer._rawToTokens(mc.ccip_locked_eth_raw);
            var baseTok = ApyxRenderer._rawToTokens(mc.ccip_burnmint_supply_base_raw);
            var diff = (lockedTok != null && baseTok != null) ? (lockedTok - baseTok) : null;
            var diffTxt = (diff != null) ? (isApyUsd ?
                ApyxRenderer._formatToken(diff, 4) + ' shares' :
                CommonRenderer.formatCurrencyExact(diff)) : '—';
            consBanner =
                '<div class="risk-flag risk-critical">' +
                    '<strong>🚨 CONSERVATION VIOLATED</strong> — ' +
                    'locked-on-ETH (' + (isApyUsd ? ApyxRenderer._formatToken(lockedTok, 4) + ' shares' : CommonRenderer.formatCurrencyExact(lockedTok)) + ') ' +
                    '≠ Base supply (' + (isApyUsd ? ApyxRenderer._formatToken(baseTok, 4) + ' shares' : CommonRenderer.formatCurrencyExact(baseTok)) + ') · ' +
                    'diff <span class="font-mono">' + diffTxt + '</span>' +
                    '<div class="text-xs mt-2 font-normal">' +
                        '<strong>Most likely:</strong> in-flight CCIP message (L1 → L2 finality is ~20-30 min). ' +
                        'If persistent &gt; 1h, escalate as structural breach.' +
                    '</div>' +
                '</div>';
        } else {
            consBanner =
                '<div class="risk-flag risk-info">Conservation invariant status unknown for this snapshot.</div>';
        }

        // Bridge mechanics row
        var bridgeMeta =
            '<div class="mt-4">' +
                '<div class="text-sm font-semibold text-slate-700 mb-2">Bridge mechanics</div>' +
                '<table class="data-table"><tbody>' +
                    '<tr><td class="font-medium">CCIP version</td><td><span class="font-mono">' + (bridge.ccip_version || APYX_BRIDGE_INFO.ccip_version) + '</span></td></tr>' +
                    '<tr><td class="font-medium">Architecture</td><td>' + APYX_BRIDGE_INFO.architecture + '</td></tr>' +
                    '<tr><td class="font-medium">Router</td><td>' +
                        ApyxRenderer._statusPill('Chainlink-canonical', bridge.router_canonical ? 'ok' : 'critical') +
                        ' ' + ApyxRenderer._addrCell(bridge.router_eth || APYX_BRIDGE_INFO.router_canonical_eth, 'ethereum') +
                    '</td></tr>' +
                    '<tr><td class="font-medium">RMN</td><td>' +
                        ApyxRenderer._statusPill('Chainlink-canonical', bridge.rmn_canonical ? 'ok' : 'critical') +
                        ' ' + ApyxRenderer._addrCell(bridge.rmn_proxy_eth || APYX_BRIDGE_INFO.rmn_canonical_eth, 'ethereum') +
                    '</td></tr>' +
                    '<tr><td class="font-medium">Rebalancer</td><td>' +
                        (bridge.rebalancer_zero ?
                            ApyxRenderer._statusPill('0x0 (no operator)', 'ok', 'locked inventory cannot leave pool') :
                            ApyxRenderer._statusPill('Set', 'warn') + ' ' + ApyxRenderer._addrCell(bridge.rebalancer, 'ethereum')) +
                    '</td></tr>' +
                '</tbody></table>' +
            '</div>';

        // Rate-limit gauges
        var rlOutCap = ApyxRenderer._rawToTokens(bridge.rate_limit_outbound_capacity_raw);
        var rlInCap = ApyxRenderer._rawToTokens(bridge.rate_limit_inbound_capacity_raw);
        var rlOutUtil = (bridge.rate_limit_outbound_utilization_pct != null) ? bridge.rate_limit_outbound_utilization_pct : 0;
        function rlBar(label, capTokens, utilPct) {
            var capTxt = (capTokens != null) ?
                (capTokens >= 1e6 ? (capTokens / 1e6).toFixed(2) + 'M' : (capTokens / 1e3).toFixed(0) + 'K') +
                (isApyUsd ? ' shares' : '') : '—';
            var barWidth = Math.max(0, Math.min(100, utilPct));
            var color = utilPct < 50 ? '#22c55e' : utilPct < 85 ? '#f59e0b' : '#ef4444';
            return '<div class="mb-2">' +
                '<div class="flex justify-between text-sm mb-1">' +
                    '<span class="text-slate-700 font-medium">' + label + '</span>' +
                    '<span class="text-xs text-slate-500 font-mono">' + capTxt + '/day · ' + utilPct.toFixed(2) + '% used</span>' +
                '</div>' +
                '<div class="pct-bar-container"><div class="pct-bar" style="width:' + barWidth + '%; background:' + color + '"></div></div>' +
            '</div>';
        }
        var rlBlock =
            '<div class="mt-4">' +
                '<div class="text-sm font-semibold text-slate-700 mb-2">CCIP rate limits</div>' +
                rlBar('Outbound (Eth → Base)', rlOutCap, rlOutUtil) +
                '<div class="text-xs text-slate-500 mt-1">' +
                    'Inbound capacity ' + (rlInCap != null ? (rlInCap >= 1e6 ? (rlInCap / 1e6).toFixed(2) + 'M' : (rlInCap / 1e3).toFixed(0) + 'K') : '—') +
                    (isApyUsd ? ' shares' : '') + '/day · refills continuously.' +
                '</div>' +
            '</div>';

        // Pool addresses (CCIP eth + base pools)
        var poolAddrs =
            '<div class="mt-4">' +
                '<div class="text-sm font-semibold text-slate-700 mb-2">CCIP pool addresses</div>' +
                '<table class="data-table"><tbody>' +
                    '<tr><td class="font-medium">Ethereum (LockRelease)</td><td>' + ApyxRenderer._addrCell(bridge.eth_pool_address, 'ethereum') + '</td></tr>' +
                    '<tr><td class="font-medium">Base (BurnMint)</td><td>' + ApyxRenderer._addrCell(bridge.base_pool_address, 'base') + '</td></tr>' +
                '</tbody></table>' +
            '</div>';

        return '<div class="panel">' +
            '<div class="panel-title">Multi-chain &amp; CCIP Bridge</div>' +
            distRow +
            consBanner +
            bridgeMeta +
            rlBlock +
            poolAddrs +
        '</div>';
    },

    // ============================================================
    // §6 Trust Stack
    // ============================================================
    _renderTrustStack: function(specific) {
        var g = specific.governance || {};

        function trow(role, addr, threshold, timelock, notes, chain, isWarn) {
            var rowCls = isWarn ?
                ' style="background:#fffbeb;border-left:3px solid #f59e0b;"' :
                '';
            return '<tr' + rowCls + '>' +
                '<td class="font-medium">' + role +
                    (isWarn ? ' <span class="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium bg-amber-200 text-amber-900 ml-1" title="Bridge admin posture is one tier weaker than token admin. 3-of-6 quorum can change rate limits, add chain peers, swap RMN/router, or set rebalancer instantly.">⚠ structural</span>' : '') +
                '</td>' +
                '<td>' + ApyxRenderer._addrCell(addr, chain) + '</td>' +
                '<td class="text-xs">' + (threshold || '—') + '</td>' +
                '<td class="text-xs">' + (timelock || '—') + '</td>' +
                '<td class="text-xs text-slate-500">' + (notes || '') + '</td>' +
            '</tr>';
        }

        var adminDelayH = (g.target_admin_delay_seconds != null) ? (g.target_admin_delay_seconds / 3600) : null;
        var adminTimelock = adminDelayH != null ? adminDelayH + 'h via AccessManager' : '—';

        var rows = '';
        rows += trow('ADMIN Safe (root admin)',
            g.admin_safe, g.admin_threshold, adminTimelock,
            'Holds ADMIN_ROLE; governs token contracts', 'ethereum', false);
        rows += trow('MAINTAINER Safe (bridge owner)',
            g.maintainer_safe, g.maintainer_threshold, 'None (Ownable, no delay)',
            'Owns CCIP pools — can change rate limits / peers / RMN / router instantly', 'ethereum', true);
        rows += trow('AccessManager',
            g.access_manager, '—', '—',
            'OZ AccessManager; authority for apxUSD / apyUSD / UnlockToken / AddressList', 'ethereum', false);

        // Maintainer warning callout
        var maintainerCallout =
            '<div class="risk-flag risk-warning mt-3">' +
                '<strong>Bridge admin gap (structural):</strong> the MAINTAINER Safe owning the CCIP pools is ' +
                ApyxRenderer._maintainerThreshold(specific) + ' with <strong>no timelock</strong>, while the token-level ADMIN Safe is ' + ApyxRenderer._escapeText(g.admin_threshold || 'threshold unavailable') + ' with a ' +
                (adminDelayH != null ? adminDelayH + 'h' : '72h') + ' AccessManager delay. ' +
                '3 signatures can re-configure rate limits, add chain peers, swap RMN/router, or set a ' +
                'rebalancer with no review window. On-chain rate limits + Chainlink-canonical RMN provide ' +
                'operational containment but do not eliminate this asymmetry.' +
            '</div>';

        var auditLine =
            '<div class="text-sm text-slate-600 mt-3 pt-3 border-t border-slate-200">' +
                'Audits: <strong>' + APYX_AUDITS.primary_audits + '</strong> (' + APYX_AUDITS.total_audits + ' total) · ' +
                'Bug bounty: <strong>' + APYX_AUDITS.bug_bounty + '</strong>' +
            '</div>';

        return '<div class="panel">' +
            '<div class="panel-title">Trust Stack</div>' +
            '<div class="data-table-scroll">' +
                '<table class="data-table">' +
                    '<thead><tr>' +
                        '<th>Role</th><th>Address</th><th>Threshold</th><th>Timelock</th><th>Notes</th>' +
                    '</tr></thead>' +
                    '<tbody>' + rows + '</tbody>' +
                '</table>' +
            '</div>' +
            maintainerCallout +
            auditLine +
        '</div>';
    },

    // ============================================================
    // §7 Family panel (async)
    // ============================================================
    _loadFamilyPanel: function(currentSlug) {
        var target = document.getElementById('apyx-family-panel');
        if (!target) return;
        var nocache = Math.floor(Date.now() / 60000);
        fetch('data/apyx_family.json?nocache=' + nocache)
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(fam) {
                if (!fam) {
                    target.innerHTML = '';
                    return;
                }
                target.innerHTML = ApyxRenderer._renderFamilyHtml(fam, currentSlug);
            })
            .catch(function() { target.innerHTML = ''; });
    },

    _renderFamilyHtml: function(fam, currentSlug) {
        var tokens = fam.tokens || [];
        var bt = fam.bridge_topology || {};
        var ba = fam.backing_attestation || {};
        var ct = fam.custody_topology || {};

        // ----- Cross-asset comparison row -----
        function tokenCard(t) {
            var isCurrent = (t.slug === currentSlug);
            var hiCls = isCurrent ? 'border-blue-400 ring-1 ring-blue-200' : '';
            var lines = [];
            lines.push('<div class="text-xs text-slate-400 uppercase font-medium">' + t.name + '</div>');
            if (t.slug === 'apxusd') {
                lines.push('<div class="text-base font-bold text-slate-800 mt-1">' + CommonRenderer.formatCurrency(t.supply_usd) + ' supply</div>');
                lines.push('<div class="text-xs text-slate-500">NAV ' + (t.nav != null ? t.nav.toFixed(4) : '—') + ' · CR ' + (t.collateral_ratio_pct != null ? t.collateral_ratio_pct.toFixed(2) + '%' : '—') + '</div>');
            } else {
                lines.push('<div class="text-base font-bold text-slate-800 mt-1">' + ApyxRenderer._formatShares(t.supply_shares) + '</div>');
                lines.push('<div class="text-xs text-slate-500">NAV ' + (t.nav != null ? t.nav.toFixed(4) : '—') + ' · TVL ' + CommonRenderer.formatCurrency(t.tvl_usd) + '</div>');
                if (t.capture_ratio_pct != null) {
                    lines.push('<div class="text-xs text-indigo-600 mt-1">Captures ' + t.capture_ratio_pct.toFixed(1) + '% of apxUSD</div>');
                }
            }
            return '<a href="?asset=' + t.slug + '" class="summary-card block hover:shadow-sm transition-shadow ' + hiCls + '">' +
                lines.join('') +
            '</a>';
        }

        var tokenRow =
            '<div class="grid grid-cols-1 md:grid-cols-2 gap-3 mb-4">' +
                tokens.map(tokenCard).join('') +
            '</div>';

        // ----- Bridge integrity dashboard -----
        function consCard(slug, name, c) {
            if (!c) {
                return '<div class="summary-card"><div class="text-xs text-slate-400 uppercase font-medium">' + name + '</div>' +
                    '<div class="text-sm text-slate-500 mt-2 italic">data unavailable</div></div>';
            }
            var state = c.match ? 'ok' : 'critical';
            var lockedTok = ApyxRenderer._rawToTokens(c.locked_eth_raw);
            var baseTok = ApyxRenderer._rawToTokens(c.supply_base_raw);
            var diffTok = ApyxRenderer._rawToTokens(c.diff_raw);
            var isApyShare = (slug === 'apyusd');
            function fmtTok(v) {
                if (v == null) return '—';
                return isApyShare ?
                    ApyxRenderer._formatToken(v, 4) + ' sh' :
                    CommonRenderer.formatCurrency(v);
            }
            return '<div class="summary-card">' +
                '<div class="flex items-center justify-between">' +
                    '<div class="text-xs text-slate-400 uppercase font-medium">' + name + ' conservation</div>' +
                    ApyxRenderer._statusPill(c.match ? 'Match' : 'Drift', state) +
                '</div>' +
                '<div class="grid grid-cols-2 gap-2 mt-2 text-xs">' +
                    '<div><span class="text-slate-500">Locked-ETH</span><div class="font-mono">' + fmtTok(lockedTok) + '</div></div>' +
                    '<div><span class="text-slate-500">Base supply</span><div class="font-mono">' + fmtTok(baseTok) + '</div></div>' +
                '</div>' +
                (!c.match && diffTok != null ? '<div class="text-xs mt-2 text-red-700">Diff: <span class="font-mono">' + fmtTok(diffTok) + '</span></div>' : '') +
            '</div>';
        }

        var anyBreach = bt.any_breach === true;
        var combinedBanner =
            (anyBreach ?
                '<div class="risk-flag risk-warning mb-3"><strong>Bridge family — drift detected on one or more pools.</strong> See per-pool detail below; CCIP finality typically resolves transient drift within 30 min.</div>'
                :
                '<div class="risk-flag mb-3" style="background:#dcfce7;color:#166534;border-left:4px solid #22c55e;"><strong>Bridge family — all conservation invariants satisfied.</strong></div>'
            );

        var bridgeBlock =
            '<div class="mt-4">' +
                '<div class="text-sm font-semibold text-slate-700 mb-2">Bridge integrity dashboard</div>' +
                combinedBanner +
                '<div class="grid grid-cols-1 md:grid-cols-2 gap-3">' +
                    consCard('apxusd', 'apxUSD', bt.apxusd_conservation) +
                    consCard('apyusd', 'apyUSD', bt.apyusd_conservation) +
                '</div>' +
                '<div class="text-xs text-slate-500 mt-2">' +
                    'Owner Safe: ' + ApyxRenderer._addrCell(bt.owner_safe, 'ethereum') +
                    ' · threshold ' + (bt.owner_threshold || '—') +
                    ' · timelock ' + (bt.owner_timelock_seconds === 0 ? 'none' : (bt.owner_timelock_seconds || '—')) +
                '</div>' +
            '</div>';

        // ----- Shared backing summary -----
        var backingState = ba.fetch_status === 'ok' ? 'ok' : 'critical';
        // Collateralization is owned by the summary band (headline) and the
        // Backing Attestation panel (as-attested); not repeated here. This block
        // only makes the cross-token point — one Accountable feed backs both.
        var backingBlock =
            '<div class="mt-4">' +
                '<div class="text-sm font-semibold text-slate-700 mb-2">Shared backing</div>' +
                '<div class="flex flex-wrap items-center gap-2">' +
                    ApyxRenderer._statusPill('Accountable feed', backingState, ba.source || '—') +
                    '<span class="text-xs text-slate-500">Reserves ' + CommonRenderer.formatCurrency(ba.total_reserves_usd) + ' · same feed powers both tokens</span>' +
                '</div>' +
            '</div>';

        // ----- Custody topology summary -----
        var custodyBlock = '';
        if (ct.entries && ct.entries.length) {
            var entryRows = ct.entries.map(function(e) {
                return '<tr>' +
                    '<td class="font-medium text-xs">' + (e.role || '—') + '</td>' +
                    '<td>' + ApyxRenderer._addrCell(e.address, 'ethereum') + '</td>' +
                    '<td class="text-xs text-slate-500">' + (e.control_type || '—') +
                        (e.timelock_seconds != null ? ' · timelock ' + (e.timelock_seconds === 0 ? 'none' : Math.round(e.timelock_seconds / 3600) + 'h') : '') +
                    '</td>' +
                '</tr>';
            }).join('');
            custodyBlock =
                '<div class="mt-4">' +
                    '<div class="text-sm font-semibold text-slate-700 mb-2">Shared governance topology</div>' +
                    '<div class="data-table-scroll"><table class="data-table"><tbody>' + entryRows + '</tbody></table></div>' +
                '</div>';
        }

        return '<div class="panel">' +
            '<div class="panel-title">Apyx Family — cross-asset snapshot</div>' +
            tokenRow +
            bridgeBlock +
            backingBlock +
            custodyBlock +
            '<div class="text-xs text-slate-400 mt-3">As of ' + CommonRenderer.formatDate(fam.timestamp || fam.as_of) + ' · self-computed.</div>' +
        '</div>';
    }
};
