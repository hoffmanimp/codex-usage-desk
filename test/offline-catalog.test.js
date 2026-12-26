'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {randomUUID}=require('node:crypto');

test('pinned offline catalog covers current Astra and Sol usage with distinct cached rates',()=>{
  const platform=process.platform+'-'+process.arch;
  const file=process.platform==='win32'?'ccusage.exe':'ccusage';
  const binary=path.resolve(__dirname,'../node_modules/@ccusage/ccusage-'+platform,'bin',file);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'desk-catalog-'));
  const run=args=>execFileSync(binary,args,{cwd:dir,encoding:'utf8',windowsHide:true,timeout:15000,
    env:{...process.env,CODEX_HOME:dir,NO_COLOR:'1',RAYON_NUM_THREADS:'1'}});
  try {
    assert.equal(run(['--version']).trim(),'ccusage '+require('../package.json').dependencies.ccusage);
    const expected=new Map([['gpt-6.3-astra',1.22],['gpt-6.2-astra',1.22],['gpt-6.2-sol',0.305]]);
    let day=10;
    for(const model of expected.keys()){
      const date='2026-12-'+day,id=randomUUID(),timestamp=date+'T06:00:00.000Z';
      const usage={input_tokens:100000,cached_input_tokens:50000,cache_write_input_tokens:0,
        output_tokens:20000,reasoning_output_tokens:1000,total_tokens:120000};
      const events=[
        ['session_meta',{id,timestamp}],
        ['turn_context',{model}],
        ['event_msg',{type:'token_count',info:{last_token_usage:usage,total_token_usage:usage}}]
      ];
      const folder=path.join(dir,'sessions','2026','12',String(day++));
      fs.mkdirSync(folder,{recursive:true});
      fs.writeFileSync(path.join(folder,'rollout-'+date+'T06-00-00-'+id+'.jsonl'),
        events.map(([type,payload])=>JSON.stringify({timestamp,type,payload})+'\n').join(''));
    }
    const {daily}=JSON.parse(run(['codex','daily','--json','--offline','--speed','standard','--timezone','Asia/Shanghai']));
    assert.equal(daily.length,expected.size);
    for(const row of daily){
      const [model]=Object.keys(row.models);
      assert.equal(row.totalTokens,120000);
      assert.ok(!row.models[model].missingPricing);
      assert.ok(Math.abs(row.costUSD-expected.get(model))<1e-9,model);
      expected.delete(model);
    }
    assert.equal(expected.size,0);
  }finally{
    const real=fs.realpathSync(dir);
    assert.equal(path.dirname(real),fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('desk-catalog-'));
    fs.rmSync(real,{recursive:true,force:true});
  }
});
