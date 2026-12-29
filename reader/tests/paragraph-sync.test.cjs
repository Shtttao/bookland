'use strict';
// Host-independent text-layer contract. PDFKit supplies normalized lines,
// PDF.js supplies bottom-left glyph runs. No book storage or OCR is used.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const viewport={width:500,height:700,transform:[1,0,0,-1,0,700]};
const run=(str,x,y,width,h=12)=>({str,width,height:h,transform:[h,0,0,h,x,700-y-h]});
const native=rows=>[rows.map(v=>v.str).join('\n'),rows.map(({transform:t,width,height})=>
  [t[4]/500,(700-t[5]-height)/700,width/500,height/700].map(x=>+x.toFixed(5)))];
const asText=parts=>Array.from(parts,p=>p.text);
function harness() {
  const page={getViewport:()=>viewport};
  const ctx=vm.createContext({});
  for(const file of ['web/text.js','web/conversion.js']){
    vm.runInContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),ctx,{filename:file});
  }
  return {page,layout:ctx.ShuLayout,text:ctx.PageText};
}

test('同页 PDF.js 预览和 PDFKit 行盒共用段落规则，保留引用和中英空白',()=>{
  const rows=[run('第三章 上山',90,50,170,20),run('“还在等吗？”',60,108,120),
    run('“还在等吗？”',60,145,120),run('他在山间收到了 PDF 文件，',42,185,388),
    run('这份笔记会带他找到路。',42,204,230),run('4 / 7',410,675,45)];
  const items=[...rows.slice(0,3),run('他在山间收到了',42,185,180),run('PDF',225,185,36),
    run('文件，',264,185,166),...rows.slice(4)];
  const {layout,page}=harness();
  const ready=layout.pdfPreview(items,page,4);
  assert.deepEqual(asText(ready),['第三章 上山','“还在等吗？”','“还在等吗？”','他在山间收到了 PDF 文件，这份笔记会带他找到路。']);
  assert.deepEqual(layout.preview(...native(rows),4),ready);
});
test('同一行的标签被单独提取或合并时，后面的换行不应把词切开',()=>{
  const value='这里保留原始版本、书签和批注，也能还原旧版';
  const note='无论窗口大小，只要原件还保存在书架里，这次就可以完整导';
  const merged=[run('手册',42,72,24),run('说明文字 '+value,42,125,336),run('本和所有书签。',126,144,84),
    run('备注',58,223,24),run(note,58,248,324),run('出本书。',58,267,48)];
  const split=[merged[0],run('说明文字',42,125,48),run(value,126,125,252),...merged.slice(2)];
  const {layout}=harness();
  const expected=['手册','说明文字 '+value+'本和所有书签。','备注',note+'出本书。'];
  for(const rows of [merged,split])assert.deepEqual(asText(layout.preview(...native(rows),4)),expected);
});
test('局部缩进不吞掉独立对白、短行、章节和列表，坐标不可用时保留旧分段路径',()=>{
  const rows=[run('在这里等一会儿。',40,70,385),run('“等等！”',64,94,58),run('“等等！”',64,113,58),
    run('第一章 海浪',64,148,132),run('（1）保留原稿',64,182,160),run('（2）手动校正',64,201,160)];
  const {layout,text}=harness();
  assert.deepEqual(asText(layout.preview(...native(rows),4)),rows.map(r=>r.str));
  assert.deepEqual(layout.pdfPreview(rows,{},4),text.blocks(rows));
});
test('旋转及裁切原点参与定位，不因缺少正文而用页眉取代扫描内容',()=>{
  const {text}=harness();
  const v={width:600,height:400,transform:[0,1,1,0,-50,-100]};
  const layer=text.pdfLayer([{str:'题记',width:22,transform:[0,12,-12,0,115,95]}],v);
  assert.equal(layer.length,1);
  assert.deepEqual(Array.from(layer[0].box,v=>Math.round(v*1200)),[90,9,44,36]);
  assert.ok(text.missing(layer,[run('题记',32,12,45)],[0,0,500,700]));
});
test('三列表格按行读，退回左侧的中英文说明从新段开始，正文折行仍连贯',()=>{
  for(const [last,first,end,body] of [
    ['离线阅读和书架恢复','按一名开发人员估算，大致需要','两周。','按一名开发人员估算，大致需要两周。'],
    ['Local archive','The developer working on this project','needs two weeks.','The developer working on this project needs two weeks.']
  ]){
    const cells=[run('阅读',36,80,24),run('2 周',149,80,32),run('书签和目录',232,80,72),
      run('测试',36,107,24),run('3 天',149,107,32),run(last,232,107,116)];
    const rows=[...cells,run(first,36,131,407),run(end,36,150,96)];
    const {layout,page}=harness();
    const expected=['阅读 2 周 书签和目录','测试 3 天 '+last,body];
    const merged=[run(expected[0],36,80,268),run(expected[1],36,107,312),...rows.slice(-2)];
    assert.deepEqual(asText(layout.preview(...native(rows),4)),expected);
    assert.deepEqual(asText(layout.preview(...native(merged),4)),expected);
    assert.deepEqual(asText(layout.pdfPreview(rows,page,4)),expected);
  }
});
test('横向的编号目录留住每行的说明和短页脚，不混排普通双栏',()=>{
  const rows=[run('目录',36,66,26),run('点此阅读',398,66,48),
    run('11 出发',36,109,78),run('在小镇登上火车',185,109,84),
    run('12 航行',36,146,78),run('海边的渡轮',185,146,60),
    run('13 回家',36,183,78),run('回到最初的小镇',185,183,84),
    run('上一节',36,665,36),run('04 / 32',404,665,48)];
  const {layout,page}=harness();
  const expected=['目录 点此阅读','11 出发 在小镇登上火车','12 航行 海边的渡轮','13 回家 回到最初的小镇','上一节 04 / 32'];
  assert.deepEqual(asText(layout.pdfPreview(rows,page,4)),expected);
  assert.deepEqual(asText(layout.preview(...native(rows),4)),expected);
  const columns=[run('左栏一',36,88,108),run('右栏一',280,88,108),run('左栏二',36,106,108),run('右栏二',280,106,108)];
  assert.equal(asText(layout.pdfPreview(columns,page,4)).join(''),'左栏一左栏二右栏一右栏二');
});
test('带序号的行首标签和连续两行的正文同段，独立放大的小标题和正文分段',()=>{
  const lines=[run('第一次出海',36,42,90,18),run('这一年，他们决定离开小镇，坐一班早晨的渡轮出海。',36,72,354),
    run('04 渡口',36,127,54),run('沿着石阶下到河边，他们找到了那条准备出发的',137,127,302),
    run('小船。',137,146,36)];
  const {layout,page}=harness();
  const expected=[lines[0].str, lines[1].str,lines[2].str+' '+lines[3].str+lines[4].str];
  assert.deepEqual(asText(layout.pdfPreview(lines,page,4)),expected);
});
