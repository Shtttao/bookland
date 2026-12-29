// The Mac vault already checks SHA-256 during staging and export. Only the
// bounded manifest and ZIP directory are resident in JS, never the PDF bodies.
(()=>{
 'use strict';
 const max=256*1024**2, maxManifest=32*1024**2;
 const encode=s=>new TextEncoder().encode(s);
 const parse=data=>new TextDecoder('utf-8',{fatal:true}).decode(data);
 const check=ok=>{if(!ok)throw Error('书架备份格式不符或文件已损坏。')};
 const budget=n=>{if(n>max)throw Error('备份包超过 256 MiB。')};
 const table=Uint32Array.from({length:256},(_,n)=>{
   for(let i=0;i<8;i++)n=(n>>>1)^((n&1)?0xedb88320:0);
   return n;
 });
 function crc(data){
   let n=0xffffffff;
   for(const x of data)n=table[(n^x)&255]^(n>>>8);
   return (n^0xffffffff)>>>0;
 }
 const path=id=>'books/'+id+'.pdf';
 function header(name,size,sum,start){
   const bytes=encode(name),dir=start!==undefined;
   const buf=new Uint8Array((dir?46:30)+bytes.length),v=new DataView(buf.buffer);
   v.setUint32(0,dir?0x02014b50:0x04034b50,true);
   const offset=dir?6:4;
   if(dir){v.setUint16(4,20,true);v.setUint32(42,start,true)}
   v.setUint16(offset,10,true);
   v.setUint16(offset+8,33,true);
   v.setUint32(offset+10,sum,true);
   v.setUint32(offset+14,size,true);v.setUint32(offset+18,size,true);
   v.setUint16(offset+22,bytes.length,true);
   buf.set(bytes,dir?46:30);
   return buf
 }
 async function save(books,name,progress){
   const list=ShelfArchive.validateBooks(books);
   const meta=encode(JSON.stringify({format:'shuyu',version:1,books:list}));
   if(meta.length>maxManifest)throw Error('备份清单超过 32 MiB。');
   const token=uid(),directory=[];
   const {call,push,discard,resolve}=ShuFiles;
   if((await call('zipStart',{token,name})).cancel)return 'cancel';
   let offset=0;
   async function entry(name,size,sum,write){
     const local=header(name,size,sum);
     directory.push(header(name,size,sum,offset));
     offset+=local.length+size;budget(offset);
     await push(token,local);await write();
   }
   try{
     await entry('manifest.json',meta.length,crc(meta),()=>push(token,meta));
     for(const [i,b] of list.entries()){
       const ref=await resolve(b.id);
       check(ref.pages===b.pages&&Number.isSafeInteger(ref.size)&&ref.size>0);
       await entry(path(b.id),ref.size,ref.crc,async()=>{
         const row=await call('zipBook',{token,key:b.id});
         check(row.size===ref.size&&row.crc===ref.crc)
       });
       progress(95*(i+1)/list.length);
     }
     const total=directory.reduce((n,x)=>n+x.length,0);
     budget(offset+total+22);
     const end=new Uint8Array(total+22),v=new DataView(end.buffer,total);
     let i=0;for(const d of directory){end.set(d,i);i+=d.length}
     v.setUint32(0,0x06054b50,true);v.setUint16(8,directory.length,true);v.setUint16(10,directory.length,true);
     v.setUint32(12,total,true);v.setUint32(16,offset,true);
     await push(token,end);await call('zipFinish',{token});progress(100);return 'ok'
   }catch(e){await discard(token);throw e}
 }
 async function unpack(file,progress){
   budget(file.size);check(file.size>=22);
   const read=async(at,n)=>{check(at>=0&&at+n<=file.size);return new Uint8Array(await file.slice(at,at+n).arrayBuffer())};
   const end=new DataView((await read(file.size-22,22)).buffer);
   const count=end.getUint16(10,true),size=end.getUint32(12,true),start=end.getUint32(16,true);
   check(end.getUint32(0,true)===0x06054b50&&end.getUint32(4,true)===0&&end.getUint16(20,true)===0&&
     count===end.getUint16(8,true)&&count>=1&&count<=1001&&size<=count*120&&start+size===file.size-22);
   const buf=await read(start,size),dir=new DataView(buf.buffer);
   let at=0,local=0;
   const files=new Map();
   for(let i=0;i<count;i++){
     check(at+46<=size);
     const u16=k=>dir.getUint16(at+k,true),u32=k=>dir.getUint32(at+k,true);
     const n=u16(28),len=u32(24);
     check(u32(0)===0x02014b50&&u32(8)===0&&u32(30)===0&&u16(34)===0&&u32(38)===0&&u32(42)===local);
     check(n<=74&&at+46+n<=size&&len>0&&len===u32(20)&&local+30+n+len<=start);
     const head=await read(local,30+n);
     check(new DataView(head.buffer).getUint32(0,true)===0x04034b50);
     for(let j=0;j<26;j++)check(head[4+j]===buf[at+6+j]);
     for(let j=0;j<n;j++)check(head[30+j]===buf[at+46+j]);
     const name=parse(head.subarray(30));
     check(!files.has(name)&&(name==='manifest.json'?len<=maxManifest:/^books\/[a-f0-9]{64}\.pdf$/.test(name)));
     files.set(name,{pos:local+30+n,len,sum:u32(16)});
     local+=30+n+len;at+=46+n;
   }
   check(at===size&&local===start&&files.has('manifest.json'));
   const m=files.get('manifest.json'),meta=await read(m.pos,m.len);
   check(crc(meta)===m.sum);
   const manifest=JSON.parse(parse(meta));
   check(manifest.format==='shuyu'&&manifest.version===1);
   const list=ShelfArchive.validateBooks(manifest.books);
   check(list.length+1===count&&list.every(b=>files.has(path(b.id))));
   const pending=[];
   try{
     for(const [i,book] of list.entries()){
       const {pos,len,sum}=files.get(path(book.id));
       const staged=await ShuFiles.stage(file.slice(pos,pos+len),book.id);
       pending.push({book,bytes:staged.ref,staged});
       check(sum===staged.ref.crc&&book.pages===staged.ref.pages);
       progress(100*(i+1)/list.length)
     }
     return pending;
   }catch(e){for(const item of pending)await ShuFiles.discard(item.staged.token);throw e}
 }
 globalThis.ShuStream=Object.freeze({save,unpack});
})();
