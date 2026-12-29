const test=require('node:test');
const assert=require('node:assert/strict');
require('../web/context.js');
const {bounds,collect,permitted}=ShuContext;
const book={pages:5,toc:[{page:1},{page:4}]};
const chapters=[[{text:'阿舟在扉页写下了秘密。'}],[{text:'渡口'},{text:'风来了。凶手是守夜人。'},{text:'未来的事'}],[{text:'章末'}],[{text:'第二章'}],[{text:'结局'}]];
const end={page:2,para:1,offset:4};
const seen=[];
const read=n=>{seen.push(n);return chapters[n-1]};
test('防剧透先截取可见屏，随后检索；未读页面不访问',async()=>{
 const range=bounds(book,end,'progress');
 const items=await collect(range,read,'凶手是谁？');
 assert.deepEqual(seen.sort(),[1,2]);
 assert.ok(!JSON.stringify(items).includes('守夜人'));
 assert.ok(!JSON.stringify(items).includes('未来'));
 assert.equal(items.find(x=>x.page===2).text,'渡口\n风来了。');
});
test('章节到下一章以前，整书由显式选择开启',async()=>{
 const chapter=bounds(book,end,'chapter');
 assert.equal(chapter.first,1);assert.equal(chapter.last,3);
 assert.equal(bounds(book,end,'all').last,5);
 assert.equal(bounds(book,end,'invalid').last,2);
 assert.equal(bounds({...book,toc:[]},end,'chapter').last,2);
 assert.equal(bounds(book,{...end,page:5},'chapter').first,4);
});
test('回看时过滤已聊过的后文、同一屏之后的选段和更大讨论范围',()=>{
 const b=bounds(book,end,'progress');
 assert.ok(permitted({range:b},b));
 for(const r of [bounds(book,{...end,offset:7},'progress'), bounds(book,end,'chapter'),bounds(book,end,'all'),bounds(book,{...end,page:3},'progress')]){
   assert.equal(permitted({range:r},b),false);
 }
 assert.equal(permitted({},b),false)
});
test('检索跨页中文关键词、限制发给模型的内容、取消',async()=>{
 const range=bounds({pages:70,toc:[]},{page:70},'all');
 const page=n=>[{text:'图书馆'.repeat(1700)+(n===2?'白鹭洲':'夜幕')}];
 const result=await collect(range,page,'白鹭洲后面是什么？');
 assert.ok(result.some(v=>v.page===2&&v.text.includes('白鹭洲')));
 assert.ok(result.some(v=>v.page===70));
 assert.ok(result.reduce((n,v)=>n+v.text.length,0)<=13000);
 await assert.rejects(collect(range,page,'',AbortSignal.abort()),{name:'AbortError'});
});
test('同页重新 OCR 或合并段落后，不能按旧段号恢复后文',()=>{
 const old={...bounds(book,end,'progress'),revision:'A+B'};
 const changed={...bounds(book,end,'progress'),revision:'A,B'};
 assert.equal(permitted({range:old},changed),false);
 assert.equal(permitted({range:changed},changed),true);
});
test('问书检索不应因分片边界漏掉前文唯一的完整关键词',async()=>{
 const range=bounds({pages:16,toc:[]},{page:16,para:0,offset:3},'progress');
 const page=n=>[{text:n===1?'木'.repeat(1499)+'白鹭落在山上。':n===16?'我到了白鹭洲。':'其他页'}];
 const result=await collect(range,page,'白鹭');
 assert.ok(result.some(s=>s.page===1&&s.text.includes('白鹭落在山上。')));
 assert.equal(result.find(s=>s.page===16).text,'我到了');
 assert.ok(result.every(s=>s.text.length<=1500));
});
test('分片切在地名中间时，保留同一片段里的完整地名和扩展汉字',async()=>{
 const range=bounds({pages:13,toc:[]},{page:13},'progress');
 for(const name of ['白鹭洲','𠮷野渡口']){
   for(let prefix=1500-name.length;prefix<1500;prefix++){
     const source='木'.repeat(prefix)+name+'。';
     const hits=await collect(range,n=>[{text:n===1?source:'风'}],name);
     assert.ok(hits.some(s=>s.page===1&&s.text.includes(name)),name+' 前有 '+prefix+' 字');
     assert.ok(hits.every(s=>s.text.length<=1500&&s.text.isWellFormed()));
   }
 }
});
test('可见范围截止在扩展汉字中间时，舍去残缺字符并排除后文',async()=>{
 const range=bounds(book,{page:1,para:0,offset:2},'progress');
 const hits=await collect(range,()=>[{text:'到𠮷野了。'}],'𠮷野');
 assert.deepEqual(hits,[{page:1,text:'到'}]);
});
test('较近的零散二字词不能挤掉唯一的完整地名',async()=>{
 const range=bounds({pages:13,toc:[]},{page:13},'progress');
 const read=n=>[{text:n===1?'船停在白鹭洲。':'白鹭归来，鹭洲桥。后面，是什，什么。'}];
 for(const query of ['白鹭洲','白鹭洲 后面是什么？','白鹭洲后面是什么？']){
   const hits=await collect(range,read,query);
   assert.ok(hits.some(s=>s.page===1&&s.text.includes('白鹭洲')),query);
 }
});
test('单字中文查询也能命中较早页面的唯一出处，包括扩展汉字',async()=>{
 const range=bounds({pages:16,toc:[]},{page:16},'progress');
 const read=n=>[{text:n===1?'海鸥飞过。':n===2?'𠮷字写在门上。':'风吹过。'}];
 for(const [word,page] of [['鸥',1],['𠮷',2]]){
   const result=await collect(range,read,'「'+word+'」出现在哪？');
   assert.ok(result.some(s=>s.page===page&&s.text.includes(word)),word);
 }
});
test('优先保留明确引用的字词，不让提问用语挤掉出处',async()=>{
 const range=bounds({pages:13,toc:[]},{page:13},'progress');
 const read=n=>[{text:n===1?'海鸥飞过𠮷野。A 站。':'出现在哪一页？'}];
 for(const quote of ['「鸥」','“𠮷”','『𠮷野』','"A"','‘鸥’',"'鸥'"]){
   const hits=await collect(range,read,quote+'出现在哪一页？');
   assert.ok(hits.some(s=>s.page===1),quote);
 }
});
test('有标点的长引文跨过分片边缘时保留原句，仍按已读范围截断',async()=>{
 const quote='白鹭洲，'+ '天色渐暗。'.repeat(16)+'海鸥归来。';
 const range=bounds({pages:13,toc:[]},{page:13,para:0,offset:2},'progress');
 const read=n=>[{text:n===1?'木'.repeat(1420)+quote:n===13?'未读'+quote:'白鹭洲，海鸥归来。天色渐暗。'}];
 const hits=await collect(range,read,'“'+quote+'”出现在哪？');
 assert.ok(hits.some(s=>s.page===1&&s.text.includes(quote)));
 assert.equal(hits.at(-1).text,'未读');
 assert.ok(hits.every(s=>s.text.length<=1500));
});
