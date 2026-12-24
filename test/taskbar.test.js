'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');

function meter() {
  const node=()=>({
    style:{},children:[],classList:{toggle(){}},
    querySelector(){return {classList:{toggle(){}},setAttribute(){}};},
    querySelectorAll(){return [];},
    append(...children){this.children.push(...children);},
    replaceChildren(){this.children=[];}
  });
  const elements={agent:node(),values:node(),weekly:node(),short:node()};
  const document={getElementById:id=>elements[id],createElement:node,body:node()};
  const html=fs.readFileSync(path.join(__dirname,'../public/taskbar.html'),'utf8');
  const window={};
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],{document,window});
  return {
    paint(week,short) {
      window.paintLimits('DeepSeek Harness',true,false,week,short);
      assert.equal(elements.agent.textContent,'DeepSeek Harness');
      assert.equal(elements.weekly.style.display,week?'':'none');
      assert.equal(elements.short.style.display,short?'':'none');
      assert.equal(document.body.style.visibility,week||short?'visible':'hidden');
      return elements.values.children.map(row=>row.children.map(n=>n.textContent).join(' '));
    }
  };
}
test('taskbar follows available windows through mode changes and retains real zeroes',()=>{
  const {paint}=meter();
  assert.deepEqual(paint([33,false],[0,false]),['7d 33%','5h 0%']);
  assert.deepEqual(paint([28,true],null),['7d 28%']);
  assert.deepEqual(paint(null,[68,false]),['5h 68%']);
  assert.deepEqual(paint(null,null),[]);
  assert.deepEqual(paint([100,false],null),['7d 100%']);
});
