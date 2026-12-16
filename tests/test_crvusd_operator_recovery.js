const fs=require('fs'),vm=require('vm'),assert=require('assert');
const context={CommonRenderer:{formatCurrency:v=>'$'+v.toFixed(2)},Date:class extends Date{static now(){return Date.parse('2026-12-16T05:00:00Z')}}};
vm.createContext(context);vm.runInContext(fs.readFileSync('js/renderers/crvusd.js','utf8'),context);
const r={schema_version:'crvusd-operator-recovery/1',status:'modeled',source_report_timestamp:'2026-12-16T04:36:28Z',operator_deployed_debt_usd:20,ex_pk_denominator_usd:100,legacy_collateral_usd:90,break_even_recovery_fraction:.5,scenarios:[0,.5,1].map(f=>({recovery_fraction:f,credited_amount_usd:20*f,modeled_collateral_ratio_pct:90+20*f}))};
const d={timestamp:r.source_report_timestamp,asset_specific:{operator_recovery_sensitivity:r}};
const render=x=>context.CrvUSDRenderer._operatorRecoveryPanel(x),clone=x=>JSON.parse(JSON.stringify(x));
const before=JSON.stringify(d),html=render(d);assert.match(html,/90.00%/);assert.match(html,/100.00%/);assert.match(html,/110.00%/);assert.match(html,/Break-even: 50.00%/);assert.match(html,/funded cash remain unverified/);assert.equal(JSON.stringify(d),before);
assert.match(render({asset_specific:{}}),/No qualified current scenario/);
for(const mutate of [x=>x.asset_specific.operator_recovery_sensitivity.status='unavailable',x=>x.asset_specific.operator_recovery_sensitivity.ex_pk_denominator_usd=0,x=>x.asset_specific.operator_recovery_sensitivity.scenarios[1].credited_amount_usd=999,x=>x.asset_specific.operator_recovery_sensitivity.break_even_recovery_fraction=2]){let x=clone(d);mutate(x);assert.match(render(x),/No qualified current scenario/)}
let stale=clone(d);stale.timestamp=stale.asset_specific.operator_recovery_sensitivity.source_report_timestamp='2026-12-15T00:00:00Z';assert.match(render(stale),/stale or does not match/);
let mismatch=clone(d);mismatch.timestamp='2026-12-16T04:00:00Z';assert.match(render(mismatch),/stale or does not match/);
let zero=clone(d);Object.assign(zero.asset_specific.operator_recovery_sensitivity,{operator_deployed_debt_usd:0,break_even_recovery_fraction:null,scenarios:[0,.5,1].map(f=>({recovery_fraction:f,credited_amount_usd:0,modeled_collateral_ratio_pct:90}))});assert.match(render(zero),/Undefined: no deployed operator debt/);
console.log('PASS fixture, missing/unavailable, stale/mixed clocks, inconsistent arithmetic, zero debt and no mutation');
