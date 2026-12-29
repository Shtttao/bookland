'use strict';
// Run the real WebKit bridge and both archive implementations. Only the
// native file operations and book metadata reader are simulated in memory.
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const {crc32}=require('node:zlib');
const vm=require('node:vm');
globalThis.JSZip=require('jszip');
require('../web/archive.js');

const read=name=>readFileSync(join(__dirname,name));
const library=read('../web/library.js').toString(),stream=read('../web/stream-archive.js').toString();
const digest=b=>createHash('sha256').update(b).digest('hex');
const pdfs=[read('fixture.pdf'),read('scan.pdf')];
const data=new Map(pdfs.map(bytes=>[digest(bytes),bytes]));
const books=pdfs.map((bytes,i)=>({
 id:digest(bytes),title:i?'《青山》':'渡口 · 晨雾',author:'佚名',pages:i?1:7,cover:'',
 added:123,opened:456,favorite:!i,mode:'auto',
 pos:{page:i?1:3,para:2,offset:5,ratio:0.3,mode:'text',anchor:{fragment:'一叶扁舟停在岸边',at:4}},
 marks:[{id:'m-1',title:'书签甲',origin:'manual',page:1,para:0,offset:2,ratio:0.1,mode:'text'}],
 toc:[{title:'第一章 归来',page:1,depth:0,para:0,offset:0,auto:true},
      {title:'第二章 远行',page:1,depth:0,para:3,offset:9,manual:true}],
 ocr:{1:'本地识别的中文材料。'}
}));
const keyOf=id=>'books/'+id+'.pdf';
const noop=()=>{};
const step=192*1024;
const pack=(items=books)=>ShelfArchive.pack(items,async id=>data.get(id));
const ref=bytes=>({shuyuFile:1,id:digest(bytes),size:bytes.length,crc:crc32(bytes),
  pages:books.find(b=>b.id===digest(bytes))?.pages});

// Keep a read log so accidentally replacing slices with file.arrayBuffer()
// on a full PDF or ZIP fails even when the output would be byte-identical.
function fileOf(bytes,reads=[]){
 return {size:bytes.length,slice:(a,b)=>fileOf(bytes.subarray(a,b),reads),async arrayBuffer(){
   reads.push(bytes.length);
   assert.ok(bytes.length<=step,'本组小清单样本只需短读和分片 PDF');
   return Uint8Array.from(bytes).buffer;
 }};
}
function harness({cancel=false,fail,legacy=false}={}){
 const trace=[],tmp=new Map(),published=new Map(),callbacks=new Map(),disk=new Map(data);
 const refs=new Map([...data].map(([id,b])=>[id,ref(b)]));
 const state={tmp,trace,published,disk,refs};
 function handle({op,token,key,data:base64}){
   trace.push(op);
   if(op===fail)throw Error('模拟写入失败 '+op);
   if(op==='locate')return legacy?{}:refs.get(key);
   if(op==='zipStart'&&cancel)return {cancel:true};
   if(op==='start'||op==='zipStart'){
     assert.ok(!tmp.has(token));tmp.set(token,[]);return {};
   }
   if(op==='discard'){tmp.delete(token);return {}}
   const chunks=tmp.get(token);assert.ok(chunks,'临时文件句柄无效');
   switch(op){
     case 'append':{
       const part=Buffer.from(base64,'base64');
       assert.ok(part.length>0&&part.length<=step);chunks.push(part);break;
     }
     case 'zipBook':{
       const b=disk.get(key);
       if(!b||digest(b)!==key)throw Error('原文件 SHA-256 校验失败');
       chunks.push(b);return {size:b.length,crc:crc32(b)};
     }
     case 'zipFinish':state.output=Buffer.concat(chunks);tmp.delete(token);break;
     case 'finish':{
       const b=Buffer.concat(chunks);
       if(digest(b)!==key)throw Error('暂存文件 SHA-256 校验失败');
       return ref(b);
     }
     case 'commit':{
       const bytes=Buffer.concat(chunks);assert.equal(digest(bytes),key);
       disk.set(key,bytes);published.set(key,bytes);tmp.delete(token);break;
     }
     default:throw Error('未预期的原生操作 '+op);
   }
   return {};
 }
 const bridge={postMessage(msg){
   const callback=callbacks.get(msg.id);callbacks.delete(msg.id);
   try{callback.resolve(JSON.stringify(handle(msg)))}catch(e){callback.reject(e)}
 }};
 const ctx=vm.createContext({AbortController,DOMException,window:{webkit:{messageHandlers:{library:bridge}}},nativeCallbacks:callbacks,
   as64:b=>Buffer.from(b).toString('base64'),uid:randomUUID,clearTimeout,setTimeout,
   readStore:async(store,id)=>{assert.equal(store,'pdf');return (legacy?data:refs).get(id)},
   books,ShelfArchive,Uint8Array,TextEncoder,TextDecoder,DataView});
 vm.runInContext(library,ctx);vm.runInContext(stream,ctx);
 state.files=ctx.ShuFiles;
 state.save=(items=books,p=noop)=>ctx.ShuStream.save(items,'书架备份.zip',p);
 state.load=(bytes,p=noop)=>ctx.ShuStream.unpack(fileOf(bytes,state.reads=[]),p);
 return state;
}
async function restore(bytes,items=books){
 const h=harness(),progress=[];
 const rows=await h.load(bytes,v=>progress.push(v));
 assert.equal(h.published.size,0,'用户确认前不可写入书库');
 assert.equal(h.tmp.size,items.length);
 assert.deepEqual(structuredClone(rows.map(x=>x.book)),items);
 assert.equal(progress.at(-1),100);
 assert.deepEqual(progress,[...progress].sort((a,b)=>a-b));
 for(const {book,bytes:reference,staged} of rows){
   assert.deepEqual(structuredClone(reference),ref(data.get(book.id)));
   await h.files.commit(staged);
   assert.deepEqual(h.published.get(book.id),data.get(book.id));
 }
 assert.equal(h.tmp.size,0);
 assert.ok(h.reads.includes(step),'大于 192 KiB 的样书应分块暂存');
}
test('流式 ZIP 两书往返，完整保留中文同页目录、偏移、锚点和书签，确认前只暂存',async()=>{
 const h=harness(),progress=[];
 assert.equal(await h.save(books,p=>progress.push(p)),'ok');
 assert.equal(progress.at(-1),100);
 assert.deepEqual(progress,[...progress].sort((a,b)=>a-b));
 assert.equal(h.trace.filter(op=>op==='zipBook').length,2);
 assert.equal(h.tmp.size,0);
 await restore(h.output);
});
test('旧 JSZip STORE 包可通过流式导入，兼容只有页码的目录和旧书签',async()=>{
 const old=books.map(b=>({...b,toc:[{title:'旧版目录',page:1,depth:0}],pos:{page:1,para:0,ratio:0}}));
 await restore(await pack(old),old);
});
test('流式导出兼容原 JSZip 校验器，兼容旧 IndexedDB 字节记录，不夹带本机路径和聊天',async()=>{
 const h=harness({legacy:true});
 await h.save(books.map(b=>({...b,chat:'私密对话',filePath:'/local/original.pdf'})));
 assert.equal(h.published.size,books.length);
 const rows=await ShelfArchive.unpack(new Uint8Array(h.output));
 assert.deepEqual(rows.map(x=>x.book),books);
 for(const {book,bytes} of rows)assert.deepEqual(Buffer.from(bytes),data.get(book.id));
 const zip=await JSZip.loadAsync(h.output,{checkCRC32:true});
 const json=await zip.file('manifest.json').async('string');
 assert.deepEqual(JSON.parse(json),{format:'shuyu',version:1,books});
});
test('流式导入拒绝坏清单、重复文件名、截断、超限及不一致的文件头，拒绝前不暂存',async()=>{
 const good=Buffer.from(await pack());
 for(const kind of ['crc','duplicate','truncated','header']){
   let bytes=Buffer.from(good);
   if(kind==='crc')bytes[30+'manifest.json'.length+12]^=1;
   if(kind==='truncated')bytes=bytes.subarray(0,-1);
   if(kind==='header')bytes[8]^=1;
   if(kind==='duplicate'){
     const src=keyOf(books[0].id),dst=keyOf(books[1].id);
     const a=bytes.indexOf(dst),b=bytes.lastIndexOf(dst);
     assert.ok(a>0&&b>a);
     bytes.write(src,a);bytes.write(src,b);
   }
   const h=harness();await assert.rejects(h.load(bytes),/备份/);assert.deepEqual(h.trace,[]);
 }
 const h=harness();
 await assert.rejects(h.load({length:256*1024**2+1}),/256 MiB/);
 assert.deepEqual(h.trace,[]);
});
test('拒绝重复书籍、非法章节偏移和清单页数冲突，已暂存文件全部释放',async()=>{
 for(const change of ['duplicate','para','offset','pages']){
   const zip=await JSZip.loadAsync(await pack());
   const manifest=JSON.parse(await zip.file('manifest.json').async('string'));
   if(change==='duplicate')manifest.books[1]=manifest.books[0];
   else if(change==='pages')manifest.books[1].pages++;
   else manifest.books[1].toc[0][change]=-1;
   zip.file('manifest.json',JSON.stringify(manifest));
   const h=harness();
   await assert.rejects(h.load(await zip.generateAsync({type:'nodebuffer',compression:'STORE'})),/书籍|备份/);
   assert.equal(h.tmp.size,0);assert.equal(h.published.size,0);
   assert.equal(h.trace.filter(op=>op==='discard').length,change==='pages'?2:0);
 }
});
test('第二本书 PDF 校验失败时回收两本暂存，CRC 及 SHA-256 分别生效',async()=>{
 for(const kind of ['badCRC','badSHA']){
   const bytes=Buffer.from(await pack()),name=keyOf(books[1].id);
   const pos=bytes.indexOf(name),start=pos+name.length,end=start+pdfs[1].length;
   assert.deepEqual(bytes.subarray(start,end),pdfs[1]);
   if(kind==='badSHA')bytes[start+32]^=1;
   const crc=crc32(bytes.subarray(start,end))+(kind==='badCRC'?1:0);
   bytes.writeUInt32LE(crc>>>0,pos-30+14);bytes.writeUInt32LE(crc>>>0,bytes.lastIndexOf(name)-46+16);
   const h=harness();
   await assert.rejects(h.load(bytes),kind==='badSHA'?/SHA-256/:/备份/);
   assert.equal(h.tmp.size,0);assert.equal(h.published.size,0);
   assert.equal(h.trace.filter(op=>op==='discard').length,2);
 }
});
test('导出拒绝与实际复制结果不符的大小、CRC 或目录页数，不提交损坏的 ZIP',async()=>{
 for(const kind of ['size','crc','pages']){
   const h=harness(),items=structuredClone(books);
   if(kind==='pages')items[1].pages++;
   else h.refs.get(books[1].id)[kind]++;
   await assert.rejects(h.save(items),/备份/);
   assert.equal(h.tmp.size,0);assert.equal(h.output,undefined);
   assert.equal(h.trace.at(-1),'discard');
 }
});
test('取消保存、中途写盘失败及原件变化均不发布半个归档',async()=>{
 const cancelled=harness({cancel:true});
 assert.equal(await cancelled.save(),'cancel');assert.deepEqual(cancelled.trace,['zipStart']);
 for(const fail of ['append','zipBook','zipFinish','changed']){
   const h=harness({fail});
   if(fail==='changed')h.disk.set(books[1].id,pdfs[0]);
   await assert.rejects(h.save(),fail==='changed'?/SHA-256/:/模拟写入失败/);
   assert.equal(h.tmp.size,0);assert.equal(h.output,undefined);
   assert.equal(h.trace.at(-1),'discard');
 }
});

// Optional, independent cross-version verification against the released
// 0.3.4 source package. Pin the tested file before executing its archive code.
if(process.env.SHUYU_034_SOURCE_ZIP)test('原发行版 0.3.4 与 0.4 流式 ZIP 双向互通',async()=>{
 const srcZip=await JSZip.loadAsync(readFileSync(process.env.SHUYU_034_SOURCE_ZIP));
 const src=await srcZip.file('Shuyu/web/archive.js').async('uint8array');
 assert.equal(digest(src),'bca4dcc845021bdd8e6008c4d1c64234eeb5f9925fe82bcfffe04481e5b06905');
 const ctx=vm.createContext({JSZip,Uint8Array,TextEncoder,TextDecoder,DataView,crypto});
 vm.runInContext(new TextDecoder().decode(src),ctx);
 const old=ctx.ShelfArchive;
 // v0.3.4 supports chapter titles and PDF pages but has no intra-page chapter coordinates.
 const portable=books.map(b=>({...b,toc:b.toc.map(({para,offset,auto,...toc})=>toc)}));
 await restore(await old.pack(portable,async id=>data.get(id)),portable);
 const h=harness();await h.save();
 const restored=await old.unpack(new Uint8Array(h.output));
 assert.deepEqual(structuredClone(restored.map(row=>row.book)),portable);
 restored.forEach(({book,bytes})=>assert.deepEqual(Buffer.from(bytes),data.get(book.id)));
});
