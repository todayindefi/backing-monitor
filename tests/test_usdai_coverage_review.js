const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const ctx=vm.createContext({console});vm.runInContext(fs.readFileSync('js/renderers/usdai.js','utf8'),ctx);
const render=ctx.UsdaiRenderer._renderCoverageReview,d=JSON.parse(fs.readFileSync('data/usdai_coverage_review.json'));
const text=render(d);assert(text.includes('0 default events out of 23'));assert(text.includes('not a comparable loan census'));assert(text.includes('2026-11-06T08:20:20'));assert(text.includes('100000'));assert(text.includes('113013.644957'));assert(text.includes('not USD notionals'));assert(text.includes('freshness is uncertified'));
for(const bad of [null,{}, {...d,chain_ids:[1,9745]}, {...d,status:'unavailable'}]) assert(render(bad).includes('Coverage review unavailable'));
const escaped={...d,title:'<script>unsafe</script>'};assert(!render(escaped).includes('<script>'));
assert(!text.includes('/home/'));assert(!text.includes('currentAssetAmount'));console.log('PASS coverage identity/failure/clock/units/escaping boundaries');
