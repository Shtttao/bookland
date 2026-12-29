'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
require('../web/context.js');
const {bounds,collect,permitted,visible}=ShuContext;
const book={pages:7,toc:[
  {page:2,para:0,title:'第一章'},
  {page:2,para:1,offset:3,title:'第二章'},
  {page:3,para:1,title:'第三章'},
  {page:5,title:'第四章'}
]};
test('读到这里保留同一原页本地记录，但更靠后的选句及旧文字版本不会发给模型',()=>{
 const now={...bounds(book,{page:2,para:0,offset:2},'progress'),revision:'new'};
 for(const range of [{...now,offset:3},{...now,revision:'old'},{...now,para:8}]){
   assert.equal(visible({range},now,2),true);
   assert.equal(permitted({range},now),false);
   assert.equal(visible({range},now,1),false);
 }
 for(const scope of ['chapter','all'])assert.equal(visible({range:bounds(book,{page:2},scope)},now,2),false);
});
test('同屏跨页按发问位置找回记录，模型仍以屏末为限',()=>{
 const range=bounds(book,{page:3,para:0,offset:3},'progress');
 const entry={range,origin:{page:2,para:1,offset:4}};
 const atStart=bounds(book,{page:2,para:1,offset:4},'progress');
 assert.equal(visible(entry,atStart,2),true);
 assert.equal(permitted(entry,atStart),false);
 assert.equal(visible(entry,range,1),false);
});
test('当前章节支持同页章界、跨页同段偏移，并拒绝前后章节历史',async()=>{
 const first=bounds(book,{page:2,para:0,offset:2},'chapter');
 const second=bounds(book,{page:2,para:1,offset:3},'chapter');
 const third=bounds(book,{page:3,para:1},'chapter');
 const data={2:['第一章','开头。第二章','山下'],3:['远行','第三章','后来'],4:['雪落了']};
 const read=p=>data[p].map(text=>({text}));
 assert.deepEqual(await collect(first,read,''),[{page:2,text:'第一章\n开头。'}]);
 assert.deepEqual(await collect(second,read,''),[{page:2,text:'第二章\n山下'},{page:3,text:'远行'}]);
 assert.deepEqual(await collect(third,read,''),[{page:3,text:'第三章\n后来'},{page:4,text:'雪落了'}]);
 assert.equal(permitted({range:first},second),false);
 assert.equal(permitted({range:second},first),false);
 assert.equal(permitted({range:{scope:'chapter',first:2,last:3,page:2}},second),false);
});
