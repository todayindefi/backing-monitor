/** Content-oriented served browser checks driven by the same content receipt. */
const fs=require('fs'),path=require('path');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'/home/danger/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
(async()=>{
 const [url,receiptPath,outDir]=process.argv.slice(2);if(!url||!receiptPath||!outDir)throw Error('Usage: node check_dashboard_browser.cjs URL CONTENT_RECEIPT OUTPUT_DIR');
 const receipt=JSON.parse(fs.readFileSync(receiptPath)),browser=await chromium.launch({executablePath:process.env.CHROME_BINARY||'/home/danger/.cache/puppeteer/chrome/linux-154.0.8037.57/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});
 fs.mkdirSync(outDir,{recursive:true});const cases=[];
 try{for(const width of [390,1440])for(const theme of ['light','dark']){
  const page=await browser.newPage({viewport:{width,height:1000},colorScheme:theme}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(url,{waitUntil:'networkidle'});
  const actualTheme=await page.evaluate(()=>document.documentElement.dataset.theme||(document.body.classList.contains('dark')?'dark':'light'));
  if(actualTheme!==theme){const toggle=page.locator('#theme-toggle,#theme').first();await toggle.click();}
  const verifiedTheme=await page.evaluate(()=>document.documentElement.dataset.theme||(document.body.classList.contains('dark')?'dark':'light'));
  if(verifiedTheme!==theme)throw Error('Theme verification failed: '+verifiedTheme+' expected '+theme);
  const capabilities={};
  for(const [id,c]of Object.entries(receipt.capabilities)){
   const el=page.locator(c.selector).first();await el.waitFor({state:'visible'});const text=(await el.innerText()).trim();
   if(!text)throw Error(id+': empty required element');
   for(const term of c.expected_text||[])if(!text.toLowerCase().includes(term.toLowerCase()))throw Error(id+': missing required content '+term);
   for(const href of c.expected_link_hrefs||[])if(!await el.locator('a[href="'+href+'"]').count())throw Error(id+': missing approved dependency target '+href);
   if(c.expected_canvas_min && await el.locator('canvas').count()<c.expected_canvas_min)throw Error(id+': missing chart canvas');
   if(c.expected_svg_min && await el.locator('svg').count()<c.expected_svg_min)throw Error(id+': missing source chart');
   if(c.expected_rows_min && await el.locator('tr').count()<c.expected_rows_min)throw Error(id+': missing ladder/accounting rows');
   if(c.expected_links_min && await el.locator('a[href]').count()<c.expected_links_min)throw Error(id+': missing dependency links');
   capabilities[id]={visible:true,state:c.state,text:text.slice(0,1200)};
  }
  let selectedData=null;
  if(receipt.data_assertions?.length){
   const data=selectedData=await (await page.request.get(new URL(receipt.data_url,await page.evaluate(()=>document.baseURI)).href)).json();
   for(const a of receipt.data_assertions){
    let value=a.path.split('.').reduce((o,k)=>o[k],data);
    if(a.format==='score')value=Number(value).toString()+'/10';
    if(a.format==='fixed_score')value=Number(value).toFixed(1)+'/10';
    if(a.format==='number')value=Number(value).toLocaleString('en-US',{maximumFractionDigits:a.decimals??6});
    const text=await page.locator(a.selector).innerText();
    if(!text.includes(String(value)))throw Error('Selected-data/DOM mismatch: '+a.path);
   }
  }
  const chartResults={};
  for(const a of receipt.chart_assertions||[]){
   const found=await page.evaluate(id=>{const c=typeof Chart!=='undefined'?Chart.getChart(document.getElementById(id)):null;return c?c.data.datasets.map(d=>d.data.filter(p=>p&&p.y!=null).length):null;},a.id);
   if(!found||found[0]<a.minimum_points)throw Error('Missing measured chart data: '+a.id);
   for(const [i,field] of (a.dataset_paths||[]).entries()){
    const values=field.split('.').reduce((o,k)=>o[k],selectedData);
    if(found[i]!==values.length)throw Error('Chart/source point count mismatch '+a.id+' dataset'+i);
   }
   chartResults[a.id]=found;
  }
  const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);if(errors.length||overflow)throw Error(JSON.stringify({errors,overflow}));
  await page.screenshot({path:path.join(outDir,width+'-'+theme+'.png'),fullPage:true});cases.push({width,theme,verifiedTheme,passed:true,capabilities,chartResults,errors,overflow});await page.close();
 }}finally{await browser.close()}
 fs.writeFileSync(path.join(outDir,'browser-qa.json'),JSON.stringify({url,passed:true,checked_capabilities:Object.keys(receipt.capabilities),cases},null,2));console.log(JSON.stringify({passed:true,cases:cases.length,checked_capabilities:Object.keys(receipt.capabilities)},null,2));
})().catch(e=>{console.error(e);process.exit(1)});
