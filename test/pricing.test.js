'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {Pricing,parsePricing,parseDeprecations,quoteResponse,DAY}=require('../lib/pricing');
const header='| Model | Short context input | Short context cached input | Short context cache writes | Short context output | Long context input | Long context cached input | Long context cache writes | Long context output |';
function priceText(input=2,extra=false){
  const names=['gpt-test','gpt-b','gpt-c','gpt-d','gpt-e',...(extra?['gpt-new']:[])];
  return '# Pricing\nPrices per 1M tokens.\nShort context: ≤272K input tokens. Long context: >272K input tokens.\n'+['Standard','Fast','Flex','Ultrafast'].map(tier=>`### ${tier} pricing data\n${header}\n| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n`+names.map(name=>`| ${name} | $${input} | $0.2 | $2.5 | $10 | $4 | $0.4 | $5 | $15 |`).join('\n')).join('\n');
}
const retirement='# Deprecations\n| Shutdown date | Model / system | Recommended replacement |\n| --- | --- | --- |\n| January 14, 2027 | `gpt-test` | `gpt-new` |\n';
const base=Date.parse('2026-10-15T10:00:00Z');
function version(observedAt=base,input=2){return {id:`test-${observedAt}`,observedAt,models:parsePricing(priceText(input)),deprecations:{}};}
const usage={id:'r',at:base+5000,requestedAt:base+1000,model:'gpt-test',tier:'standard',input:1000,cached:700,written:100,output:100};
async function directory(){return fs.mkdtemp(path.join(os.tmpdir(),'codex-pricing-test-'));}
async function cleanup(dir){const resolved=await fs.realpath(dir),temp=await fs.realpath(os.tmpdir());assert.equal(path.dirname(resolved).toLowerCase(),temp.toLowerCase());assert.ok(path.basename(resolved).startsWith('codex-pricing-test-'));await fs.rm(resolved,{recursive:true,force:true});}

test('strict parsing includes all tier rates and exact shutdown model IDs',()=>{
  assert.equal(parsePricing(priceText())['gpt-test'].ultrafast.long[3],15);
  assert.equal(parseDeprecations(retirement)['gpt-test'].shutdownDate,'2027-01-14');
  assert.throws(()=>parsePricing(priceText().replace('Short context input','Other input')));
  assert.throws(()=>parsePricing(priceText().replace('$2 |','$NaN |')));
  assert.throws(()=>parsePricing('<html>Error</html>'));
});

test('current text tables map reordered columns, retention prices, nested Flex and identical repeated sections',()=>{
  const columns=['Model',...['Short context','Long context'].flatMap(p=>['input','output','cached input','30m write','12h write'].map(k=>`${p} ${k}`))];
  const table='| '+columns.join(' | ')+' |\n| '+columns.map(()=>'---').join(' | ')+' |\n'+['gpt-test','gpt-b','gpt-c','gpt-d','gpt-e'].map(n=>`| ${n} | $2 | $10 | $0.2 | $2.5 | $5 | $4 | $15 | $0.4 | $5 | $10 |`).join('\n');
  const text='# Pricing\nPrices per 1M tokens.\nShort context: ≤272K input tokens. Long context: >272K input tokens.\n'+
    '### Standard pricing data\n'+table+'\n\n| Model | Input | Output | Cached input |\n| --- | --- | --- | --- |\n| gpt-flat | $1 | $3 | $0.1 |\n'+
    '### Batch pricing data\n#### Batch\n'+table+'\n#### Flex\n'+table+'\n### Fast pricing data\n'+table+'\n### Ultrafast pricing data\n'+table+'\n### Standard pricing data\n'+table;
  const models=parsePricing(text),rates=models['gpt-test'].standard;
  assert.deepEqual(rates.short,[2,.2,null,10]);assert.equal(rates.cacheWrites.short['30m'],2.5);assert.equal(rates.cacheWrites.long['12h'],10);
  assert.ok(models['gpt-test'].flex);assert.equal(models['gpt-test'].batch,undefined);assert.deepEqual(models['gpt-flat'].standard.long,[1,.1,null,3]);
  const versions=[{id:'new-shape',observedAt:base,models}];
  assert.equal(quoteResponse({...usage,cacheWriteTtl:'12h'},versions).amount,.00204);
  assert.equal(quoteResponse(usage,versions).reason,'cache_write_ttl_missing');
  assert.equal(quoteResponse({...usage,written:null},versions).reason,'cache_write_count_missing');
  assert.equal(quoteResponse({...usage,written:0},versions).amount,.00174);
  assert.throws(()=>parsePricing(text+'\n### Standard pricing data\n'+table.replace('| $2 |','| $9 |')),/不一致/);
});
test('version selection never applies future discoveries to historical requests',()=>{
  const old=version(),next=version(base+10000,8);
  const a=quoteResponse(usage,[old]),b=quoteResponse(usage,[old,next]);
  assert.deepEqual(a,b);assert.equal(a.versionId,old.id);
  assert.equal(quoteResponse({...usage,requestedAt:base-1},[old,next]).amount,null);
  assert.equal(quoteResponse({...usage,requestedAt:base+10001},[old,next]).versionId,next.id);
});
test('cache/write/output arithmetic avoids double-counting and uses long-context boundary',()=>{
  const versions=[version()];
  assert.ok(Math.abs(quoteResponse(usage,versions).amount-.00179)<1e-12);
  assert.equal(quoteResponse({...usage,input:272000},versions).long,false);
  assert.equal(quoteResponse({...usage,input:272001},versions).long,true);
  assert.equal(quoteResponse({...usage,written:null},versions).reason,'cache_write_count_missing');
  assert.equal(quoteResponse({...usage,model:'new-unlisted'},versions).amount,null);
  assert.equal(quoteResponse({...usage,tier:'unknown'},versions).assumedTier,true);
  assert.equal(quoteResponse({...usage,tier:'some-new-tier'},versions).amount,null);
});

test('priority and fast use their own input/cache/output rates; default stays Standard',()=>{
  const v=version();v.models['gpt-test'].fast.short=[6,.4,5,20];v.models['gpt-test'].fast.long=[12,.8,10,30];
  const standard=quoteResponse({...usage,tier:'default'},[v]),fast=quoteResponse({...usage,tier:'priority'},[v]);
  assert.equal(standard.tier,'standard');assert.equal(standard.assumedTier,false);
  assert.equal(fast.tier,'fast');assert.equal(fast.assumedTier,false);assert.equal(fast.amount,.00398);
  assert.notEqual(fast.amount,standard.amount*2);
  assert.deepEqual(quoteResponse({...usage,tier:'fast'},[v]),fast);
  assert.equal(quoteResponse({...usage,tier:'unknown'},[v]).assumedTier,true);
});
test('async sync is single-flight, bounded to daily checks, and preserves immutable versions and legacy snapshot',async()=>{
  const dir=await directory();let now=base,text=priceText(),calls=0;
  const transport=async url=>{calls++;return new Response(url.includes('deprecations')?retirement:text,{status:200,headers:{etag:'fixture'}});};
  try{
    await fs.writeFile(path.join(dir,'history.json'),'{"oldCost":123}');
    const p=new Pricing(dir,{now:()=>now,fetch:transport});await p.ready;
    const first=p.check();assert.equal(p.status().running,true);assert.equal(await p.check(true),false);await first;
    assert.equal(calls,2);assert.equal(p.versions.length,1);
    const oldFile=path.join(dir,'pricing/versions',`${p.versions[0].id}.json`),original=await fs.readFile(oldFile,'utf8');
    now+=1000;assert.equal(await p.check(),false);assert.equal(calls,2);
    now+=DAY;await p.check();assert.equal(p.versions.length,1);
    text=priceText(3,true);now+=DAY;await p.check();assert.equal(p.versions.length,2);
    assert.equal(await fs.readFile(oldFile,'utf8'),original);
    assert.equal(await fs.readFile(path.join(dir,'pricing/legacy-history.json'),'utf8'),'{"oldCost":123}');
    await fs.writeFile(path.join(dir,'history.json'),'{"oldCost":999}');
    const reload=new Pricing(dir,{now:()=>now,fetch:transport});await reload.ready;
    assert.equal(reload.versions.length,2);assert.equal(await reload.check(),false);
    assert.equal(await fs.readFile(path.join(dir,'pricing/legacy-history.json'),'utf8'),'{"oldCost":123}');
    p.close();reload.close();
  }finally{await cleanup(dir);}
});
test('network/format failure preserves previous price and restart retry deadline',async()=>{
  const dir=await directory();let now=base,fail=false;
  try{
    const p=new Pricing(dir,{now:()=>now,fetch:async url=>fail?new Response('<html>changed</html>'):new Response(url.includes('deprecations')?retirement:priceText())});await p.ready;await p.check();
    const id=p.versions[0].id;fail=true;now+=DAY;await p.check();
    assert.equal(p.versions.at(-1).id,id);assert.ok(p.status().error);assert.equal(p.status().lastSuccess,base);
    const loaded=new Pricing(dir,{now:()=>now,fetch:async()=>{throw Error('must not fetch');}});await loaded.ready;
    assert.equal(await loaded.check(),false);assert.equal(loaded.versions[0].id,id);p.close();loaded.close();
  }finally{await cleanup(dir);}
});
test('conditional 304 reuses verified sources without creating a new version',async()=>{
  const dir=await directory();let now=base,conditional=false;
  try{
    const p=new Pricing(dir,{now:()=>now,fetch:async(url,options)=>{
      if(conditional){assert.equal(options.headers['If-None-Match'],'test-etag');return new Response(null,{status:304});}
      return new Response(url.includes('deprecations')?retirement:priceText(),{headers:{etag:'test-etag'}});
    }});await p.ready;await p.check();conditional=true;now+=DAY;await p.check();
    assert.equal(p.versions.length,1);assert.equal(p.status().error,null);p.close();
  }finally{await cleanup(dir);}
});
test('oversized responses and failed initial checks do not create a zero-price catalog',async()=>{
  const dir=await directory();
  try{
    const p=new Pricing(dir,{now:()=>base,fetch:async()=>new Response('too large',{headers:{'content-length':'3000000'}})});await p.ready;await p.check();
    assert.equal(p.versions.length,0);assert.ok(p.status().error);assert.equal(p.status().lastSuccess,null);p.close();
  }finally{await cleanup(dir);}
});

test('slow network is abortable and leaves the service synchronously usable while checking',async()=>{
  const dir=await directory();
  try{
    const p=new Pricing(dir,{now:()=>base,timeoutMs:30,fetch:async(_,options)=>new Promise((resolve,reject)=>{
      options.signal.addEventListener('abort',()=>reject(new DOMException('timeout','AbortError')),{once:true});
    })});await p.ready;const job=p.check();
    assert.equal(p.status().running,true);assert.equal(p.status().versionCount,0);
    await job;assert.equal(p.status().running,false);assert.match(p.status().error,/超过/);p.close();
  }finally{await cleanup(dir);}
});
