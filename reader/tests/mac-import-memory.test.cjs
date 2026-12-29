'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const vm=require('node:vm'),fs=require('node:fs');
const a='a'.repeat(64),b='b'.repeat(64),c='c'.repeat(64);
const code=fs.readFileSync(require.resolve('../web/library.js'),'utf8');
function library(hooks={}){
 const events=[],callbacks=new Map();let seq=0;
 const bytes=1024*1024;
 const ctx={books:[a,b,c].map(id=>({id,pages:7})),uid:()=>String(++seq),nativeCallbacks:callbacks,
   setTimeout,clearTimeout,AbortController,DOMException,Uint8Array,
   readStore:async (store,id)=>{events.push('load'+id[0]);return new Uint8Array(bytes)},
   as64:buf=>{assert.ok(buf.length<=192*1024);return 'chunk'},
   window:{webkit:{messageHandlers:{library:{postMessage:body=>{
     const {id,op,key}=body;events.push(op);
     const cb=callbacks.get(id);
     const data=op==='finish'?{id:key,size:bytes,pages:7,crc:0}:op==='prepare'?{pages:7}:op==='pressure'?{busy:!!hooks.busy}:op==='locate'&&key===c?{size:bytes,crc:0}:{};
     const reject=hooks.failure?.(body);
     if(reject){setImmediate(()=>{callbacks.delete(id);cb.reject(Error(reject))});return}
     hooks[op]?.(body);
     setImmediate(()=>{callbacks.delete(id);cb.resolve(JSON.stringify(data))});
   }}}}}};
 Object.assign(ctx,hooks.env||{});vm.runInNewContext(code,ctx);
 return {f:ctx.ShuFiles,events}
}
test('old library migration never reads a second IDB original until the first copy is committed',async()=>{
 const {f,events}=library();
 await Promise.all([f.resolve(a),f.resolve(b),f.resolve(c),f.resolve(a)]);
 assert.equal(events.filter(x=>x.startsWith('load')).length,2);
 assert.equal(events.filter(x=>x==='commit').length,2);
 assert.ok(events.indexOf('loadb')>events.indexOf('commit'),events.join(' '));
});
test('cancel a legacy job during its first block without copying the other five blocks or committing',async()=>{
 const control=new AbortController();
 const {f,events}=library({append(){control.abort()}});
 await assert.rejects(f.open({id:a,pages:7},control.signal),e=>e.name==='AbortError');
 await new Promise(done=>setTimeout(done,10));
 assert.equal(events.filter(x=>x==='append').length,1);
 assert.ok(events.includes('discard')&&!events.includes('commit'));
 await f.resolve(b);assert.ok(events.includes('commit'))
});
test('an interactive reader sharing the migration keeps its original when the background job stops',async()=>{
 const control=new AbortController();
 const {f,events}=library({append(){control.abort()}});
 const other=f.open({id:a,pages:7},control.signal);
 const [ref]=await Promise.all([f.resolve(a),assert.rejects(other,e=>e.name==='AbortError')]);
 assert.equal(ref.id,a);assert.equal(events.filter(x=>x==='commit').length,1);
});
test('a PDF-only preview sends no text requests and skips unnecessary decoding',async()=>{
 const {f,events}=library();
 const doc=f.documentFor({id:a,pages:7});
 const page=await doc.getPage(2,{originalOnly:true});
 assert.equal(typeof page.drawOriginal,'function');
 assert.deepEqual(events,[]);
 await doc.destroy();
});
test('uncached bulk reads stop during pressure but one foreground page remains readable',async()=>{
 const {f,events}=library({busy:true});
 await assert.rejects(f.checkBatch(),/内存/);
 await f.documentFor({id:a,pages:7}).getPage(3);
 assert.deepEqual(events,['pressure','text']);
});
test('the decoded original has an explicit lifetime, including cancellation and draw failures',async()=>{
 for(const mode of ['ok','cancel','failure']){
   let closed=0,drawn=0,doc;
   const {f}=library({env:{from64:()=>new Uint8Array(2),Blob,createImageBitmap:async()=>{
     if(mode==='cancel')await doc.destroy();
     return {width:1345,height:1400,close(){closed++}};
   },document:{createElement:()=>({getContext:()=>({drawImage(){
     drawn++;if(mode==='failure')throw Error('failure')
   }})})}}});
   doc=f.documentFor({id:a,pages:7});
   const page=await doc.getPage(1,{originalOnly:true});
   if(mode==='ok')assert.equal((await page.drawOriginal(1345,2000000)).height,1400);
   else await assert.rejects(page.drawOriginal(1345,2000000));
   assert.equal(drawn,mode==='cancel'?0:1);
   assert.equal(closed,1)
 }
});
test('only the failed checkpoint requests a fresh full precision OCR retry',async()=>{
 const flags=[];
 const {f}=library({extract:body=>flags.push(!!body.retryOCR)});
 const doc=await f.open({id:a,pages:7},new AbortController().signal);
 await doc.extract(3);await doc.extract(3,true);await doc.extract(4);await doc.close();
 assert.deepEqual(flags,[false,true,false])
});
test('a memory stop during original preview waits for the pressure gate and retries once at smaller size',async()=>{
 for(const mode of ['restore','cancel','stuck','damaged']){
   let calls=0,observed=0,doc;
   const {f}=library({failure(body){
     if(body.op==='pressure'&&mode==='cancel')doc.destroy();
     if(body.op!=='render')return;
     if(mode==='damaged'){calls++;return '损坏文件'}
     if(!calls++)return '内存保护已暂停识别';
     assert.ok(observed&&body.width<=1000&&body.maxPixels<=1000000);
     if(mode==='stuck')return '内存保护已暂停识别';
   },pressure(){observed++},env:{from64:()=>new Uint8Array(3),Blob,createImageBitmap:async()=>({width:800,height:1000,close(){}}),
     document:{createElement:()=>({getContext:()=>({drawImage(){}})})}}});
   doc=f.documentFor({id:a,pages:7});
   const p=await doc.getPage(1,{originalOnly:true});
   if(mode==='restore')assert.equal((await p.drawOriginal(2400,3400000)).height,1000);
   else await assert.rejects(p.drawOriginal(2400,3400000));
   assert.equal(calls,['damaged','cancel'].includes(mode)?1:2);
   if(mode==='damaged')assert.equal(observed,0)
 }
});
test('元数据识别因内存中断，等待稳定后只重试一次，沿用同一临时原件',async()=>{
 for(const mode of ['stable','stuck','memory','damaged','abort']){
   const control=new AbortController(),tokens=[],hooks={busy:true,pressure(){
     if(mode==='abort')control.abort();
     if(mode!=='stuck')hooks.busy=false;
   },failure(msg){
     if(msg.op!=='finish')return;
     tokens.push(msg.token);
     if(mode==='damaged')return '文件损坏';
     if(tokens.length===1||mode==='memory')return '内存保护已暂停识别'
   },env:{setTimeout:(fn,ms)=>ms>=120000?setTimeout(fn,ms):setImmediate(fn)}};
   const {f,events}=library(hooks);
   const job=f.stage({ticket:'original',size:1024*1024},a,control.signal);
   if(mode==='stable')assert.equal((await job).info.pages,7);
   else await assert.rejects(job);
   assert.equal(events.filter(x=>x==='start').length,1);
   assert.equal(tokens.length,['stable','memory'].includes(mode)?2:1);
   assert.equal(new Set(tokens).size,1);
   assert.equal(events.includes('discard'),mode!=='stable');
   assert.equal(events.includes('pressure'),mode!=='damaged');
 }
});
test('coalesce repeated page turns and let background clients end during a pending request',async()=>{
 const control=new AbortController();
 let count=0;
 const {f,events}=library({extract:()=>control.abort(),env:{performance:{now:()=>count}}});
 for(let i=0;i<50;i++)f.reading();
 count=160;f.reading();
 assert.equal(events.filter(x=>x==='reading').length,2);
 const doc=await f.open({id:c,pages:7},control.signal);
 await assert.rejects(doc.extract(1),e=>e.name==='AbortError');
 assert.equal(events.filter(x=>x==='end').length,1);
 await doc.close();
 assert.equal(events.filter(x=>x==='end').length,1);
});
