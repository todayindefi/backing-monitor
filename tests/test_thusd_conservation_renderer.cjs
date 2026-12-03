const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync('js/renderers/thusd.js', 'utf8'), sandbox);
function render(verified, delta_pct) {
  return sandbox.ThusdRenderer._renderConservationTable({
    tier1_supplies: {conservation: {thusd: {verified, delta_pct}}}
  });
}
for (const value of [null, undefined, 'partial']) {
  const html = render(value, null);
  assert(html.includes('Unverified / partial'));
  assert(!html.includes('BROKEN'));
  assert(!html.includes('text-green-600'));
}
assert(render(false, 0.2).includes('BROKEN'));
assert(render(true, 0).includes('text-green-600'));
assert(render(false, 0.2).includes('2.00e-1%'));
assert(sandbox.ThusdRenderer._renderConservationTable({
  vaulttracker_native_qualification: {qualifications: {source_clock_warnings: {stable: {seconds: 22.5}}}}
}).includes('Source clock warning'));
console.log('PASS unknown/partial, measured failure, verified success and percent units');
sandbox.CommonRenderer = {formatCurrencyExact: n => '$' + n};
const unknown = sandbox.ThusdRenderer._renderReserveComposition({on_chain_coverage: {}}, {});
assert(unknown.includes('Unavailable'));
assert(!unknown.includes('$0'));
assert(!unknown.includes('100.00%'));
const missingMark = sandbox.ThusdRenderer._renderReserveComposition({on_chain_coverage: {
  thbill_at_reserve: 100, thbill_nav_per_share: null, usdt_at_reserve: 10, usdc_at_reserve: 20
}}, {});
assert(missingMark.includes('Unavailable'));
assert(!missingMark.includes('$100'));
const measuredZero = sandbox.ThusdRenderer._renderReserveComposition({on_chain_coverage: {
  thbill_at_reserve: 0, thbill_nav_per_share: 1.1, usdt_at_reserve: 0, usdc_at_reserve: 0
}}, {});
assert(measuredZero.includes('$0'));
assert(!measuredZero.includes('Unavailable'));
console.log('PASS missing balances/NAV remain unavailable; measured zero remains zero');
sandbox.CommonRenderer.formatCurrency = n => n == null ? '—' : '$' + n;
assert(sandbox.ThusdRenderer._renderHeadlineCard({}, {}).includes('Unavailable'));
assert(sandbox.ThusdRenderer._renderHeadlineCard({}, {circulating_supply: 0, sthusd_supply: 0}).includes('$0'));
let destroyed = false, chartConfig;
const canvas = {};
sandbox.document = {getElementById: () => canvas};
sandbox.window = {_thusdReservesDonut: {destroy: () => {destroyed = true;}}};
sandbox.Chart = function(ctx, config) {chartConfig = config;};
sandbox.ThusdRenderer._renderReservesDonut({}, {});
assert(destroyed);
assert(canvas.hidden);
assert.equal(chartConfig, undefined);
sandbox.ThusdRenderer._renderReservesDonut({on_chain_coverage: {
  thbill_at_reserve: 0, thbill_nav_per_share: 1.1, usdt_at_reserve: 0, usdc_at_reserve: 0
}}, {});
assert(!canvas.hidden);
assert.equal(JSON.stringify(chartConfig.data.datasets[0].data), '[0,0,0]');
console.log('PASS unavailable headline and donut clear stale values; actual zero remains measured');
assert.equal(sandbox.ThusdRenderer._historyDate('2026-12-03T09:45:59+00:00').getTime(),
             sandbox.ThusdRenderer._historyDate('2026-12-03T09:45:59Z').getTime());
assert.equal(sandbox.ThusdRenderer._historyDate('2026-12-03T09:45:59').getTime(),
             sandbox.ThusdRenderer._historyDate('2026-12-03T09:45:59Z').getTime());
sandbox.ThusdRenderer._drawCoverageChart([
  {timestamp: '2026-12-03T09:00:00+00:00', on_chain_coverage_pct: 0.4},
  {timestamp: '2026-12-03T09:30:00Z', on_chain_coverage_pct: null, peg_market_price: 0.99},
  {timestamp: '2026-12-03T10:00:00Z', on_chain_coverage_pct: 0}
]);
assert.equal(JSON.stringify(chartConfig.data.datasets[0].data), '[40,0]');
assert(chartConfig.data.labels.every(d => Number.isFinite(d.getTime())));
console.log('PASS explicit UTC offsets/legacy UTC and market-only gaps; measured zero plotted');
