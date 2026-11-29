/* Internal analytics: aggregate evidence, deterministic baselines, optional local ML advisers. */
'use strict';
const metrics = require('./metrics.cjs');
const CHANNELS = ['organic-search','paid-search','social','email','referral','direct','other'];
const slug = x => typeof x === 'string' && /^[a-z0-9][a-z0-9_.:-]{0,79}$/.test(x);
const count = x => Number.isSafeInteger(x) && x >= 0 && x <= 1e9;
const cents = x => x === null || (Number.isSafeInteger(x) && x >= 0 && x <= 1e10);
const mean = xs => xs.reduce((a,b)=>a+b,0) / xs.length;
const median = xs => { const s=[...xs].sort((a,b)=>a-b), m=Math.floor(s.length/2); return s.length%2?s[m]:(s[m-1]+s[m])/2; };
const clamp = (x,a,b) => Math.max(a,Math.min(b,x));
const sigmoid = x => 1 / (1 + Math.exp(-clamp(x,-30,30)));
const features = r => [r.engagedSessions / r.sessions, r.returningSessions / r.sessions, Math.log1p(r.sessions)];
const yieldRate = r => r.qualifiedClicks / r.sessions;
const initialPolicy = () => ({version:0, monitoringHours:24, reportFocus:[], researchQueue:[]});

function validateRow(input, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Cohort object required');
  const keys=['id','revision','date','channel','campaign','segment','topic','sessions','engagedSessions','returningSessions','qualifiedClicks','reportedPurchases','paidCents','reversedCents','costCents','currency','closed','source'];
  if (Object.keys(input).some(k=>!keys.includes(k))) throw Error('Unknown fields: individual or sensitive attributes are not accepted');
  const r=Object.fromEntries(keys.map(k=>[k,input[k]]));
  for (const key of ['id','campaign','segment','topic','source']) if (!slug(r[key])) throw Error('Opaque non-sensitive IDs required: '+key);
  if (!Number.isSafeInteger(r.revision) || r.revision < 1) throw Error('Positive source revision required');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date) || new Date(r.date+'T00:00:00Z').toISOString().slice(0,10)!==r.date || Date.parse(r.date)>now) throw Error('Valid non-future cohort date required');
  if (!CHANNELS.includes(r.channel) || r.currency!=='USD' || typeof r.closed!=='boolean') throw Error('Known channel, USD currency and explicit closed status required');
  for (const key of ['sessions','engagedSessions','returningSessions','qualifiedClicks','reportedPurchases']) if (!count(r[key])) throw Error('Nonnegative bounded integer counts required: '+key);
  if (r.engagedSessions>r.sessions || r.returningSessions>r.sessions || (r.sessions===0 && r.qualifiedClicks>0)) throw Error('Inconsistent session counts');
  for (const key of ['paidCents','reversedCents','costCents']) if (!cents(r[key])) throw Error('Integer cents or explicit null required: '+key);
  return r;
}
function total(rows) {
  const sessions=rows.reduce((s,r)=>s+r.sessions,0), clicks=rows.reduce((s,r)=>s+r.qualifiedClicks,0);
  const known=rows.length>0 && rows.every(r=>r.paidCents!==null && r.reversedCents!==null);
  const net=known?rows.reduce((s,r)=>s+r.paidCents-r.reversedCents,0):null;
  const costs=rows.length && rows.every(r=>r.costCents!==null)?rows.reduce((s,r)=>s+r.costCents,0):null;
  return {cohorts:rows.length,sessions,qualifiedClicks:clicks,reportedPurchases:rows.reduce((s,r)=>s+r.reportedPurchases,0),
    qualifiedClicksPer1000Sessions:sessions?clicks/sessions*1000:null,
    netPaidCommissionCents:net,costCents:costs,netAfterRecordedCostsCents:net!==null&&costs!==null?net-costs:null,
    netPaidCommissionCentsPer1000QualifiedClicks:net!==null&&clicks?net/clicks*1000:null,
    financialEvidence:known?'reported-paid-less-reversals':'unavailable',attributionCompleteness:'unverified'};
}
function group(rows,key) {
  const groups=new Map(); for(const r of rows){if(!groups.has(r[key]))groups.set(r[key],[]);groups.get(r[key]).push(r);}
  return [...groups].map(([id,items])=>({id,...total(items)})).filter(x=>x.sessions>=20).sort((a,b)=>b.qualifiedClicks-a.qualifiedClicks||a.id.localeCompare(b.id));
}
function baseline(rows) {
  const closed=rows.filter(r=>r.closed), dates=[...new Set(closed.map(r=>r.date))].sort();
  const cutoff=dates[Math.floor(dates.length/2)], older=closed.filter(r=>r.date<cutoff), recent=closed.filter(r=>r.date>=cutoff);
  const before=total(older), after=total(recent);
  const comparable=dates.length>=4 && before.sessions>=100 && after.sessions>=100;
  const drop=comparable && before.qualifiedClicksPer1000Sessions>0 && after.qualifiedClicksPer1000Sessions < before.qualifiedClicksPer1000Sessions*0.65;
  return {totals:total(closed),openCohorts:rows.length-closed.length,channels:group(closed,'channel'),segments:group(closed,'segment'),topics:group(closed,'topic'),
    monitoring:{comparable,dropDetected:drop,before,after,comparison:'earlier/later halves of closed dates; descriptive, not causal'},
    prospectingScope:'aggregate audience and topic priorities; no individual lead scoring or contact enrichment'};
}
function standardize(train) {
  const matrix=train.map(features), means=[0,1,2].map(i=>mean(matrix.map(x=>x[i])));
  const scales=means.map((m,i)=>Math.sqrt(mean(matrix.map(x=>(x[i]-m)**2)))||1);
  return {means,scales,transform:r=>features(r).map((x,i)=>(x-means[i])/scales[i])};
}
function fitGradient(x,y,classification) {
  const weights=[classification?Math.log(clamp(mean(y),0.01,0.99)/(1-clamp(mean(y),0.01,0.99))):mean(y),0,0,0];
  for(let step=0;step<700;step++){
    const gradient=[0,0,0,0];
    x.forEach((values,n)=>{const a=[1,...values], z=a.reduce((s,v,i)=>s+v*weights[i],0), err=(classification?sigmoid(z):z)-y[n];a.forEach((v,i)=>gradient[i]+=err*v/x.length);});
    for(let i=0;i<weights.length;i++)weights[i]-=0.04*(gradient[i]+(i?0.001*weights[i]:0));
  }
  return {weights,predict:values=>{const z=[1,...values].reduce((s,v,i)=>s+v*weights[i],0);return classification?sigmoid(z):clamp(z,0,20);}};
}
function supervised(rows,kind) {
  const sample=rows.filter(r=>r.closed && r.sessions>=20).sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id)).slice(-300);
  const dates=[...new Set(sample.map(r=>r.date))].sort();
  if(sample.length<40 || dates.length<10)return {kind,status:'deferred',reason:'At least 40 closed cohorts across 10 dates are required',ran:false};
  const cutoff=dates[Math.floor(dates.length*0.8)], train=sample.filter(r=>r.date<cutoff), holdout=sample.filter(r=>r.date>=cutoff);
  if(train.length<24 || holdout.length<8)return {kind,status:'deferred',reason:'Insufficient chronological train/holdout separation',ran:false};
  const classification=kind==='logistic-regression', target=r=>classification?Number(yieldRate(r)>=0.15):yieldRate(r);
  const labels=train.map(target);
  if(classification && (labels.filter(x=>x===1).length<8 || labels.filter(x=>x===0).length<8 || new Set(holdout.map(target)).size<2))return {kind,status:'deferred',reason:'Both intent classes need representative train and holdout evidence',ran:false};
  const scale=standardize(train), model=fitGradient(train.map(scale.transform),labels,classification), constant=classification?mean(labels):median(labels); // MAE's best constant is the median
  const loss=(actual,predicted)=>classification?-(actual*Math.log(clamp(predicted,1e-6,1-1e-6))+(1-actual)*Math.log(clamp(1-predicted,1e-6,1-1e-6))):Math.abs(actual-predicted);
  const modelLoss=mean(holdout.map(r=>loss(target(r),model.predict(scale.transform(r))))), baselineLoss=mean(holdout.map(r=>loss(target(r),constant)));
  const accepted=Number.isFinite(modelLoss) && baselineLoss>0 && modelLoss<baselineLoss*0.9;
  const predictions=accepted?rows.filter(r=>!r.closed && r.sessions>=20).slice(-20).map(r=>({cohortId:r.id,topic:r.topic,segment:r.segment,channel:r.channel,sessions:r.sessions,prediction:model.predict(scale.transform(r))})):[];
  return {kind,status:accepted?'advisory':'rejected',ran:true,accepted,trainCohorts:train.length,holdoutCohorts:holdout.length,holdoutStarts:cutoff,
    family:classification?'M02':'M01',gate:'G0',target:classification?'cohort qualified-click rate at least 15%':'qualified clicks per session',baseline:classification?'training prevalence':'training median',metric:classification?'log-loss':'mean-absolute-error',modelLoss,baselineLoss,
    minimumRelativeImprovement:0.1,weights:model.weights,scaling:{means:scale.means,scales:scale.scales},predictions,
    limitations:'Local sample only. Descriptive cohort features; no causal, revenue, individual-prospect or deployment-performance guarantee.'};
}
const distance=(a,b)=>Math.sqrt(a.reduce((s,x,i)=>s+(x-b[i])**2,0));
function clustering(rows) {
  const sample=rows.filter(r=>r.closed&&r.sessions>=20).sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id)).slice(-300);
  if(sample.length<12)return {kind:'kmeans',status:'deferred',ran:false,reason:'At least 12 aggregate cohorts with 20 sessions each required'};
  const scale=standardize(sample), x=sample.map(scale.transform), sorted=[...x].sort((a,b)=>a[0]-b[0]), k=3;
  let centers=[sorted[0].slice(),sorted[Math.floor(sorted.length/2)].slice(),sorted.at(-1).slice()], labels=[];
  for(let iter=0;iter<40;iter++){
    labels=x.map(p=>centers.map(c=>distance(p,c)).reduce((best,d,i,ds)=>d<ds[best]?i:best,0));
    const next=centers.map((c,i)=>{const points=x.filter((_,n)=>labels[n]===i);return points.length?c.map((_,j)=>mean(points.map(p=>p[j]))):c;});
    if(next.every((c,i)=>distance(c,centers[i])<1e-6)){centers=next;break;}centers=next;
  }
  labels=x.map(p=>centers.map(c=>distance(p,c)).reduce((best,d,i,ds)=>d<ds[best]?i:best,0));
  const groups=centers.map((_,i)=>x.map((p,n)=>({p,n})).filter(o=>labels[o.n]===i));
  const silhouette=mean(x.map((p,n)=>{const own=groups[labels[n]].filter(o=>o.n!==n), others=groups.filter((g,i)=>i!==labels[n]&&g.length);if(!own.length||!others.length)return 0;const a=mean(own.map(o=>distance(p,o.p))),b=Math.min(...others.map(g=>mean(g.map(o=>distance(p,o.p)))));return Math.max(a,b)?(b-a)/Math.max(a,b):0;}));
  const accepted=groups.every(g=>g.length>=3)&&silhouette>=0.25;
  return {kind:'kmeans',family:'M09',gate:'G0',ran:true,status:accepted?'exploratory':'rejected',accepted,k,silhouette,scaling:{means:scale.means,scales:scale.scales},
    clusters:accepted?groups.map((g,i)=>({cluster:i,cohorts:g.length,meanEngagedRate:mean(g.map(o=>features(sample[o.n])[0])),meanReturningRate:mean(g.map(o=>features(sample[o.n])[1])),segments:[...new Set(g.map(o=>sample[o.n].segment))]})):[],
    limitations:'Exploratory aggregate clusters; no labels, demographics, causal inference or automatic campaign targeting.'};
}
function analyze(rows,{allowLocalModels=false,models=[],ledger=null}={}) {
  if(!Array.isArray(rows)||rows.length>5000)throw Error('At most 5000 aggregate cohorts are supported');
  if(!Array.isArray(models)||models.some(m=>!['linear-regression','logistic-regression','kmeans'].includes(m)))throw Error('Unsupported model request');
  const report={...baseline(rows),metrics:metrics.calculate(rows,{ledger}),models:[],evidence:'operator-supplied aggregate observations',externalModelCalls:0};
  for(const kind of [...new Set(models)])report.models.push(!allowLocalModels?{kind,ran:false,status:'disabled',reason:'Local model assistance is not enabled'}:kind==='kmeans'?clustering(rows):supervised(rows,kind));
  const suggestions=[];
  if(report.totals.sessions>=100){
    suggestions.push({type:'reportFocus',value:report.channels.slice(0,3).map(g=>g.id),basis:'observed qualified-click volume',evidenceSessions:report.totals.sessions});
    const topics=report.topics.filter(g=>g.sessions>=100&&g.qualifiedClicks>=20).slice(0,3).map(g=>g.id);
    if(topics.length)suggestions.push({type:'researchQueue',value:topics,basis:'observed aggregate topic demand',evidenceSessions:report.totals.sessions});
  }
  if(report.monitoring.comparable)suggestions.push({type:'monitoringHours',value:report.monitoring.dropDetected?6:24,basis:report.monitoring.dropDetected?'qualified-click-rate drop of more than 35%':'comparable periods without the drop trigger',evidenceSessions:report.monitoring.before.sessions+report.monitoring.after.sessions});
  const adviser=report.models.find(m=>m.kind==='logistic-regression'&&m.accepted);
  const predicted=adviser?.predictions.filter(p=>p.prediction>=0.75&&p.sessions>=100).sort((a,b)=>b.prediction-a.prediction)||[];
  if(predicted.length)suggestions.push({type:'researchQueue',value:[...new Set(predicted.map(p=>p.topic))].slice(0,3),basis:'validated local classifier suggests topics for further research',model:'logistic-regression',evidenceSessions:predicted.reduce((n,p)=>n+p.sessions,0)});
  report.suggestions=suggestions;
  // Workload (every run, accepted or not) is kept apart from use (an accepted output in the report).
  report.modelRuns=report.models.filter(m=>m.ran).map(m=>({kind:m.kind,family:m.family,gate:m.gate,status:m.status,accepted:m.accepted}));
  report.modelUsed=report.models.some(m=>m.ran&&m.accepted);return report;
}
// Model-origin suggestions are advisory until the model passes gate G3 (validated on an untouched
// later period). No model here has reached G3, so only rule-based suggestions are applied.
const VALIDATED_GATES=['G3','G4','G5'];
function applySuggestions(policy,report) {
  const next=JSON.parse(JSON.stringify(policy)), applied=[], held=[];
  next.origin={...(policy.origin||{})};
  for(const s of report.suggestions){
    if(s.evidenceSessions<100)continue;
    if(s.model){
      const m=report.models.find(x=>x.kind===s.model&&x.accepted);
      if(!m||!VALIDATED_GATES.includes(m.gate)){held.push({type:s.type,model:s.model,reason:'Model has not passed gate G3'});continue;}
    }
    let field=null;
    if(s.type==='monitoringHours'&&[6,24].includes(s.value)){next.monitoringHours=s.value;field='monitoringHours';}
    else if(s.type==='reportFocus'&&Array.isArray(s.value)&&s.value.length<=3&&s.value.every(x=>CHANNELS.includes(x))){next.reportFocus=s.value;field='reportFocus';}
    else if(s.type==='researchQueue'&&Array.isArray(s.value)&&s.value.length<=3&&s.value.every(slug)){next.researchQueue=s.value;field='researchQueue';}
    // Ad spend, publication, contact, product eligibility, pricing and financial actions have no handler.
    if(field){next.origin[field]=s.model?'model:'+s.model:'rules';applied.push({field,origin:next.origin[field]});}
  }
  const strip=p=>JSON.stringify({...p,version:0,origin:undefined});
  const changed=strip(next)!==strip(policy);
  if(changed)next.version=policy.version+1;else next.origin=policy.origin;
  return {policy:changed?next:policy,changed,applied:changed?applied:[],held,modelOrigin:changed&&applied.some(a=>a.origin!=='rules')};
}
module.exports={validateRow,analyze,applySuggestions,initialPolicy,total};
