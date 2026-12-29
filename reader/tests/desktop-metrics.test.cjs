'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const vm=require('node:vm'),fs=require('node:fs');
const source=fs.readFileSync(require.resolve('../web/pager.js'),'utf8');
const ctx=vm.createContext({});
vm.runInContext(source,ctx);

test('desktop metrics remove per-line drift without changing user font sizes',()=>{
 const metric=ctx.ShuPager.metrics;
 for(const size of [13,17,21,29,33,43]){
  for(const leading of [1.55,1.95,2.35]){
   const box=metric(size,String(leading));
   for(const [key,ideal] of Object.entries({line:size*leading,titleSize:size*1.28,titleLine:size*1.28*1.55,gap:size*.85})){
    assert.ok(Number.isInteger(box[key]));
    assert.ok(Math.abs(box[key]-ideal)<=.5,key);
   }
   assert.ok(box.line>=size&&box.titleLine>=box.titleSize);
  }
 }
 assert.equal(metric(21,1.95).line,41);
 assert.equal(metric(21,1.95).gap,18);
});

test('distributed paragraph weights keep the same available height at fractional display zoom',()=>{
 const m=ctx.ShuPager.metrics(21,1.95);
 const n=12;
 // The old 40.95 px line box could be truncated on each line or only once.
 assert.equal(Math.floor(m.line)*n,Math.floor(m.line*n));
 assert.equal(Math.floor(m.gap)*n,Math.floor(m.gap*n));
});
