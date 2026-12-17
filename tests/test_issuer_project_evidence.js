const assert=require('node:assert/strict'),fs=require('fs'),vm=require('vm');
const ctx={Date,Number,console,fetch:()=>Promise.resolve({ok:false}),document:{querySelectorAll:()=>[]},CommonRenderer:{_escapeAttr:x=>String(x).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;'),issuerPanelHtml:()=>'<b>Authored 5.5/10</b>'}};vm.createContext(ctx);vm.runInContext(fs.readFileSync('js/issuer-project-evidence.js','utf8'),ctx);
const r=ctx.IssuerProjectEvidence,d=JSON.parse(fs.readFileSync('data/issuer_project_evidence.json'));
const scoped=r.html(d,'usdm');assert.match(scoped,/Mento Labs GmbH/);assert.match(scoped,/data-issuer-da-summary/);assert.match(scoped,/data-issuer-source-checks/);assert.doesNotMatch(scoped,/Searched · not found/);const oldMento=structuredClone(d);delete oldMento.component_profiles;const h=r.html(oldMento,'usdm');assert.match(h,/Mento Labs GmbH/);assert.match(h,/Searched · not found/);assert.match(h,/Passed · execution unverified/);assert.match(h,/Executed · tracker evidence/);assert.match(h,/events never update/i);assert.match(h,/historical completeness unverified/);
const legacy=structuredClone(d);delete legacy.component_profiles;const sat=r.html(legacy,'usdat');assert.match(sat,/Saturn Global Capital/);assert.match(sat,/Entity not identified in reviewed scope · issuer/);assert.match(sat,/not_monitored_or_unmapped/);assert.doesNotMatch(sat,/No governance activity/);
assert.match(r.html(null,'usdat'),/unavailable/);assert.match(r.html(d,'unknown'),/not yet published/);
const x=structuredClone(d);x.projects.saturn.facts[0].value='<script>x</script>';delete x.component_profiles;assert.doesNotMatch(r.html(x,'usdat'),/<script>/);
assert.match(ctx.CommonRenderer.issuerPanelHtml({asset_slug:'usdat'}),/Authored 5.5\/10/);
const mento=d.projects.mento.events;assert.equal(mento.filter(x=>x.title.startsWith('MGP-20:')).length,1,'initiative milestones grouped');
assert.ok(!('scores' in d.projects.mento));assert.ok(!JSON.stringify(d).includes('collisions'));
console.log('PASS issuer status/source/scope, governance execution/grouping, missing/stale coverage, escaping and preserved authored score');

const sc=r.html(d,'strcx');assert.match(sc,/Backed Assets \(JE\) Limited/);assert.match(sc,/Backed Finance AG · tokenizer/);assert.match(sc,/Not exported; unavailable/);assert.doesNotMatch(sc,/Swiss DLT-regulated/);
const su=r.html(d,'susdat');assert.match(su,/legal facts were not exported/i);assert.doesNotMatch(su,/British Virgin Islands|Delaware|STRC is preferred equity/);assert.match(r.html(d,'strc'),/Certificate and dividend legal clocks/);assert.match(r.html(d,'apyusd'),/cooldown/);assert.doesNotMatch(r.html(d,'apxusd'),/~20-day/);
for (const asset of ['usdai','susdai','yzusd','syzusd']) {
 const html=r.html(d,asset);assert.match(html,/data-issuer-summary/);assert.match(html,/Legal, custody and assurance details/);assert.doesNotMatch(html,/<details[^>]*\bopen\b/);assert.match(html,/What can holders claim/);
}
assert.doesNotMatch(r.html(d,'usdai'),/GPU Finance Ltd\./);assert.match(r.html(d,'susdai'),/GPU Finance Ltd\./);assert.doesNotMatch(r.html(d,'usdai'),/Genesys Protocol/);
assert.match(r.html(d,'yzusd'),/immediate redemption nor par liquidity is guaranteed/);
console.log('PASS bounded compact summaries, closed evidence, exact component scope and retained exit caveats');
const sky=r.html(d,'usds'),savings=r.html(d,'susds');assert.match(sky,/Skybase International/);assert.match(sky,/events_withheld_pending_owner_repair/);assert.doesNotMatch(sky,/Executed · tracker evidence/);assert.match(savings,/savings share redeemable into USDS/);assert.doesNotMatch(savings,/James Asset|TACO Foundation/);assert.equal(d.projects.maker.events.length,0);assert.equal(d.projects.maker.facts.length,28);assert.match(sky,/No named independent auditor opinion/);console.log('PASS Sky scope, assurance unknown and held governance execution claims');
