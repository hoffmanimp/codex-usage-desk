'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { ResetCredits, readResetCredits, parseResetCount, resolveCodex } = require('../lib/reset-credits');
const { view } = require('../public/reset-credits');
const NOW = Date.parse('2026-11-01T04:00:00Z');

function transport(answer) {
  const child = new EventEmitter(), sent = []; let input = '', killed = 0, options;
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin = new Writable({write(chunk,encoding,callback){
    input += chunk; let end;
    while((end=input.indexOf('\n'))>=0) {
      const message=JSON.parse(input.slice(0,end));input=input.slice(end+1);sent.push(message);
      queueMicrotask(()=>{
        if(killed)return;
        if(message.method==='initialize')child.stdout.write(JSON.stringify({id:message.id,result:{}})+'\n');
        if(message.method==='account/rateLimits/read')answer(child,message);
      });
    }
    callback();
  }});
  child.kill=()=>{killed++;child.stdout.end();child.stderr.end();queueMicrotask(()=>child.emit('close',0));return true;};
  return {sent,child,get killed(){return killed;},get options(){return options;},
    spawn(command,args,opts){options={command,args,...opts};return child;}};
}
function fixture(read) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'desk-reset-credits-'));let now=NOW;
  const service=new ResetCredits(dir,{read,now:()=>now,home:'test-codex-home'});
  return {dir,service,advance(ms){now+=ms;},close(){service.close();const real=fs.realpathSync(dir);
    assert.equal(path.dirname(real).toLowerCase(),fs.realpathSync(os.tmpdir()).toLowerCase());assert.ok(path.basename(real).startsWith('desk-reset-credits-'));fs.rmSync(real,{recursive:true,force:true});}};
}

test('a newer npm shim earlier on PATH takes precedence over a later native Codex binary',()=>{
  const f=fixture(async()=>null);
  try {
    const first=path.join(f.dir,'first'),second=path.join(f.dir,'second');fs.mkdirSync(second,{recursive:true});
    const names={win32:'pc-windows-msvc',linux:'unknown-linux-musl',darwin:'apple-darwin'};
    const cpu={x64:'x86_64',arm64:'aarch64'}[process.arch],binary=process.platform==='win32'?'codex.exe':'codex';
    const packageRoot=path.join(first,'node_modules','@openai','codex','node_modules','@openai',`codex-${process.platform}-${process.arch}`);
    const expected=path.join(packageRoot,'vendor',`${cpu}-${names[process.platform]}`,'bin',binary);
    fs.mkdirSync(path.dirname(expected),{recursive:true});fs.writeFileSync(path.join(packageRoot,'package.json'),'{}');
    fs.writeFileSync(expected,'');fs.writeFileSync(path.join(second,binary),'');
    assert.equal(resolveCodex({PATH:[first,second].join(path.delimiter)}),expected);
  }finally{f.close();}
});

test('only initialization and the read-only quota RPC are sent; detail length is never used as the count',async()=>{
  const fake=transport((child,m)=>{
    const line=JSON.stringify({id:m.id,result:{accountId:'PRIVATE_ACCOUNT',rateLimitResetCredits:{availableCount:2,credits:[{id:'PRIVATE_CARD'}]}}})+'\n';
    child.stdout.write(line.slice(0,31));child.stdout.write(line.slice(31));
  });
  const count=await readResetCredits({home:'test-home',resolve:()=>'/test/codex',spawnChild:fake.spawn});
  assert.equal(count,2);assert.deepEqual(fake.sent.map(m=>m.method),['initialize','initialized','account/rateLimits/read']);
  assert.equal(JSON.stringify(fake.sent).includes('consume'),false);assert.equal(fake.killed,1);
  assert.equal(fake.options.shell,false);assert.equal(fake.options.windowsHide,true);assert.equal(fake.options.env.CODEX_HOME,'test-home');
  assert.deepEqual(fake.options.args,['app-server','--listen','stdio://']);
});

test('authoritative zero, missing count and malformed responses stay distinct',()=>{
  assert.equal(parseResetCount({rateLimitResetCredits:{availableCount:0,credits:[{id:'ignored'}]}}),0);
  assert.equal(parseResetCount({rateLimitResetCredits:null}),null);assert.equal(parseResetCount({}),null);
  assert.equal(parseResetCount({rateLimitResetCredits:{credits:[]}}),null);
  for(const availableCount of [-1,1.5,'2',Infinity])assert.throws(()=>parseResetCount({rateLimitResetCredits:{availableCount}}),/invalid_response/);
  assert.equal(view({count:0,updatedAt:NOW}).value,'0 次');assert.equal(view({count:null,updatedAt:NOW}).value,'—');
});

test('timeouts, cancellation and RPC failure stop the temporary client without exposing its diagnostics',async()=>{
  const slow=transport(()=>{});
  await assert.rejects(readResetCredits({resolve:()=>'/test/codex',spawnChild:slow.spawn,timeoutMs:15}),/timeout/);assert.equal(slow.killed,1);
  const controller=new AbortController(),cancelled=transport(()=>{});
  const pending=readResetCredits({resolve:()=>'/test/codex',spawnChild:cancelled.spawn,signal:controller.signal});
  controller.abort();await assert.rejects(pending,/cancelled/);assert.equal(cancelled.killed,1);
  const failed=transport((child,m)=>child.stdout.write(JSON.stringify({id:m.id,error:{code:-32000,message:'PRIVATE diagnostic'}})+'\n'));
  await assert.rejects(readResetCredits({resolve:()=>'/test/codex',spawnChild:failed.spawn}),e=>e.code==='query_failed'&&!e.message.includes('PRIVATE'));
  assert.equal(failed.killed,1);
  const malformed=transport(child=>child.stdout.write('not-json\n'));
  await assert.rejects(readResetCredits({resolve:()=>'/test/codex',spawnChild:malformed.spawn}),/invalid_response/);assert.equal(malformed.killed,1);
});

test('startup and status polling read only cache; manual refresh is single-flight and bounded by a cooldown',async()=>{
  let calls=0,release;
  const f=fixture(()=>{calls++;return new Promise(resolve=>{release=resolve;});});
  try {
    await f.service.ready;for(let i=0;i<20;i++)f.service.status();assert.equal(calls,0);
    const pending=f.service.refresh();assert.equal(f.service.refresh(),null);assert.equal(f.service.status().running,true);
    await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,1);release(2);await pending;
    assert.equal(f.service.status().count,2);assert.equal(f.service.status().updatedAt,NOW);assert.equal(f.service.refresh(),null);
    const cached=JSON.parse(fs.readFileSync(path.join(f.dir,'reset-credits.json'),'utf8'));
    assert.deepEqual(cached,{version:1,count:2,updatedAt:NOW});
    const restored=new ResetCredits(f.dir,{read:()=>{throw Error('must not query at startup');},now:()=>NOW+1000});
    await restored.ready;assert.equal(restored.status().count,2);assert.equal(restored.status().updatedAt,NOW);restored.close();
  }finally{f.close();}
});

test('refresh errors keep the prior cached count and timestamp; a successful unavailable result is not a fake zero',async()=>{
  let next=2;const f=fixture(async()=>{if(next==='error')throw Object.assign(Error('PRIVATE'),{code:'timeout'});return next;});
  try {
    await f.service.ready;await f.service.refresh();const previous=fs.readFileSync(f.service.file,'utf8');
    f.advance(31000);next='error';await f.service.refresh();
    assert.equal(f.service.status().count,2);assert.equal(f.service.status().updatedAt,NOW);assert.equal(f.service.status().error,'timeout');
    assert.equal(fs.readFileSync(f.service.file,'utf8'),previous);
    f.advance(31000);next=null;await f.service.refresh();assert.equal(f.service.status().count,null);assert.equal(f.service.status().updatedAt,NOW+62000);
    assert.equal(f.service.status().error,null);
    f.advance(31000);next=0;await f.service.refresh();assert.equal(f.service.status().count,0);
  }finally{f.close();}
});

test('cache write failure preserves the live read result and close cancels an in-flight query',async()=>{
  const f=fixture(async()=>2);
  try {
    await f.service.ready;fs.mkdirSync(f.service.file+'.tmp');await f.service.refresh();
    assert.equal(f.service.status().count,2);assert.equal(f.service.status().error,'cache_write_failed');
  }finally{f.close();}
  let aborted=false;
  const g=fixture(({signal})=>new Promise((resolve,reject)=>{signal.addEventListener('abort',()=>{aborted=true;reject(Object.assign(Error('cancelled'),{code:'cancelled'}));});}));
  try {await g.service.ready;const pending=g.service.refresh();await new Promise(resolve=>setImmediate(resolve));g.service.close();await pending;assert.equal(aborted,true);assert.equal(g.service.status().count,null);assert.equal(g.service.refresh(),null);}
  finally{g.close();}
});
