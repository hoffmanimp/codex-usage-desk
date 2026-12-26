'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const acorn=require('acorn');
const {create}=require('../public/i18n');
const english=require('../public/locales/en');
const en=create('en'),zh=create('zh'),han=/[\u3400-\u9fff]/;

test('English covers authored UI literals and template fragments without translating interpolated user content',()=>{
  const files=['app','modes','sessions','quota','forecast','meter-settings','updates','reset-credits','requests','appearance','meaning','series','navigation'];let messages=0;
  for(const file of files){
    const code=fs.readFileSync(path.join(__dirname,'../public',file+'.js'),'utf8');
    const ast=acorn.parse(code,{ecmaVersion:'latest'});
    function walk(node,parent){
      if(!node||typeof node!=='object')return;
      if(node.type==='Literal'&&typeof node.value==='string'&&han.test(node.value)){
        assert.ok(parent?.type==='CallExpression'&&parent.callee?.object?.name==='I18n'&&parent.callee?.property?.name==='t',file+': unlocalized '+node.value);
        assert.equal(han.test(en.t(node.value)),false,file+': '+node.value);messages++;
      }
      if(node.type==='TemplateLiteral'&&node.quasis.some(q=>han.test(q.value.cooked||''))){
        assert.equal(parent?.type,'TaggedTemplateExpression',file+': untagged template');
        const parts=node.quasis.map(q=>q.value.cooked),values=node.expressions.map((_,i)=>`USER_VALUE_${i}`);
        const output=en.tpl(parts,...values);assert.equal(han.test(output),false,file+': '+parts.join('...'));
        for(const value of values)assert.ok(output.includes(value),file+': lost dynamic value');messages++;
      }
      for(const value of Object.values(node)){if(Array.isArray(value))value.forEach(v=>walk(v,node));else if(value&&typeof value==='object')walk(value,node);}
    }
    walk(ast);
  }
  assert.ok(messages>300);
  assert.equal(en.tpl(['父任务：',''],'中文项目：父代理'),'Parent: 中文项目：父代理');
  assert.equal(zh.tpl(['父任务：',''],'中文项目：父代理'),'父任务：中文项目：父代理');
});

test('static labels, help text and accessible attributes have English translations',()=>{
  const html=fs.readFileSync(path.join(__dirname,'../public/index.html'),'utf8');let count=0;
  const decode=s=>s.replace(/&quot;/g,'"').replace(/&#x27;|&#39;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
  for(const match of html.matchAll(/data-i18n(?:-[\w-]+)?="([^"]*)"/g)){
    const text=decode(match[1]);assert.equal(han.test(en.t(text)),false,text);count++;
  }
  assert.ok(count>200);assert.ok(html.includes('id="languageSelect"'));assert.ok(html.includes('data-no-i18n>中文'));
  assert.equal(en.t('手动重置卡'),'Manual reset credits');assert.equal(en.t('缺少当时价格'),'Historical pricing unavailable');
  assert.ok(Object.keys(english).length>500);
});

test('English search labels change while response values, names and CSV identifiers remain untouched',()=>{
  const source=fs.readFileSync(path.join(__dirname,'../public/requests.js'),'utf8');
  const requests=vm.runInNewContext(source+'\nDeskRequests;', {DeskI18n:en});
  const rows=[{id:'r',thread:'t',at:1,model:'model',project:'中文项目',sessionTitle:'父代理',input:100,cached:90,output:20,agent:{kind:'main'},pricing:{amount:0}}];
  const before=JSON.stringify(rows);
  assert.equal(requests.agentKindLabel({kind:'main'}),'Main agent');
  assert.equal(requests.select(rows,{query:'中文项目'}).length,1);
  assert.ok(requests.csv(rows).includes('中文项目'));assert.ok(requests.csv(rows).includes('父代理'));
  assert.equal(JSON.stringify(rows),before);
});
