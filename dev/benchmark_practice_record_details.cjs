/** Isolated IndexedDB benchmark. Never connects to the product DB. */
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
/** Run reproducible synthetic workloads; return timings, not paint completion. */
async function main(){
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{
 const page=await browser.newPage({viewport:{width:1280,height:900}});
 await page.route('**/src/app/game/graph/render/practice_graph_ui.ts*',async route=>{
 const response=await route.fetch();let body=await response.text();
 if(!body.includes('function draw() {'))throw Error('draw probe mismatch');
 body=body.replace('function draw() {', 'function draw() { const t=performance.now(); try { return drawBody(); } finally { (window.__recordDrawTimes ||= []).push(performance.now()-t); } } function drawBody() {');
 await route.fulfill({response,body});
 });
 await page.goto(process.env.TEST_URL||'http://127.0.0.1:5199/');
 const report=await page.evaluate(async()=>{
 const {createPracticeRecordDb}=await import('/src/infra/practice_record_db.ts');
 const codec=await import('/src/app/game/records/practice_record_codec.ts');
 const policy=await import('/src/app/game/records/practice_record_policy.ts');
 const {createBaselineFixture}=await import('/dev/practice-graph-baseline/fixtures.ts');
 const {createPracticeGraphSession}=await import('/src/app/game/graph/practice_graph_session.ts');
 const {createPracticeStartConditions,buildPracticeResult}=await import('/src/app/game/result/practice_result_builder.ts');
 const {getPracticeGraphByteLength}=await import('/src/app/game/graph/data/practice_graph_data.ts');
 const {renderPracticeGraph}=await import('/src/app/game/graph/render/practice_graph_ui.ts');
 const stats=a=>{const b=a.slice().sort((x,y)=>x-y);return {first:a[0],median:b[Math.floor(b.length/2)],p95:b[Math.ceil(b.length*.95)-1],max:b.at(-1),samples:a}};
 const measure=async fn=>{const a=[];for(let i=0;i<21;i++){const t=performance.now();await fn();a.push(performance.now()-t)}return stats(a)};
 const bases=[];
 for(const minutes of [3,5,10,30,60,120]){
 for(const density of ["dense","sparse"]){
 const f=createBaselineFixture('storage',minutes*600,'standard');
 const session=createPracticeGraphSession(f.timeline,f.mode);
 for(const [index,o] of f.observations.entries())if(density==="dense" || index%10===0)session.observe(o.seconds,o.sample);
 const data=session.finish();
 const conditions=createPracticeStartConditions({title:'Benchmark',artist:'Synthetic',mode:'standard',activeTrackIds:['basic'],effectiveTrackDifficulty:{basic:1,optional:2,extra:3}});
 const result=buildPracticeResult(conditions,{...f.summary,missCount:Math.max(1,f.summary.missCount)},{kind:'data',data});
 bases.push({minutes,density,conditions,result,bytes:getPracticeGraphByteLength(data)});
 }
 }

 const rows=[],name='spred-detail-benchmark-'+crypto.randomUUID(),db=createPracticeRecordDb({name});
 try {
 for(const [index,base] of bases.entries()){
 const c=codec.createPracticeRecordCandidate({run:{conditions:base.conditions,runId:crypto.randomUUID(),startSeconds:0,isRangePractice:false,chartDurationMs:base.minutes*60000,chartNoteCount:1},result:base.result,reason:'targets-complete',completedAtMs:1700000000000+index,eligibility:{kind:'eligible'}},index.toString(16).padStart(64,'0'));
 if(!c || c.detail.graph.kind!=='data')throw Error('normal graph required');
 await db.save({runId:c.summary.runId,chartHash:c.summary.chartHash,judgeVersion:c.summary.judgeVersion,summary:c.summary,detail:c.detail,canStart:()=>true,onStarted:()=>{},decide:()=>({kind:'write',replaceKey:null,result:'insert'})});
 const key=index+1;
 // First read is captured before warmed repeated reads; OS caches are not cleared.
 let pair;const start=performance.now();pair=await db.readPair(key);const firstReadMs=performance.now()-start;
 const summary=codec.readPracticeRecordSummary(pair.summary);
 if(summary.kind!=='valid')throw Error('summary');
 const restored=codec.restorePracticeRecord(summary.summary,pair.detail);
 if(restored.kind!=='valid'||restored.result.graph.kind!=='data'||restored.result.graph.data.scatter.pitch.atMs.length===0)throw Error('normal nonempty graph required');
 const graph=restored.result.graph.data;
 const row={minutes:base.minutes,category:base.minutes<=10?'ordinary':'exceptional',density:base.density,bytes:base.bytes,pitchPoints:graph.scatter.pitch.atMs.length,timingPoints:graph.scatter.timing.atMs.length,firstReadMs,
 readMs:await measure(()=>db.readPair(key)),summaryValidateMs:await measure(()=>codec.readPracticeRecordSummary(pair.summary)),detailValidateRestoreMs:await measure(()=>codec.restorePracticeRecord(summary.summary,pair.detail))};
 document.querySelectorAll('dialog[open]').forEach(d=>d.close());
 const dialog=document.querySelector('#practice-result');dialog.showModal();
 row.trendSetupDrawLayoutMs=await measure(()=>{renderPracticeGraph(dialog,graph);dialog.getBoundingClientRect()});
 await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
 const select=dialog.querySelector('.practice-graph-select');
 for(const view of ['pitch','timing']){
 const drawTimes=[],handlerTimes=[];
 for(let n=0;n<21;n++){
 select.value='trend';select.dispatchEvent(new Event('change'));await new Promise(r=>requestAnimationFrame(r));
 window.__recordDrawTimes=[];select.value=view;const t=performance.now();select.dispatchEvent(new Event('change'));handlerTimes.push(performance.now()-t);
 await new Promise(r=>requestAnimationFrame(r));
 if(!window.__recordDrawTimes.length)throw Error('missing draw sample');
 drawTimes.push(window.__recordDrawTimes.at(-1));
 }
 row[view+'SwitchHandlerMs']=stats(handlerTimes);row[view+'DrawMs']=stats(drawTimes);
 }
 dialog.close();await new Promise(r=>setTimeout(r,0));row.graphDisposed=document.querySelectorAll('.practice-graph').length===0;
 rows.push(row);
 }
 }finally{db.close();await new Promise((resolve,reject)=>{const r=indexedDB.deleteDatabase(name);r.onsuccess=resolve;r.onerror=()=>reject(r.error)})}
 return {rows,userAgent:navigator.userAgent};
 });
 const dest=path.join(__dirname,'../../.agents/tmp/practice-detail-measurement.json');fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,JSON.stringify({at:new Date().toISOString(),cpu:os.cpus()[0].model,browser:browser.version(),...report},null,2));
 console.log(dest);console.log(JSON.stringify(report.rows.map(r=>({minutes:r.minutes,density:r.density,readP95:r.readMs.p95,restoreP95:r.detailValidateRestoreMs.p95,trendP95:r.trendSetupDrawLayoutMs.p95,pitchP95:r.pitchDrawMs.p95,timingP95:r.timingDrawMs.p95})),null,2));
 }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});

