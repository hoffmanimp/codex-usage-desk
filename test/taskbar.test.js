'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {describe,duration}=require('../public/meter');
const {preferences,resolve,reading}=require('../public/meter-settings');
const {view}=require('../public/forecast');
const now=1800000000000,m=60000;
const fit={minutes:60,spanMs:60*m,perHour:10};
const week={minutes:10080,at:now-5*m,resetAt:now/1000+2*86400,usedPercent:70,fit};
const short={minutes:300,at:now,resetAt:now/1000+7200,usedPercent:70,fit};

test('time, rate and balance use the same quota reading as the overview',()=>{
  const timer=w=>describe(w,'time',false,now);
  assert.equal(timer(week).hint,'≈ 2h 55m');
  assert.equal(view(week,week.at,now,fit).summary,'预计还可用 2 小时 55 分钟');
  assert.equal(timer(short).hint,'至重置');
  assert.equal(describe(short,'time',true,now).hint,'To reset');
  assert.equal(describe(week,'rate',false,now).hint,'10%/h');
  assert.equal(describe(short,'balance',false,now).hint,'');
  assert.equal(timer({...short,usedPercent:100}).amount,'0%');
  assert.equal(timer({...short,usedPercent:99.8}).amount,'<1%');
  assert.equal(timer({...short,usedPercent:0}).amount,'100%');
  assert.equal(duration(1501*m),'1d 1h');
  assert.equal(duration(61*m),'1h 01m');
  assert.equal(duration(10),'1m');
});

test('stale readings, reset windows and insufficient data never produce a phantom deadline',()=>{
  const timer=w=>describe(w,'time',true,now);
  for(const w of [{...week,fit:null},{...week,at:now-15*m},{...week,usedPercent:100},
      {...week,resetAt:now/1000},{...week,fit:{...fit,perHour:0}},
      {...short,fit:{...fit,spanMs:2*m}},{...short,at:now-10*m,usedPercent:99}]){
    assert.equal(timer(w).hint,'');
  }
  assert.equal(timer({...week,at:now-15*m}).old,true);
  assert.equal(timer({...short,carried:true}).old,true);
});

test('preview follows original timestamps and the selected duration, never slot order',()=>{
  const row={time:now,primary:{...week,forecasts:[fit]},
    secondary:{...short,observedAt:now-3*m,forecasts:[{...fit,minutes:30,perHour:20}]}};
  assert.equal(reading(row,300,30,now).at,now-3*m);
  assert.equal(reading(row,300,30,now).fit.perHour,20);
  assert.equal(reading(row,10080,60,now).fit.perHour,10);
  assert.equal(reading(row,300,120,now).fit,undefined);
  assert.equal(reading({...row,secondary:null},300,30,now),null);
  assert.equal(reading(row,300,30,short.resetAt*1000),null);
  assert.equal(reading(null,300,60,now),null);
});

test('taskbar defaults track dashboard choices and validate separate overrides',()=>{
  assert.deepEqual(resolve(preferences(),30,120),{detail:'time',scope:'all',weekRange:30,shortRange:120});
  const custom=preferences({scope:'week',detail:'rate',week:1440,short:15});
  assert.deepEqual(resolve(custom,60,60),{detail:'rate',scope:'week',weekRange:1440,shortRange:15});
  assert.deepEqual(preferences({scope:'evil',detail:'unknown',week:300,short:1440}),preferences());
  assert.deepEqual(resolve(preferences(),NaN,-12),{detail:'time',scope:'all',weekRange:60,shortRange:120});
});

test('taskbar adapts to available width and clears old labels on a mode change',()=>{
  const vm=require('node:vm'),fs=require('node:fs');
  const node=()=>({
    children:[],dataset:{},classList:{toggle(){}},offsetHeight:32,
    get offsetWidth(){return ({full:236,stack:210,plain:172,balance:155,small:110})[this.dataset.layout];},
    querySelector(selector){return this[selector]??=node();},
    append(...items){this.children.push(...items);},replaceChildren(){this.children=[];},setAttribute(){}
  });
  const document={createElement:node,createElementNS:node};
  const source=fs.readFileSync(require.resolve('../public/meter'),'utf8');
  const bar=vm.runInNewContext(source+'\nDeskMeter;', {document,quotaProjection:require('../public/projection')});
  const host=node(),state={week,short,name:'DeepSeek Harness',detail:'time',light:false,english:true};
  host.clientHeight=40;
  for(const [width,expected] of [[240,'full'],[229,'stack'],[180,'plain'],[160,'balance'],[120,'small']]){
    host.clientWidth=width;
    assert.equal(bar.render(host,state,now),true);
    const el=host.children[0];
    assert.equal(el.dataset.layout,expected);
    assert.equal(el.querySelector('.meter-name').textContent,state.name);
    assert.equal(el.querySelector('.meter-values').children.length,2);
  }
  for(const group of ['Gemini','Claude / GPT']){
    assert.equal(bar.render(host,{...state,name:'Antigravity',group},now),true);
    const name=host.children[0].querySelector('.meter-name');
    assert.equal(name.children.length,1);
    assert.equal(name.children[0].textContent,group);
  }
  bar.render(host,{...state,name:'Codex',short:null},now);
  assert.equal(host.children[0].querySelector('.meter-name').children.length,0);
  assert.equal(host.children[0].querySelector('.meter-values').children.length,1);
  host.clientWidth=80;
  assert.equal(bar.render(host,state,now),false);
  assert.equal(host.children.length,0);
  assert.equal(bar.render(host,null,now),false);
});
