'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
require('../web/text.js');
require('../web/fullbook.js');

const page = (number, ...lines) => ({number, blocks:lines.map(text => ({text, heading:false}))});
const collect = (pages, cursor, signal) => Array.fromAsync(ShuBatches.stream(n=>pages[n-1], pages.length, cursor, signal));
const payload = batch => batch.blocks.map(({page, text}) => [page, text]);
const empty = {headings:[], joins:[], hide:[]};
function withinLimits(batch) {
  assert.ok(Buffer.byteLength(JSON.stringify({blocks:batch.blocks})) <= 45*1024);
  assert.ok(batch.blocks.length <= 450 && batch.blocks.length > 0);
  assert.equal(batch.first,batch.blocks[0].page);
  assert.equal(batch.last,batch.blocks.at(-1).page);
  assert.ok(batch.last-batch.first < 16);
  assert.equal(batch.completed,batch.cursor.page-1);
  for(const [index,block] of batch.blocks.entries()){
    assert.equal(block.id,index+1);
    assert.ok(block.text.length && block.text.isWellFormed());
  }
}

test('247 页正文依次覆盖，每个首中尾片段可回溯，空页不发请求', async () => {
  const pages=Array.from({length:247}, (_,i)=> i%19===0 ? page(i+1) :
    page(i+1,...Array.from({length:34},(_,k)=>'第'+(i+1)+'页，第'+k+'块，𠮷。')));
  const calls=[];
  const batches=await Array.fromAsync(ShuBatches.stream(n=>{calls.push(n);return pages[n-1]},pages.length));
  assert.deepEqual(calls,pages.map(p=>p.number));
  assert.deepEqual(batches.flatMap(payload), pages.flatMap(p=>p.blocks.map(b=>[p.number,b.text])));
  assert.equal(batches.at(-1).completed,247);
  assert.ok(batches.some(b=>b.blocks.length===450));
  batches.forEach(withinLimits);
});

test('超长段落、转义字符和罕见汉字不丢失，任一断点续传与未中断一致', async () => {
  const long='𠮷\n\r\t\b\f\x1f\0\\"abcĤ，🚣‍♂️'.repeat(7500);
  const pages=[page(1,'起点',long,'终点'),page(2,'续'),page(3)];
  const batches=await collect(pages);
  batches.forEach(withinLimits);
  assert.equal(batches.flatMap(payload).map(x=>x[1]).join(''),'起点'+long+'终点续');
  assert.ok(batches.some(b=>b.cursor.offset>0 && b.cursor.block===1 && b.completed===0));
  for (const [index,batch] of batches.entries()) {
    const tail=await collect(pages,batch.cursor);
    assert.deepEqual(tail.map(payload),batches.slice(index+1).map(payload));
  }
  assert.deepEqual(batches.at(-1).cursor,{page:4,block:0,offset:0});
});

test('连续空页不上传，批次最多覆盖 16 个原页，尾部空页计入进度', async () => {
  const pages=Array.from({length:37},(_,i)=>page(i+1,'   '));
  assert.deepEqual(await collect(pages),[]);
  for (const n of [1,16,17,33])pages[n-1]=page(n,'正文');
  const batches=await collect(pages);
  assert.deepEqual(batches.map(b=>[b.first,b.last,b.completed]),[[1,16,16],[17,17,32],[33,33,37]]);
  batches.forEach(withinLimits);
});

test('断点异常、缓存缺页和取消立即停止，不越过未处理的文字', async () => {
  const pages=[page(1,'𠮷野家'),page(2,'后文')];
  for(const cursor of [{page:1,block:0,offset:1},{page:1,block:4,offset:0},{page:2,block:0,offset:-1}]){
    await assert.rejects(collect(pages,cursor),/断点/);
  }
  await assert.rejects(collect([pages[0],null]),/缓存/);
  const controller=new AbortController();
  const calls=[];
  const it=ShuBatches.stream(n=>{calls.push(n);return page(n,'文'.repeat(70000))},2,undefined,controller.signal);
  assert.deepEqual((await it.next()).value.first,1);
  controller.abort();
  await assert.rejects(it.next(),{name:'AbortError'});
  assert.deepEqual(calls,[1]);
});

test('输出只能指向当前批次原文，页眉、标题、合段必须有证据', async () => {
  const [batch]=await collect([
    page(1,'山海之间','【渡口】','船夫正在清','扫船板。','1'),
    page(2,'短文','有个孩子','在桥头。','初夏'),
    page(3,'第三章 风波','3 / 28')
  ]);
  const freq=new Map([['top:山海之间',3],['bottom:初夏',2],['top:第三章 风波',7]]);
  const edits=ShuBatches.validate({headings:[2],joins:[4,6],hide:[1,3,5,9,10,11]},batch,freq);
  assert.deepEqual(edits,[
    {number:1,i:1,op:'headings'},{number:1,i:3,op:'joins'},
    {number:1,i:0,op:'hide'},{number:1,i:4,op:'hide'},{number:3,i:1,op:'hide'}
  ]);
  for (const answer of [
    {joins:[]},{...empty,hide:[0]},{...empty,headings:['1']},
    {...empty,headings:[2],hide:[2]},{...empty,joins:[1,1]},{...empty,text:'重写正文'},
    {...empty,joins:[99999]}, {...empty,headings:null},null
  ]) assert.throws(()=>ShuBatches.validate(answer,batch,freq),/校验/);
});

test('拆分段落的末尾即使只剩几字也不能被标成标题或页码', async () => {
  const firstSize=45*1024-Buffer.byteLength(JSON.stringify({blocks:[{id:1,page:1,text:'',heading:false}]}));
  const pages=[page(1,'a'.repeat(firstSize)+'1','第二行')];
  const [a,b]=await collect(pages);
  assert.equal(Buffer.byteLength(JSON.stringify({blocks:a.blocks})),45*1024);
  assert.equal(b.blocks[0].text,'1');
  assert.deepEqual(ShuBatches.validate({...empty,headings:[1],joins:[2]},b),[]);
  assert.deepEqual(ShuBatches.validate({...empty,hide:[1]},b),[]);
  assert.deepEqual(ShuBatches.validate({...empty,headings:[2]},b),[{number:1,i:1,op:'headings'}]);
});

test('Codex 不能隐藏重复的页首对白或页尾已标标题', async () => {
  const pages=[1,2,3].map(n=>page(n,'“他回来了。”','第'+n+'户。','【海风】'));
  for(const p of pages)p.blocks[2].heading=true;
  const [batch]=await collect(pages);
  const frequency=new Map([['top:“他回来了。”',3],['bottom:【海风】',3]]);
  assert.deepEqual(ShuBatches.validate({...empty,hide:[1,3,4,6,7,9]},batch,frequency),[]);
});

test('长书按需读取，只消费第一批时不会读完整本书', async () => {
  let lastRead=0;
  const it=ShuBatches.stream(n=>{lastRead=n;return page(n,'第'+n+'页')},100000);
  const first=await it.next();
  assert.equal(first.value.completed,16);
  assert.ok(lastRead<=17);
  await it.return();
});

const seed=Number(process.env.SHUYU_TEST_SEED||1);
test('不同书长、空页与超长行交错，任意批次续跑可还原每页原文 · '+seed,async()=>{
  const count=64+seed%19;
  const pages=Array.from({length:count},(_,index)=>{
    const n=index+1;
    if((n+seed)%11===0)return page(n);
    const line=(n+seed)%13===0?'𠮷·风🚣'.repeat(5000+seed%17):'山间的风'.repeat((n*seed)%51+1);
    return page(n,'【小节'+n+'】',line,'落日。');
  });
  const batches=await collect(pages);
  const split=1+seed%(batches.length-1);
  const resumed=await collect(pages,batches[split-1].cursor);
  const result=Array.from({length:count},()=>'');
  for(const batch of [...batches.slice(0,split),...resumed]){
    withinLimits(batch);
    for(const block of batch.blocks)result[block.page-1]+=block.text;
  }
  assert.deepEqual(result,pages.map(p=>p.blocks.map(b=>b.text).join('')));
});
