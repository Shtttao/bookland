'use strict';
const test=require('node:test'), assert=require('node:assert/strict'), vm=require('node:vm');
const fs=require('node:fs'), path=require('node:path'), {createHash}=require('node:crypto');
globalThis.JSZip=require('jszip');
require('../web/archive.js');
const env=vm.createContext({});
for(const name of ['text','chapters','pager','context']){
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../web/'+name+'.js'),'utf8'),env);
}
const {ShuPager:pager,ShuChapters:chapters}=env;
const parts=(...lines)=>lines.map(text=>({text}));
const save=(lines,para,offset)=>structuredClone(pager.mark({page:4,para,offset,ratio:offset/lines[para].text.length},lines));
const point=pos=>pos&&[pos.page,pos.para,pos.offset];
const pdf=new TextEncoder().encode('%PDF-1.7\n%两端共用同一份测试文件\n%%EOF\n');
function book(pos){
 const {page,para,offset,anchor,context}=pos;
 return {id:createHash('sha256').update(pdf).digest('hex'),pages:7,title:'归来',author:'测试',cover:'',
   favorite:false,mode:'text',opened:3,added:1,pos,marks:[{...pos,id:'m',title:'书签'}],ocr:{},
   toc:[{page,para,offset,...(anchor?{anchor}:{}),...(context?{context}:{}),title:'第一章 归来',depth:0,manual:true}]};
}
async function roundTrip(item){
 const data=await ShelfArchive.pack([item],async()=>pdf);
 return (await ShelfArchive.unpack(data))[0].book;
}
test('分段、空白与标题变化后仍锁定同一原页的同一个字，支持旧版锚点',()=>{
 const old=parts('灯下的船，准备离港。','远处有人喊：回 家 去 吧。');
 const target=parts('扉页','灯下的船，准','备离港。远处有人喊：','回家\u200b去吧。');
 const mark=save(old,1,old[1].text.indexOf('去'));
 for(const pos of [mark,{...mark,context:undefined}]){
   const next=pager.locate(pos,target,true);
   assert.deepEqual(point(next),[4,3,3]);
   assert.equal(target[next.para].text[next.offset],'去');
   assert.deepEqual(point(pager.locate(next,old,true)),point(mark));
 }
 assert.equal(pager.locate(mark,parts('新书名','同页文字完全换掉。'),true),null);
 assert.equal(pager.locate(mark,parts('无关文字')),mark);
});
test('前一个相同短对白占据旧段号时，按上下文找回后一个短对白',()=>{
 for(const line of ['好。','“好！”']){
   const old=parts('第一人说。',line,'第二人说。',line,'各自离去。');
   const target=parts('新标题','引文','第一人说。',line,'第二人说。',line,'各自离去。');
   const mark=save(old,3,0);
   assert.deepEqual(point(pager.locate(mark,target,true)),[4,5,0]);
   assert.equal(pager.locate(mark,target).page,4);
   assert.deepEqual(point(mark),[4,3,0]);
 }
});
test('从跨原页合段中取锚点时只取对应 PDF 页，旧段重组后能反向映射',async()=>{
 const raw=parts('还有一个人，','走向渡口。'),left=parts('暮色渐深，');
 const book={pages:4,toc:[],pos:{page:3}};
 const w=await chapters.windowFor(book,{page:4,para:0,offset:2},raw,async n=>n===3?left:null);
 const r=env.current={book,parts:w.parts,chapterWindow:w};
 r.pagination={focus:chapters.local(r,{page:4,para:0,offset:2})};
 const mark=pager.position();
 assert.equal(mark.page,4);
 assert.equal(mark.context.before,'还有');
 const changed=parts('还有','一个人，走向渡口。');
 const pos=pager.locate(mark,changed,true);
 assert.deepEqual(point(pos),[4,1,0]);
 assert.deepEqual(point(pager.locate(pos,raw,true)),[4,0,2]);
});
test('拆段后导出再导入，书签、手动目录、进度均能跨分段重新定位',async()=>{
 const old=parts('风停了。门外传来敲门声。是谁？');
 const newer=parts('风停了。','门外传来敲门声。','是谁？');
 const mark=save(old,0,4);
 const next=structuredClone(pager.locate(mark,newer,true));
 assert.equal(next.offset,0);
 const restored=await roundTrip(book(next));
 for(const saved of [restored.pos,...restored.marks,...restored.toc]){
   assert.ok(saved.context);
   assert.deepEqual(point(pager.locate(saved,old,true)),point(mark));
 }
 const a=book(mark),b=book(next);
 a.marks=[];b.marks=[];
 assert.equal(ShelfArchive.merge(a,b).marks.length,0);
});
test('大页不生成整页索引，文字上下文有界，畸形上下文无法入库',async()=>{
 const small=parts('海风拂过。'.repeat(200));
 const mark=save(small,0,333);
 assert.ok(mark.context.before.length+mark.context.after.length<=40);
 assert.equal(save(parts('海'.repeat(8001)),0,333).context,undefined);
 assert.equal(save(parts(...Array(241).fill('正文。')),0,1).context,undefined);
 const invalid={...mark,context:{...mark.context,before:'错'.repeat(41)}};
 await assert.rejects(roundTrip(book(invalid)),/无效/);
 const legacy={page:4,para:0,ratio:.25};
 assert.equal(pager.locate(legacy,small),legacy);
 assert.equal(pager.locate(legacy,small,true),null);
});
test('手动章节跨端重排，正向、反向及已加载相邻页切在同一个字，不改原记录',async()=>{
 const old=parts('接上文。','第二章 开始','新的故事。');
 const target=parts('接上文。第二章 开始','新的故事。');
 const page3=parts('第一章。');
 const entry={...save(old,1,0),title:'第二章',manual:true,depth:0};
 const book={pages:4,toc:[{title:'第一章',page:3},entry]};
 const pages=[null,null,null,page3,target];
 const view=pos=>chapters.windowFor(book,pos,pages[pos.page],async n=>pages[n]);
 const text=win=>win.parts.map(v=>v.text).join('');
 const first=await view({page:3,para:0,offset:0});
 assert.equal(text(first),'第一章。接上文。');
 assert.deepEqual(point(first.after),[4,0,4]);
 const next=await view(first.after);
 assert.equal(text(next),'第二章 开始新的故事。');
 assert.equal(next.chapter.title,'第二章');
 assert.equal(text(await view(next.before)),text(first));
 const toc=chapters.locatedToc({book,chapterWindow:next});
 const range=env.ShuContext.bounds({...book,toc},first.after,'chapter');
 assert.deepEqual([range.first,range.startPara,range.startOffset],[4,0,4]);
 assert.equal(chapters.current(toc,first.after).title,'第二章');
 assert.deepEqual(point(entry),[4,1,0]);
});
test('带上下文和旧坐标混用时不重复插入同名章节或相同的自动进度',()=>{
 const mark=save(parts('第一章 旧时故事'),0,4);
 const a=book(mark),b=structuredClone(a);
 a.opened=0;b.opened=0;
 a.marks[0].origin='progress';b.marks[0].origin='progress';
 b.marks[0].id='other';
 delete b.marks[0].context;
 delete b.toc[0].context;delete b.toc[0].anchor;
 const merged=ShelfArchive.merge(a,b);
 assert.equal(merged.marks.length,1);
 assert.equal(merged.toc.length,1);
});
