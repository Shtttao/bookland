'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const code=fs.readFileSync(require.resolve('../web/pager.js'),'utf8');
const ctx=vm.createContext({});
vm.runInContext(code,ctx);
const ends=t=>Array.from(ctx.ShuPager.sentenceEnds(t));
function render(parts,width=10,height=5){
 const segmenter=new Intl.Segmenter('zh',{granularity:'grapheme'});
 function count(s){
   return Array.from(segmenter.segment(s)).reduce((n,x)=>n+(x.segment==='宽'?2:1),0);
 }
 const body={children:[],append(p){this.children.push(p)},replaceChildren(){this.children=[]},
   getBoundingClientRect:()=>({bottom:height,height,width})};
 Object.assign(ctx,{prefs:{size:1,leading:1},getComputedStyle:()=>({lineHeight:'1px'}),
   document:{createElement:()=>({dataset:{},classList:{add(){}},getBoundingClientRect(){
     const rows=p=>Math.ceil(count(p.textContent)/width);
     const top=body.children.slice(0,body.children.indexOf(this)).reduce((n,p)=>n+rows(p),0);
     return {top,bottom:top+rows(this)}
   }})}});
 const screens=ctx.ShuPager.split({parts},body);
 assert.ok(screens?.length);
 const seen=parts.map(()=>'');
 for(const screen of screens){
   assert.ok(screen.length);
   for(const slice of screen){
     assert.equal(slice.offset,seen[slice.para].length);
     assert.ok(slice.end>slice.offset);
     const text=parts[slice.para].text;
     seen[slice.para]+=text.slice(slice.offset,slice.end);
     if(slice.end<text.length&&!slice.forced)assert.ok(ends(text).includes(slice.end));
   }
 }
 assert.deepEqual(seen,parts.map(p=>p.text));
 return Array.from(screens,s=>({text:s.map(v=>parts[v.para].text.slice(v.offset,v.end)).join(''),forced:!!s.at(-1).forced}));
}
test('Chinese and English clause marks include their closing punctuation, not the next opening quote',()=>{
 const clauses=['甲，','乙, ','丙。','丁. ','戊？','己?','庚！','辛!','壬；','癸;','“继续……”）','「别动！？」','（等等...）','他走了……'];
 let n=0;
 assert.deepEqual(ends(clauses.join('')),clauses.map(s=>n+=s.length));
 assert.deepEqual(ends('未结束的分句'),[]);
});
test('numeric groups and decimal points do not create false clause endings',()=>{
 for(const s of ['3,501,999.75','３，００１．５','v1.2.3','docs.example.com']){
   assert.deepEqual(ends(s),[]);
   assert.deepEqual(ends(s+'元，继续。'),[s.length+2,s.length+5]);
 }
});
test('the last whole clause wins even if more than half the screen is left blank',()=>{
 for(const stop of ['，',',','。','.','；',';','？！','……','...”）']){
   const lead='甲'.repeat(11)+stop;
   const found=render([{text:lead+'乙'.repeat(39)+'。'}]);
   assert.deepEqual(found.map(s=>s.text),[lead,'乙'.repeat(39)+'。']);
   assert.ok(found.every(s=>!s.forced));
 }
});
test('the next paragraph moves to an empty screen and keeps its first line intact',()=>{
 const head='甲'.repeat(28)+'。',next='乙'.repeat(26)+'，'+'丙'.repeat(15)+'。';
 assert.deepEqual(render([{text:head},{text:next}]).map(s=>s.text),[head,next]);
});
test('measured glyph width, not string length, decides which comma fits',()=>{
 const first='甲'.repeat(20)+'，',middle='宽'.repeat(15)+'，',tail='乙'.repeat(13)+'。';
 assert.deepEqual(render([{text:first+middle+tail}]).map(s=>s.text),[first,middle+tail]);
});
test('only an overlong clause is split; its Unicode graphemes and terminal punctuation stay intact',()=>{
 const text='小船到了，'+'👨‍👨‍👦'.repeat(32)+'á'.repeat(47)+'干。简短。';
 const pages=render([{text}],10,4);
 const valid=new Set(Array.from(new Intl.Segmenter('zh').segment(text),x=>x.index+x.segment.length));
 let n=0;
 for(const page of pages){
   n+=page.text.length;
   assert.ok(valid.has(n));
   assert.ok(!/^[。，”]/u.test(page.text));
 }
 assert.equal(pages[0].text,'小船到了，');
 assert.ok(pages.some(s=>s.forced));
});
test('strict source matching only changes the reading edition when the anchor survives',()=>{
 const old=[{text:'“甲方答应了。”乙方说。'}];
 const pos=ctx.ShuPager.mark({page:7,para:0,offset:8},old);
 assert.equal(ctx.ShuPager.locate(pos,[{text:'完全改变。'}],true),null);
 assert.equal(ctx.ShuPager.locate(pos,[{text:'完全改变。'}]),pos);
 assert.equal(ctx.ShuPager.locate({page:7,para:0,offset:1},old,true),null);
 const moved=ctx.ShuPager.locate(pos,[{text:'标题'},{text:'“甲方答应了。”'},{text:'乙方说。'}],true);
 assert.deepEqual([moved.page,moved.para,moved.offset],[7,2,0]);
});
test('deterministic narrow and wide layouts never split a clause that fits on a fresh screen',()=>{
 const clauses=['“风停了，”','船上有人说，','“有人吗？”','还没有。','我们明天再来；','然后又走了……','这是最后一句。'];
 const text=clauses.join('').repeat(2);
 for(let width=5;width<=14;width++){
   for(let height=2;height<=6;height++){
     const screens=render([{text}],width,height);
     assert.ok(screens.every(s=>!s.forced));
     assert.ok(screens.every(s=>s.text.length<=width*height));
   }
 }
});
