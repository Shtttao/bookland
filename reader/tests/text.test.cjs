const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
if(fs.existsSync(__dirname+'/../web/text.js'))require('../web/text.js');
const line=(str,y,x=20,height=12,width=210)=>({str,transform:[height,0,0,height,x,y],height,width});
test('等候扫描识别时，只有可选页眉或页码的页面显示原版，居中的短句照常阅读',()=>{
  const view=[0,0,600,800];
  const missing=items=>PageText.missing(PageText.blocks(items),items,view);
  assert.equal(missing([line('上册 · 故事集',765),line('— 31 —',32)]),true);
  assert.equal(missing([line('书名'.repeat(48),765)]),true);
  assert.equal(missing([line('第六章 秋日',400)]),false);
  assert.equal(missing([line('山间的溪水。',735),line('今天我们再次相见。',630)]),false);
});
test('reflow honors a headline, combines wrapped Chinese and preserves paragraph breaks',()=>{
  const items=[line('第二章 风从哪里来',700,25,21),line('一片叶子落在溪',655),line('水里。',637,20,12,40),line('再出发。',599)];
  assert.deepEqual(globalThis.PageText?.blocks(items).map(b=>b.text),['第二章 风从哪里来','一片叶子落在溪水里。','再出发。']);
});
test('keep Western spacing, remove only line break hyphens; detect common chapter headings',()=>{
  const items=[line('We walked over a moun-',655),line('tain at dawn.',637),line('The wind was cold.',585)];
  assert.deepEqual(globalThis.PageText?.blocks(items).map(b=>b.text),['We walked over a mountain at dawn.','The wind was cold.']);
  assert.equal(globalThis.PageText?.chapter('第二章 风从哪里来'),true)
  assert.equal(globalThis.PageText?.chapter('第二次出门'),false)
});
test('omit numeric folios and keep label and wrapped value in one paragraph',()=>{
 const items=[line('阅读数据',650,20,12,48),line('带着你的书架一',650,115,12,150),line('起出发。',631,115,12,48),line('9 / 23',20,200,9,24)];
 assert.deepEqual(PageText.blocks(items).map(b=>b.text),['阅读数据 带着你的书架一起出发。']);
});
