const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const c={console,window:{}};vm.createContext(c);vm.runInContext(fs.readFileSync('js/renderers/common.js','utf8')+'\nglobalThis.common=CommonRenderer',c);vm.runInContext(fs.readFileSync('js/renderers/syrupusdc.js','utf8')+'\nglobalThis.syrup=SyrupUSDCRenderer',c);
const s={issuer_transparency:{schema_version:'syrup-transparency-availability/1',status:'unavailable',receipt:{received_at:'2026-12-11T02:41:44Z'},error_type:'<script>bad</script>'},transparency_adoption:{status:'unavailable'},loan_book:{active_loan_count:2,loans:[],credit_coverage:{complete:false,collateral_ratio_pct:null}}};
const html=c.syrup._renderTransparencyAdoption(s);assert.match(html,/Credit collateral source unavailable/);assert.match(html,/Missing coverage is not zero collateral/);assert.doesNotMatch(html,/<script>/);assert.match(html,/2026-12-11T02:41:44Z/);
assert.match(c.syrup._renderCreditDiscrepancies(s),/counts and repeated-allocation groups are unknown/);assert.doesNotMatch(c.syrup._renderCreditDiscrepancies(s),/0 below-par/);
assert.match(c.syrup._renderLoanBookHealth(s),/Native instrument book/);assert.doesNotMatch(c.syrup._renderLoanBookHealth(s),/No reported adverse flag/);
assert.equal(c.syrup._renderIssuerLiquidityProjection({asset_specific:s,liquidity:{issuer_projection:{rows:[{columns:{Amount:'unqualified stale cash'}}]}}}),'');
assert.equal(c.syrup._renderTransparencyAdoption({}),'');console.log('PASS unavailable credit source, native book, unknown counts, stale projection exclusion and escaping');

const family=c.syrup._renderCrossPoolFamilyContent({combined:{source_availability_by_pool:{syrupusdc:{status:'unavailable'}},total_aum_usd:100}},{},{});assert.match(family,/Family credit coverage incomplete/);assert.match(family,/missing categories are not zero/);assert.doesNotMatch(family,/No loans-only/);
