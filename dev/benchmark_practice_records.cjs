/** Isolated IndexedDB benchmark. Never connects to the product DB. */
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
/** Run reproducible synthetic workloads; return timings, not paint completion. */
async function main(){
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{
 const page=await browser.newPage({viewport:{width:1280,height:900}});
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
 for(const minutes of [0,3,5,10,30,60,120]){
 const f=createBaselineFixture('storage',minutes*600,'standard');
 const session=createPracticeGraphSession(f.timeline,f.mode);
 for(const o of f.observations)session.observe(o.seconds,o.sample);
 const data=session.finish();
 const conditions=createPracticeStartConditions({title:'Benchmark',artist:'Synthetic',mode:'standard',activeTrackIds:['basic'],effectiveTrackDifficulty:{basic:1,optional:2,extra:3}});
 const result=buildPracticeResult(conditions,{...f.summary,missCount:Math.max(1,f.summary.missCount)},{kind:'data',data});
 bases.push({minutes,conditions,result,bytes:getPracticeGraphByteLength(data)});
 }
 const rows=[];
 for(const mix of ['ordinary','long-mixed']){
 const name='spred-benchmark-'+crypto.randomUUID(), db=createPracticeRecordDb({name});
 await db.query(); const before=(await navigator.storage.estimate()).usage;
 let logicalBytes=0;
 const candidate=i=>{
 const indices=mix==='ordinary'?[1,2,3,1,2,3,1,2,0,1]:[1,2,3,4,5,6,1,2,0,1];
 const base=bases[indices[i%10]], result=structuredClone(base.result);
 // Per-record numeric variation avoids identical graph payloads.
 if(i%10===9) result.graph={kind:'error'};
 else {let seed=i+1;for(const key of ['pitch','timing'])for(let j=0;j<result.graph.data.scatter[key].error.length;j++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;result.graph.data.scatter[key].error[j]=(seed%199)-99;}}
 result.title='Chart '+Math.floor(i/10)+' run '+i; result.totalScore+=i;
 const c=codec.createPracticeRecordCandidate({run:{conditions:base.conditions,runId:crypto.randomUUID(),startSeconds:0,isRangePractice:false,chartDurationMs:Math.max(100,base.minutes*60000),chartNoteCount:1},result,reason:'targets-complete',completedAtMs:1700000000000+i,eligibility:{kind:'eligible'}},Math.floor(i/10).toString(16).padStart(64,'0'));
 if(!c)throw Error('invalid candidate '+i);
 return {c,bytes:i%10===9?0:base.bytes};
 };
 const input=c=>({runId:c.summary.runId,chartHash:c.summary.chartHash,judgeVersion:c.summary.judgeVersion,summary:c.summary,detail:c.detail,canStart:()=>true,onStarted:()=>{},decide:s=>{const p=policy.planPracticeRecordSave(c,s.duplicate,s.rows,s.count,2000);return p.kind==='insert'?{kind:'write',replaceKey:p.replaceSequence,result:p}:{kind:'skip',result:p}}});
 const writes=[];
 try{
 for(let i=0;i<1000;i++){
 const {c,bytes}=candidate(i);const t=performance.now();await db.save(input(c));writes.push(performance.now()-t);logicalBytes+=bytes;
 if(![100,500,1000].includes(i+1))continue;
 const all=await db.query(), pair=await db.readPair(i+1), summary=codec.readPracticeRecordSummary(pair.summary);
 if(summary.kind!=='valid')throw Error('invalid summary');
 const chart=[c.summary.chartHash,c.summary.judgeVersion];
 const current=await db.query(chart);
 const m={mix,count:i+1,logicalBytes,usageDelta:(await navigator.storage.estimate()).usage-before,writeMs:stats(writes),currentReadMs:await measure(()=>db.query(chart)),currentRankMs:await measure(()=>policy.rankPracticeRecords(current.rows,...chart)),allReadMs:await measure(()=>db.query()),allGroupMs:await measure(()=>policy.collectPracticeRecordGroups(all.rows)),detailReadMs:await measure(()=>db.readPair(i)),detailRestoreMs:await measure(()=>codec.restorePracticeRecord(summary.summary,pair.detail))};
 // Separate valid graph detail from every tenth error record.
 const graphPair=await db.readPair(i), graphSummary=codec.readPracticeRecordSummary(graphPair.summary);
 const restored=codec.restorePracticeRecord(graphSummary.summary,graphPair.detail);
 if(restored.kind!=='valid')throw Error('restore');
 document.querySelectorAll('dialog[open]').forEach(d=>d.close());
 const dialog=document.querySelector('#practice-result');dialog.showModal();
 m.graphSetupLayoutMs=await measure(()=>{renderPracticeGraph(dialog,restored.result.graph.kind==='data'?restored.result.graph.data:null);dialog.getBoundingClientRect()});
 dialog.close();await new Promise(r=>setTimeout(r,0));
 m.graphDisposed=document.querySelectorAll('.practice-graph').length===0;
 rows.push(m);
 }
 }finally{db.close();await new Promise((resolve,reject)=>{const r=indexedDB.deleteDatabase(name);r.onsuccess=resolve;r.onerror=()=>reject(r.error)})}
 }
 return {rows,fixtures:bases.map(b=>({minutes:b.minutes,bytes:b.bytes})),userAgent:navigator.userAgent};
 });
 const dest=path.join(__dirname,'../../.agents/tmp/practice-storage-measurement.json');fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,JSON.stringify({at:new Date().toISOString(),cpu:os.cpus()[0].model,browser:browser.version(),...report},null,2));
 console.log(dest);console.log(JSON.stringify(report.rows.map(({mix,count,usageDelta,allReadMs,currentReadMs,writeMs})=>({mix,count,usageDelta,allReadMedian:allReadMs.median,allReadP95:allReadMs.p95,currentReadP95:currentReadMs.p95,writeP95:writeMs.p95})),null,2));
 }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});


