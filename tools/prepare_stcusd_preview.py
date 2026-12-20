"""Project an accepted Ethereum stcUSD generation into the local vault preview."""
import argparse
from datetime import datetime
from decimal import Decimal
from hashlib import sha256
from html import escape
import json
from pathlib import Path

VAULT = "eip155:1:0x88887be419578051ff9f4eb6c858a951921d8888"
CUSD = "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc"
CAP_HASH = "3c3eca2d0ac94c17d3a223a1b64ffbc49722a8c2a0b3fbd31c45d2d1e4791405"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def build(manifest, acceptance, cap_export, issuer_export=None, quote_export=None, attribution=None):
    from vaulttracker.client import VaultClient

    client = VaultClient(manifest)
    if acceptance is not None:
        accepted = json.loads(acceptance.read_bytes())
        require(accepted["status"] == "accepted_for_preview"
            and accepted["manifest_sha256"] == sha256(manifest.read_bytes()).hexdigest()
            and accepted["generation"] == client.generation_id, "Unaccepted generation")
    record = client.get_vault(VAULT, client.manifest["generated_at"])
    require(record["status"] == "within_policy", "Unqualified native accounting")
    state = record["record"]
    require(state["subject"]["decimals"] == 18 and
            any((a["address"], a["chain_id"], a["decimals"]) == (CUSD, 1, 18)
                for a in state["asset_registry"]), "Unexpected accounting denomination")
    pin, = [s for s in state["source_inputs"] if s["native_coherence_status"] == "native_pin"]
    accounting = state["accounting"]

    def units(raw):
        return Decimal(raw).scaleb(-18)

    def native(field, denomination):
        item = accounting[field]
        require(item["source_refs"] == [pin["id"]] and item["value_status"] == "observed"
                and item["decimals"] == 18 and item["asset_ref"] == denomination,
                "Invalid native field " + field)
        return units(item["raw"])

    nav = native("native_nav_per_share", "cusd")
    assets = native("reported_total_assets", "cusd")
    supply = native("share_supply", "share")
    held = native("direct_cusd_token_balance", "cusd")
    excess = units(accounting["reconciliation"]["physical_less_reported_raw"])
    require(held - assets == excess, "Book and custody difference mismatch")
    custody_note = "The cause of the custody difference is unverified at this block."
    if attribution and attribution.is_file():
        explanation = json.loads(attribution.read_bytes())
        source = explanation["source_pin"]
        if (explanation["vault_id"] == VAULT and source["hash"] == pin["block_hash"]
                and int(source["number"], 16) == pin["block_number"]
                and units(explanation["locked_profit_component_raw"]) == excess
                and int(explanation["custody_less_stored_total_raw"]) == 0):
            custody_note = f"Locked profit explains {excess:,.6f} cUSD at this block. Unexplained difference: 0 cUSD."
    samples = {}
    for sample in client.get_history(VAULT)["share_samples"]:
        if sample["denomination"] != "cUSD/share":
            continue
        clock = datetime.fromisoformat(sample["observed_at"].replace("Z", "+00:00"))
        value = Decimal(sample["value_decimal"])
        require(value.is_finite() and value >= 0, "Invalid cUSD/share observation")
        require(clock not in samples or samples[clock] == value, "Conflicting NAV observations")
        samples[clock] = value
    source_clock = datetime.fromisoformat(pin["block_time"].replace("Z", "+00:00"))
    require(samples and max(samples) == source_clock and samples[source_clock] == nav,
            "History head does not match the pinned NAV")
    history_rows = "".join(
        f"<tr><td>{escape(clock.isoformat())}</td><td>{value:,.9f}</td></tr>"
        for clock, value in sorted(samples.items(), reverse=True)
    )
    history_note = ("Only one qualified NAV observation. Observed return remains unmeasured."
                    if len(samples) == 1 else
                    "Native conversion history in cUSD per share. Total return remains unmeasured.")
    exits = state["exits"]
    terms = exits["standard_terms"]
    preview = terms["generic_preview"]
    require(terms["source_refs"] == [pin["id"]] and preview["method"] == "previewRedeem"
            and preview["output_units"] == "cUSD" and preview.get("output_decimals", 18) == 18
            and terms["holder_max_redeem"] is None and terms["holder_max_withdraw"] is None
            and exits["global_executable_capacity"] is None, "Unexpected exit scope")
    cases = {}
    for case in preview.get("cases", [preview]):
        amount = units(case["input_raw"])
        require(amount in (1000, 10000, 100000) and amount not in cases
                and case.get("input_units", "stcUSD shares") == "stcUSD shares"
                and case["output_units"] == "cUSD"
                and str(case["output_raw"]).isdigit(), "Invalid native exit case")
        cases[amount] = units(case["output_raw"])
    ladder_rows = "".join(
        f"<tr><td>{amount:,}</td><td>{cases[amount]:,.6f}</td><td>Generic preview</td></tr>"
        if amount in cases else f"<tr><td>{amount:,}</td><td>Unmeasured</td><td>No sized read</td></tr>"
        for amount in (1000, 10000, 100000)
    )
    cap_bytes = cap_export.read_bytes()
    if acceptance is not None:
        require(sha256(cap_bytes).hexdigest() == CAP_HASH, "Unexpected public Cap input")
    cap = json.loads(cap_bytes)
    require(cap["stcusd"]["address"].lower() == VAULT.split(":")[-1]
            and cap["chain"] == "ethereum" and cap["contracts"]["cusd_vault"].lower() == CUSD,
            "Unexpected Cap component")
    idle = cap["reserve_composition"]["idle_vs_deployed"]["idle_or_available_usd"]
    book = cap["summary"]
    issuer = "Exact issuer documentary coverage is pending."
    issuer_links = ""
    if issuer_export:
        issuer_bytes = issuer_export.read_bytes()
        require(sha256(issuer_bytes).hexdigest() ==
                "dbd868c33c3b97e22e2a4cf4edfc813e0d569765695844f2effc61091d295e3e",
                "Unaccepted issuer export")
        evidence = json.loads(issuer_bytes)
        issuer = evidence["staging_wording"]
        issuer_links = (f'<p>DeFiAnalyst · {escape(evidence["source_review_date"])} · '
                        '<a href="https://docs.cap.app/resources/terms-and-conditions/platform-terms-of-use.md">Platform terms</a></p>')
    quote_panel = "<p>The latest native observation covers the cUSD leg. Historical USDC measurements follow.</p>"
    if quote_export:
        quote_bytes = quote_export.read_bytes()
        require(sha256(quote_bytes).hexdigest() ==
                "8629a736134cb8d6d8c23765d87ef167eb0ebfb2e9be41d358730567e5fc7065",
                "Unaccepted quote export")
        quote_data = json.loads(quote_bytes)
        require(quote_data["chain_id"] == 1, "Unexpected quote chain")
        rows = []
        for symbol, address in (("stcUSD", VAULT.split(":")[-1]), ("cUSD", CUSD)):
            leg = quote_data["assets"][symbol]
            require(leg["token_in"].lower() == address and leg["output_unit"] == "USDC"
                    and leg["output_decimals"] == 6, "Wrong quote identity")
            for quote in leg["quotes"]:
                output = Decimal(quote["output_raw"]).scaleb(-6)
                rows.append(f'<tr><td>{quote["input_tokens"]:,} {symbol}</td><td>{output:,.6f}</td>'
                            f'<td>{escape(quote["provider_generated_at"])}</td></tr>')
        quote_panel = (
            '<table class="exit-table"><thead><tr><th scope="col">Native units in</th>'
            '<th scope="col">USDC before gas</th><th scope="col">Provider time</th></tr>'
            f'</thead><tbody>{"".join(rows)}</tbody></table>'
            '<p>DexTracker · Kyber quotes. stcUSD routes through ERC-4626 redemption into cUSD, then Cap conversion. '
            'cUSD routes through Cap conversion alone. Provider timestamps are later than local receipt clocks. '
            'Holder eligibility, minimum output and settlement remain unverified.</p>'
        )
    policy = pin["freshness_policy_seconds"]
    expiry_ms = "" if policy is None else str(int((source_clock.timestamp() + policy) * 1000))
    html = f"""<!doctype html>
<html lang="en" data-theme="light">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>stcUSD · Vault monitor preview</title>
<link rel="stylesheet" href="../../css/vault-monitor.css">
<style>
main > .panel {{margin-bottom: 14px; overflow:hidden}}
.panel h2 {{margin-bottom: 8px}}
.panel h3 {{margin: 12px 0 6px}}
.exit-table {{width:100%; border-collapse:collapse; font-size:.9rem; display:block; overflow-x:auto}}
.nav-wrap {{overflow:hidden}}
.exit-table th,.exit-table td {{text-align:left; padding:8px 4px; border-bottom:1px solid var(--line); vertical-align:top}}
.history-scroll {{max-height:260px; overflow:auto; border:1px solid var(--line); border-radius:10px}}
.nav-chart {{width:100%; height:190px; background:var(--surface); border:1px solid var(--line); border-radius:12px}}
.axis-grid {{display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px}}
.axis-card {{padding:12px; border:1px solid var(--line); border-radius:10px}}
.intro .description {{margin-left: 0}}
@media (max-width: 520px) {{.metric-value, .metric-value.missing {{font-size: clamp(15px, 4.5vw, 22px); overflow-wrap:anywhere}}}}
</style>
<script>try{{if(localStorage.getItem('vault-theme')==='dark')document.documentElement.dataset.theme='dark'}}catch(e){{}}</script>
</head>
<body>
<header class="site-header"><div class="shell header-inner"><a class="brand" href="../../">Risk Dashboard / Vaults</a><div class="header-tools"><span class="preview-tag">Staging preview</span><button id="theme-toggle" type="button">Dark mode</button></div></div></header>
<main class="shell">
<section class="intro"><div><div class="title-row"><h1>stcUSD</h1><span class="chain-tag">Ethereum</span></div><p class="subtitle">Cap savings vault</p><p class="description">An ERC-4626 share denominated in cUSD.</p></div><div class="source-clock"><strong>{escape(pin['block_time'])}</strong><span>VaultTracker · Block {pin['block_number']:,}</span></div></section>
<div class="snapshot-notice"><span><strong id="native-status" data-expiry="{expiry_ms}">Dated native observation.</strong> Source clocks are shown separately.</span><a class="notice-link" href="#sources">Source details</a></div>
<section class="metrics" id="summary-metrics" aria-label="Six-axis vault summary">
<div class="metric"><div class="metric-label">NAV &amp; stability</div><div class="metric-value">{nav:,.9f}</div><div class="metric-note">cUSD/share · {len(samples)} native observations</div></div>
<div class="metric"><div class="metric-label">Backing &amp; strategy</div><div class="metric-value">{assets/10**6:,.3f}m</div><div class="metric-note">Reported assets in cUSD · no USD mark</div></div>
<div class="metric"><div class="metric-label">Liquidity &amp; exit</div><div class="metric-value">Two legs</div><div class="metric-note">stcUSD → cUSD → USDC</div></div>
<div class="metric"><div class="metric-label">Dependencies</div><div class="metric-value">cUSD</div><div class="metric-note">Reserve, borrower, restaker and USDC risks</div></div>
<div class="metric"><div class="metric-label">Contract &amp; admin</div><div class="metric-value missing">Partial</div><div class="metric-note">Authority and assurance gaps</div></div>
<div class="metric"><div class="metric-label">Issuer</div><div class="metric-value">4.0/10</div><div class="metric-note">RA issuer assessment · 26 Nov 2026</div></div>
</section>
<div class="nav-wrap"><nav class="section-nav" aria-label="Vault risk sections"><a href="#nav">NAV &amp; Stability</a><a href="#backing">Backing &amp; Strategy</a><a href="#exit">Liquidity &amp; Exit</a><a href="#dependencies">Dependencies</a><a href="#controls">Contract &amp; Admin</a><a href="#issuer">Issuer</a></nav><div class="nav-hint">Swipe or scroll for more sections</div></div>
<section class="panel" id="nav"><h2>NAV &amp; Stability</h2><p>{escape(history_note)} Native NAV is not a stcUSD market price or dollar cash quote.</p>
<svg id="nav-chart" class="nav-chart" viewBox="0 0 800 180" role="img" aria-label="Native stcUSD NAV history"></svg><p class="small-note">{len(samples)} of {len(samples)} observations · native cUSD/share · ordinary cadence approximately 8 hours.</p>
<details><summary>Exact NAV observations</summary><div class="history-scroll"><table id="nav-history" class="exit-table"><thead><tr><th scope="col">Observed at</th><th scope="col">cUSD per share</th></tr></thead><tbody>{history_rows}</tbody></table></div></details>
<p>No qualified PegTracker stcUSD price or peg series is attached. The underlying cUSD market signal is shown separately below.</p></section>
<section class="panel" id="backing"><h2>Backing &amp; Strategy</h2><div id="backing-accounting"><p>Supply was <strong>{supply:,.6f} stcUSD shares</strong> against <strong>{assets:,.6f} cUSD</strong> reported totalAssets. Direct custody was <strong>{held:,.6f} cUSD</strong>, leaving <strong>{excess:,.6f} cUSD</strong> physical-minus-reported.</p><p>The residual is observed, not automatically distributable NAV, cash or yield. stcUSD is a wrapper claim on cUSD; custody here does not add reserve to the parent system.</p></div><div id="backing-coverage"><p><strong>Coverage perimeter:</strong> native assets/supply reconcile to {nav:,.9f} cUSD/share. Independent USD recovery coverage is unmeasured because parent cUSD collateral, enforceability, liquidation and realization time are outside wrapper accounting.</p></div></section>
<section class="panel" id="exit"><h2>Liquidity &amp; Exit</h2>
<h3>1. Native redemption · stcUSD → cUSD</h3>
<table class="exit-table"><thead><tr><th scope="col">Shares in</th><th scope="col">cUSD out</th><th scope="col">Evidence</th></tr></thead>
<tbody>{ladder_rows}</tbody></table>
<p>Block {pin['block_number']:,}. Holder-scoped maxRedeem and maxWithdraw, fees and delivery remain unverified.</p>
<h3>2. Final cash · cUSD → USDC</h3>
{quote_panel}
<table class="exit-table" id="primary-exit"><thead><tr><th>Historical shares</th><th>cUSD preview</th><th>USDC quote</th><th>Evidence</th></tr></thead><tbody><tr><td>10,000</td><td>10,932.277205</td><td>10,932.221442</td><td>Read-only · 30 Nov pin</td></tr><tr><td>100,000</td><td>109,322.772051</td><td>109,322.214423</td><td>Read-only · 30 Nov pin</td></tr><tr><td>1,000,000</td><td>1,093,227.720510</td><td>1,093,222.144232</td><td>Read-only · 30 Nov pin</td></tr></tbody></table><p>At that pin direct USDC was zero. Every rung required strategy release. The 8.056m USDC reserve-available and Yearn maxWithdraw bounds were shared, not dedicated stcUSD capacity.</p><p><strong>Observed composed case:</strong> a separate November 30 transaction redeemed 6.519928 stcUSD into 7.127762 cUSD and paid 7.127725 USDC to the share owner, funded by a Yearn withdrawal. It proves both legs completed for that historical small case, not current or universal capacity.</p>
<h3 id="secondary-depth">Direct secondary sale · stcUSD</h3><p><strong>Unresolved depth.</strong> Dated source-excluded indications returned 3,460.198891, 5,418.669006 and 5,118.976944 USDC for 10k, 100k and 1m stcUSD. These severely non-monotonic, unpinned outputs are not executable evidence; no threshold is inferred.</p></section>
<section class="panel" id="dependencies"><h2>Dependencies</h2><p>cUSD bears reserve, borrower, restaker and USDC concentration risk. The public Cap book marked backing at {book['total_backing']/10**6:,.3f}m USD against {book['total_supply']/10**6:,.3f}m cUSD on {escape(cap['timestamp'])}, block {cap['block_number']:,}.</p><p><a href="https://tidresearch.com/dashboards/?asset=cusd">cUSD dashboard</a> · <a href="https://tidresearch.com/dashboards/data/cap_family.json">Public Cap family export</a> · <a href="/reports/cusd/">cUSD staging report</a></p></section>
<section class="panel" id="controls"><h2>Contract &amp; Admin</h2><div id="contract-authority"><p>The exact share and cUSD accounting asset are source-bound at the native pin. Current upgrade administrator, pause/emergency roles, fee authority and holder-specific withdrawal limits remain unqualified; cUSD controls are not inherited as stcUSD controls.</p></div><div id="contract-assurance" class="axis-grid"><div class="axis-card"><strong>Tests</strong><p>Identity, raw arithmetic, history head and preview cases passed intake.</p></div><div class="axis-card"><strong>Bounties</strong><p>Exact in-scope coverage unverified.</p></div><div class="axis-card"><strong>Specifications</strong><p>ERC-4626 mechanics documented; deployed correspondence partial.</p></div><div class="axis-card"><strong>Audit coverage</strong><p>Exact deployed vault and current authority coverage unverified.</p></div></div></section>
<section class="panel" id="issuer"><h2>Issuer</h2><p id="issuer-summary">{escape(issuer)}</p><div id="issuer-sources">{issuer_links}<p>Issuer <strong>4.0/10</strong> · RiskAnalyst · November 26, 2026. Overall remains provisional at 4.5/10. Last full review August 24, 2026.</p></div>
<div id="issuer-events"><details><summary>December 2, 2026 · Pendle stcUSD incentives announced</summary>
<p>Cap announced rewards for Pendle stcUSD yield tokens. The incentives have their own terms. DeFiAnalyst found no change to native redemption rights in the announcement. Reviewed December 20, 2026. <a href="https://www.cap.app/blog/stcusd-launched-on-pendle-with-up-to-25m-cap-rewards">Cap announcement</a></p></details></div></section>
<section class="panel" id="sources"><h2>Source details</h2><p>Native block time {escape(pin['block_time'])} · Retrieved {escape(pin['retrieved_at'])}<br>Generation <code style="overflow-wrap:anywhere">{escape(client.generation_id)}</code></p><p><a href="https://etherscan.io/block/{pin['block_number']}">Ethereum pin</a> · <a href="https://etherscan.io/address/{VAULT.split(':')[-1]}">Vault contract</a> · <a href="https://docs.cap.app/concepts/vault">Cap redemption design</a></p></section>
</main>
<script>
setInterval(async () => {{
  try {{
    const response = await fetch(location.href, {{cache:'no-store'}});
    if (!response.ok) return;
    const next = new DOMParser().parseFromString(await response.text(), 'text/html');
    if (next.querySelector('#sources code')?.textContent && next.querySelector('#sources code').textContent !== document.querySelector('#sources code').textContent) location.reload();
  }} catch {{ /* Retain the last displayed observation while offline. */ }}
}}, 300000);
const freshness = document.getElementById('native-status');
const historyValues = [...document.querySelectorAll('#nav-history tbody tr')].reverse().map(row => Number(row.cells[1].textContent.replaceAll(',', '')));
if (historyValues.length > 1) {{
  const lo = Math.min(...historyValues), hi = Math.max(...historyValues), svg = document.getElementById('nav-chart');
  const points = historyValues.map((value, i) => `${{20 + i * 760 / (historyValues.length - 1)}},${{160 - (value - lo) * 120 / (hi - lo)}}`).join(' ');
  svg.innerHTML = `<polyline points="${{points}}" fill="none" stroke="currentColor" stroke-width="3"/><text x="20" y="174" fill="currentColor">${{lo.toFixed(9)}}</text><text x="660" y="28" fill="currentColor">${{hi.toFixed(9)}}</text>`;
}}
function updateFreshness() {{
  const expiry = freshness.dataset.expiry;
  if (expiry && Date.now() >= Number(expiry)) freshness.textContent = 'Stale native observation.';
}}
updateFreshness();
setInterval(updateFreshness, 60000);
const toggle = document.getElementById('theme-toggle');
function applyTheme(theme) {{
  document.documentElement.dataset.theme = theme;
  toggle.textContent = theme === 'dark' ? 'Light mode' : 'Dark mode';
}}
applyTheme(document.documentElement.dataset.theme);
toggle.onclick = () => {{
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try {{localStorage.setItem('vault-theme',next)}} catch(e) {{}}
}};
</script></body></html>
"""
    html = html.replace("The residual is observed, not automatically distributable NAV, cash or yield.", custody_note)
    html = html.replace("Current upgrade administrator, pause/emergency roles, fee authority and holder-specific withdrawal limits remain unqualified; cUSD controls are not inherited as stcUSD controls.",
                        "At Ethereum block 26,500,197 on November 26, SecurityAnalyst matched the UUPS implementation and found a 24-hour upgrade timelock. A 3-of-5 Safe could propose, execute and cancel. The review found 24-hour reward vesting and no share pause, queue or cooldown on the examined path. Other roles and current holder limits remain open.")
    return (html.replace("Identity, raw arithmetic, history head and preview cases passed intake.",
                         "The June 12 repository inventory includes stake and withdrawal tests. Deployed CI coverage is unverified.")
            .replace("Exact deployed vault and current authority coverage unverified.",
                     "Trail of Bits (May 15, 2025): the StakedCap fix for TOB-CAP-4 corresponds to reviewed code. Full deployment lineage remains open."))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("manifest", "acceptance", "cap_export", "output"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--issuer-export", type=Path)
    parser.add_argument("--quote-export", type=Path)
    args = parser.parse_args()
    args.output.write_text(build(args.manifest, args.acceptance, args.cap_export, args.issuer_export, args.quote_export))
