'use strict';
const {createHash}=require('node:crypto');
const core=require('./analytics.cjs');
const metrics=require('./metrics.cjs');
const catalog=require('./catalog.cjs');
const createLineage=require('./lineage.cjs');
const createLedger=require('./ledger.cjs');
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail=(status,message)=>Object.assign(Error(message),{status});
module.exports=function analyticsStore(db,siteId,clock=()=>Date.now(),{catalogSchema=null,lineage=createLineage(db,siteId,clock),ledger=createLedger(db,siteId,clock),discovery=null}={}){
  const provided=period=>({...ledger.metrics(period).items,...(discovery?.relevanceMetric()?{retrieval_relevance:discovery.relevanceMetric()}:{})});
  const empty=()=>({dataVersion:0,allowLocalModels:false,autoAdjust:true,policy:core.initialPolicy(),previousPolicy:null,analyses:0});
  db.exec(`CREATE TABLE IF NOT EXISTS analytics_state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS analytics_cohorts (id TEXT PRIMARY KEY, cohort_key TEXT UNIQUE NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL, date TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS analytics_receipts (request TEXT PRIMARY KEY, digest TEXT NOT NULL, response TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS analytics_reports (signature TEXT PRIMARY KEY, value TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS analytics_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL);`);
  db.prepare('INSERT OR IGNORE INTO analytics_state VALUES(1,?)').run(JSON.stringify(empty()));
  const load=()=>({...empty(),...JSON.parse(db.prepare('SELECT value FROM analytics_state WHERE id=1').get().value)});
  const save=s=>db.prepare('UPDATE analytics_state SET value=? WHERE id=1').run(JSON.stringify(s));
  const rows=()=>db.prepare('SELECT value FROM analytics_cohorts ORDER BY date,id').all().map(r=>JSON.parse(r.value));
  const status=()=>{const s=load();return {siteId,dataVersion:s.dataVersion,cohorts:db.prepare('SELECT count(*) AS n FROM analytics_cohorts').get().n,
    allowLocalModels:s.allowLocalModels,autoAdjust:s.autoAdjust,policy:s.policy,reportRuns:s.analyses,
    lineage:lineage.summary(),usageTargetIsEnforced:false,targetIsMeasuredAchievement:false,
    externalModelCalls:0,controlCenter:'disconnected',execution:'local service; no external actions or scheduled jobs'};};
  function prune(){
    const cutoff=new Date(clock()-397*86400000).toISOString().slice(0,10);
    const removed=db.prepare('DELETE FROM analytics_cohorts WHERE date<?').run(cutoff).changes;
    if(removed){const s=load();s.dataVersion++;save(s);}
    db.prepare('DELETE FROM analytics_receipts WHERE at<?').run(clock()-90*86400000);
    db.prepare('DELETE FROM analytics_reports WHERE at<?').run(clock()-90*86400000);
    lineage.prune();
  }
  // The model-assisted share metric comes from decision lineage, per workflow, never pooled.
  function withLineage(metricReport){
    const summary=lineage.summary();
    metricReport.items=metricReport.items.map(i=>i.id!=='model_assisted_share'?i:{...i,value:null,status:summary.workflows.length?'per-workflow':'unavailable',
      byWorkflow:summary.workflows.map(w=>({workflow:w.workflow,eligibleDecisions:w.eligibleDecisions,observedModelShare:w.observedModelShare,validatedModelShare:w.validatedModelShare})),
      reason:summary.workflows.length?'Reported per workflow; no cross-workflow value':'No recorded decisions yet'});
    return metricReport;
  }
  function read(path){prune();
    if(path==='/v1/analytics/status')return status();
    if(path==='/v1/analytics/metrics')return {siteId,...metrics.definitions};
    if(path==='/v1/analytics/audit')return {siteId,entries:db.prepare('SELECT action,detail,at FROM analytics_audit ORDER BY id DESC LIMIT 100').all().map(r=>({...r,detail:JSON.parse(r.detail)}))};
    if(path==='/v1/analytics/report')return {status:status(),report:JSON.parse(db.prepare('SELECT value FROM analytics_reports ORDER BY at DESC,rowid DESC LIMIT 1').get()?.value||'null')};
    throw fail(404,'Unknown analytics endpoint');
  }
  function mutate(path,input){
    prune();
    if(!input||input.siteId!==siteId||typeof input.requestId!=='string'||! /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/.test(input.requestId))throw fail(400,'Matching siteId and stable requestId required');
    const fingerprint=hash([path,input]), old=db.prepare('SELECT digest,response FROM analytics_receipts WHERE request=?').get(input.requestId);
    if(old){if(old.digest!==fingerprint)throw fail(409,'requestId already used for different analytics input');return {...JSON.parse(old.response),replayed:true};}
    let result;
    db.exec('BEGIN IMMEDIATE');
    try{
      const s=load(); // inside the transaction, so a second process cannot lose this update
      if(path==='/v1/analytics/ingest'){
        if(!Array.isArray(input.rows)||!input.rows.length||input.rows.length>100)throw fail(400,'One to 100 disjoint aggregate cohorts required');
        const incoming=input.rows.map(r=>{try{return core.validateRow(r,clock());}catch(e){throw fail(400,e.message);}});
        let updated=0,unchanged=0,older=0;
        for(const r of incoming){
          if(r.date<new Date(clock()-397*86400000).toISOString().slice(0,10))throw fail(400,'Cohort is outside the 397-day retention window');
          const key=hash([r.date,r.channel,r.campaign,r.segment,r.topic]);
          const current=db.prepare('SELECT * FROM analytics_cohorts WHERE id=?').get(r.id);
          if(current){
            if(current.cohort_key!==key)throw fail(409,'A cohort ID cannot change its partition identity');
            if(r.revision<current.revision){older++;continue;}
            if(r.revision===current.revision){if(current.value!==JSON.stringify(r))throw fail(409,'Same-revision correction requires a new source revision');unchanged++;continue;}
          }else if(db.prepare('SELECT id FROM analytics_cohorts WHERE cohort_key=?').get(key))throw fail(409,'Duplicate cohort partition under a different ID');
          db.prepare('INSERT INTO analytics_cohorts VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,value=excluded.value,date=excluded.date').run(r.id,key,r.revision,JSON.stringify(r),r.date);updated++;
        }
        if(db.prepare('SELECT count(*) AS n FROM analytics_cohorts').get().n>5000)throw fail(409,'Cohort capacity reached');
        if(updated)s.dataVersion++;
        result={updated,unchanged,older,dataVersion:s.dataVersion};
      }else if(path==='/v1/analytics/configure'){
        const allowed=['siteId','requestId','allowLocalModels','autoAdjust'];
        if(Object.keys(input).some(k=>!allowed.includes(k)))throw fail(400,'Unknown analytics setting');
        for(const key of ['allowLocalModels','autoAdjust'])if(key in input){if(typeof input[key]!=='boolean')throw fail(400,'Boolean setting required');s[key]=input[key];}
        result={allowLocalModels:s.allowLocalModels,autoAdjust:s.autoAdjust};
      }else if(path==='/v1/analytics/report'){
        if(Object.keys(input).some(k=>!['siteId','requestId','models','period','comparisonPeriod'].includes(k)))throw fail(400,'Unknown analytics report field');
        const models=input.models||[];
        if(!Array.isArray(models)||models.some(x=>!['linear-regression','logistic-regression','kmeans'].includes(x)))throw fail(400,'Unsupported model request');
        let period,comparisonPeriod;try{period=metrics.validatePeriod(input.period);comparisonPeriod=metrics.validatePeriod(input.comparisonPeriod);
          if(comparisonPeriod && (!period || comparisonPeriod.to>=period.from))throw Error('Comparison requires an earlier nonoverlapping period and an explicit current period');
        }catch(e){throw fail(400,e.message);}
        const ledgerVersion=[db.prepare('SELECT count(*) AS n FROM ledger_history').get().n,discovery?.latestEvaluation()?.evaluatedAt||null];
        const signature=hash([4,s.dataVersion,ledgerVersion,s.allowLocalModels,s.autoAdjust,[...new Set(models)].sort(),period,comparisonPeriod]);
        const cached=db.prepare('SELECT value FROM analytics_reports WHERE signature=?').get(signature);
        if(cached)result={analysis:JSON.parse(cached.value),currentPolicy:s.policy,cached:true};
        else{
          const allRows=rows(),observed=metrics.selectPeriod(allRows,period), analysis={...core.analyze(observed,{allowLocalModels:s.allowLocalModels,models,ledger:provided(period)}),period,
            comparison:comparisonPeriod?metrics.compare(allRows,period,comparisonPeriod,{ledgerFor:provided}):null};
          for(const m of analysis.modelRuns)lineage.run('report:'+signature+':'+m.kind,period===null?'policy-adjustment':'inspection-report',m);
          // Historical or partial-period reports are inspection only. They cannot
          // replace the current policy derived from the full retained evidence.
          const change=s.autoAdjust && period===null?core.applySuggestions(s.policy,analysis):{policy:s.policy,changed:false};
          if(change.changed){s.previousPolicy=s.policy;s.policy=change.policy;}
          s.analyses++;
          // Only a full-period run that may adjust policy is a decision; filtered reports are inspection workload.
          if(period===null&&s.autoAdjust){
            const used=(change.applied||[]).filter(a=>a.origin!=='rules').map(a=>analysis.models.find(m=>'model:'+m.kind===a.origin)).filter(Boolean).map(m=>({kind:m.kind,family:m.family,gate:m.gate}));
            lineage.decision('policy:'+signature,'policy-adjustment',{models:used,modelOriginPolicy:Object.values(s.policy.origin||{}).some(o=>o!=='rules')});
          }
          analysis.metrics=withLineage(analysis.metrics);
          const saved={...analysis,siteId,dataVersion:s.dataVersion,dataDigest:hash(observed),at:clock(),autoApplied:change.changed,heldSuggestions:change.held||[],policy:s.policy,
            nextReviewSuggestedAt:clock()+s.policy.monitoringHours*3600000,jobScheduled:false};
          db.prepare('INSERT INTO analytics_reports VALUES(?,?,?)').run(signature,JSON.stringify(saved),clock());
          result={analysis:saved,currentPolicy:s.policy,cached:false};
        }
      }else if(path==='/v1/analytics/catalog-similarity'){
        if(!s.allowLocalModels)throw fail(409,'Local model assistance is not enabled');
        const allowed=['siteId','requestId','features','query','candidates','k','excludeIds'];
        if(Object.keys(input).some(k=>!allowed.includes(k)))throw fail(400,'Unknown catalog similarity field');
        try{result=catalog.nearestNeighbors(input,catalogSchema);}catch(e){throw fail(400,e.message);}
        const model={kind:'nearest-neighbors',family:result.family,gate:result.gate};
        lineage.run('catalog:'+input.requestId,'catalog-similarity',{...model,status:result.modelUsed?'returned':'empty',accepted:result.modelUsed});
        lineage.decision('catalog:'+input.requestId,'catalog-similarity',{models:result.modelUsed?[model]:[]});
      }else if(path==='/v1/analytics/undo'){
        if(s.previousPolicy){const previous=s.previousPolicy;s.previousPolicy=null;s.policy={...previous,version:s.policy.version+1};s.autoAdjust=false;result={undone:true,policy:s.policy,autoAdjust:false};}
        else result={undone:false,policy:s.policy};
      }else throw fail(404,'Unknown analytics endpoint');
      save(s);
      const response={siteId,result,replayed:false};
      db.prepare('INSERT INTO analytics_receipts VALUES(?,?,?,?)').run(input.requestId,fingerprint,JSON.stringify(response),clock());
      db.exec('DELETE FROM analytics_receipts WHERE rowid NOT IN (SELECT rowid FROM analytics_receipts ORDER BY rowid DESC LIMIT 2000); DELETE FROM analytics_reports WHERE rowid NOT IN (SELECT rowid FROM analytics_reports ORDER BY rowid DESC LIMIT 100);');
      db.exec('COMMIT');return response;
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  // Erasure needs an explicit confirmation phrase and leaves an audit row that erasure never removes.
  function clear(input){
    if(!input||input.siteId!==siteId||input.confirm!=='erase-'+siteId)throw fail(400,'Confirm erasure with {"siteId":"'+siteId+'","confirm":"erase-'+siteId+'"}');
    db.exec('BEGIN IMMEDIATE');
    try{
      const cohorts=db.prepare('SELECT count(*) AS n FROM analytics_cohorts').get().n;
      db.exec('DELETE FROM analytics_cohorts; DELETE FROM analytics_receipts; DELETE FROM analytics_reports;');lineage.clear();save(empty());
      db.prepare('INSERT INTO analytics_audit(action,detail,at) VALUES(?,?,?)').run('erase',JSON.stringify({cohorts}),clock());
      db.exec('COMMIT');return {siteId,cleared:true,cohortsErased:cohorts};
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  return {read,mutate,clear};
};
