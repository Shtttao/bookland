'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
require('../web/text.js');
require('../web/chapters.js');
require('../web/pager.js');
const C=ShuChapters;
const pos=(page,para=0,offset=0)=>({page,para,offset});
const line=(str,x,y)=>({str,transform:[12,0,0,12,x,y],height:12,width:60});
const parts=(...texts)=>texts.map(text=>({text,heading:PageText.chapter(text)}));
test('识别同页多章、后六段以外及带空格的标题，保留人工目录和 PDF 大纲',()=>{
 const pages=[parts('第一章 开始','正文。','第二章 远行'),parts(...Array(6).fill('上章正文。'),'第三章 归来'),parts('第 四 章 余声')];
 const candidates=pages.flatMap((p,i)=>C.discover(i+1,p));
 const titles=['第一章 开始','第二章 远行','第三章 归来','第 四 章 余声'];
 assert.deepEqual(candidates.map(t=>t.title),titles);
 assert.deepEqual(candidates.map(t=>[t.page,t.para]),[[1,0],[1,2],[2,6],[3,0]]);
 const manual={title:'手写标题',page:1,manual:true,depth:0};
 const outline={title:'第 四 章 余声',page:3,depth:2};
 const merged=C.merge([manual,outline],candidates);
 assert.equal(merged[0],manual);assert.equal(merged[3],outline);
 assert.deepEqual(merged.map(t=>t.title),['手写标题',...titles.slice(1)]);
 assert.deepEqual(C.merge(merged,candidates),merged);
 assert.equal(C.current(merged,pos(1,1)),manual);
 assert.equal(C.current(merged,pos(1,2)),merged[1]);
 assert.deepEqual(C.discover(5,parts('第九章 尾声……49','第一章讲的是初次见面。','第七次见面')),[]);
});
test('重复双栏行先读左栏再读右栏，跨栏标题和单行标签保持原序',()=>{
 const data=[line('第一章 起点',20,740),line('左栏第一行',20,700),line('右栏第一行',300,700),
  line('左栏第二行',20,680),line('右栏第二行',300,680),line('小结。',20,640)];
 assert.equal(PageText.blocks(data).map(x=>x.text).join(''),'第一章 起点左栏第一行左栏第二行右栏第一行右栏第二行小结。');
 assert.equal(PageText.blocks([line('说明',20,700),line('本机操作',240,700)])[0].text,'说明 本机操作');
});
test('章节窗口能在同一原页截取中间段落，跨页混排后源页与字符偏移可逆',async()=>{
 const pages=[null,parts('卷首语','第一章 候船','风经过傍晚的海面来到'),parts('东岸。','他们停下脚步。','第二章 船上','船开了。')];
 const book={pages:2,toc:[{...pos(1,1),title:'第一章'},{...pos(2,2),title:'第二章'}]};
 const read=async n=>pages[n];
 const first=await C.windowFor(book,pos(2),pages[2],read);
 assert.deepEqual(first.parts.map(x=>x.text),['第一章 候船','风经过傍晚的海面来到东岸。','他们停下脚步。']);
 const r={chapterWindow:first,parts:first.parts,book};
 assert.equal(C.pageParts(r,2),pages[2]);assert.equal(C.pageParts(r,3),null);
 for(const [page,para] of [[1,1],[1,2],[2,0],[2,1]]){
   for(let offset=0;offset<pages[page][para].text.length;offset++){
     const local=C.local(r,pos(page,para,offset)),actual=C.source(r,local);
     assert.deepEqual([actual.page,actual.para,actual.offset],[page,para,offset]);
   }
 }
 const local=C.local(r,pos(2,0,0));
 assert.deepEqual(C.source(r,pos(2,local.para,local.offset),true),pos(1,2,pages[1][2].text.length));
 assert.equal(first.before.para,0);assert.equal(first.after.para,2);
 const second=await C.windowFor(book,first.after,pages[2],read);
 assert.equal(second.parts[0].text,'第二章 船上');
 assert.equal(second.after,null);assert.equal(second.before.para,1);
});
test('同一段内的人工章节保留边界两侧全部字符',async()=>{
 const sections=parts('abcdefghi');
 const book={pages:1,toc:[{...pos(1,0,3),title:'中'},{...pos(1,0,6),title:'末'}]};
 const read=async()=>sections;
 const first=await C.windowFor(book,pos(1),sections,read);
 const mid=await C.windowFor(book,first.after,sections,read);
 const last=await C.windowFor(book,mid.after,sections,read);
 assert.deepEqual([first,mid,last].map(w=>w.parts[0].text),['abc','def','ghi']);
 assert.equal(last.before.offset,5);assert.equal(mid.before.offset,2);
 assert.equal(last.after,null);assert.equal(first.before,null);
});
test('大章节只读固定窗口，缺页和过大页均保留独立回退入口',async()=>{
 const book={pages:2000,toc:[{page:1,title:'始'}]};
 const content=parts('孤岛。'),seen=[];
 const read=async n=>{seen.push(n);return content};
 const w=await C.windowFor(book,pos(1002),content,read);
 assert.equal(w.pages.size,4);
 // The two one-page probes only decide continuity. Neither remains in w.
 assert.deepEqual(seen.sort((a,b)=>a-b),[1000,1001,1003,1004,1005]);
 assert.equal(w.before.page,1000);assert.equal(w.after.page,1005);
 const barrier=async n=>n===2?null:n===4?parts('大'.repeat(8001)):content;
 const center=await C.windowFor(book,pos(3),content,barrier);
 assert.equal(center.pages.size,1);assert.equal(center.before.page,2);assert.equal(center.after.page,4);
 const large=await C.windowFor(book,pos(4),await barrier(4),read);
 assert.equal(large.pages.size,1);assert.equal(large.parts[0].text.length,8001);
 const plain=await C.windowFor({...book,toc:[]},pos(1),content,read);
 assert.equal(plain.pages.size,4);assert.equal(plain.after.page,5);
});

test('同页双大纲补足段号，保留跨章重名小节，不覆盖人工标题',()=>{
 const original=[{title:'第一章 开始',page:1,depth:0},{title:'第二章 远行',page:1,depth:0}];
 const candidates=[...C.discover(1,parts('第一章 开始','第一节','正文。','第二章 远行')),...C.discover(2,parts('第一节','另一段。'))];
 const result=C.merge(original,candidates);
 assert.deepEqual(result.map(t=>[t.page,t.para||0,t.title]),[[1,0,'第一章 开始'],[1,1,'第一节'],[1,3,'第二章 远行'],[2,0,'第一节']]);
 assert.deepEqual(C.merge(result,candidates),result);
 assert.equal(original[1].para,undefined);
});
test('300 组固定种子随机章界，正读反读均与原文逐字相同',async()=>{
 let seed=7;
 const random=n=>((seed=seed*16807%2147483647)%n);
 const join=parts=>parts.map(item=>item.text).join('');
 for(let round=0;round<300;round++){
   const pages=1+random(40),toc=[],book={pages,toc},source=[null];
   for(let page=1;page<=pages;page++){
     const blocks=source[page]=[],size=1+random(9);
     for(let para=0;para<size;para++){
       const text='海岛'+page+'的故事第'+para+'句。';
       if(random(8)===0)toc.push({page,para,offset:random(text.length),title:'章'+page+'/'+para});
       blocks.push({text});
     }
   }
   const read=async n=>source[n],windows=[];
   let cursor=pos(1);
   while(cursor){
     const window=await C.windowFor(book,cursor,source[cursor.page],read);
     windows.push(window);cursor=window.after;
     assert.ok(windows.length<=pages+toc.length,'翻屏不应进入循环');
   }
   assert.equal(windows.map(w=>join(w.parts)).join(''),join(source.slice(1).flat()));
   cursor=windows.at(-1).before;
   for(let i=windows.length-2;i>=0;i--){
     const blocks=source[cursor.page];
     if(cursor.previousTail)cursor={...cursor,para:blocks.length-1,offset:blocks.at(-1).text.length-1};
     const previous=await C.windowFor(book,cursor,blocks,read);
     assert.equal(join(previous.parts),join(windows[i].parts));
     cursor=previous.before;
   }
   assert.equal(cursor,null);
 }
});
test('印刷目录只作证据，无编号标题锚定到真实正文，不采信错开的印刷页号',()=>{
 const list=parts('目 录','回到山下……1','夜航····17');
 const known=new Set(C.printed(list));
 assert.equal(known.size,2);
 assert.deepEqual(C.discover(2,list,known),[]);
 assert.deepEqual(C.discover(6,parts('正文。','回到山下','新的故事。'),known).map(t=>[t.page,t.para]),[[6,1]]);
 assert.equal(C.discover(22,parts('夜航'),known)[0].title,'夜航');
});
test('页眉紧邻大纲标题时随本章保留，前章的真实段落不随标题移动',()=>{
 const title='河岸两旁',known=new Set([C.key(title)]);
 const [h]=C.discover(8,parts('旅行笔记 | 07 | 山路',title,'到了岸边。'),known);
 assert.equal(h.para,0);
 const [body]=C.discover(9,parts('旧章收尾。',title),known);
 assert.equal(body.para,1);
 assert.deepEqual(C.merge([{page:8,title,depth:0}],[h]),[{page:8,title,depth:0}]);
});
test('章首编号加斜线的小标题留在本章，不串入前一章末屏，旧书非手动大纲随之修正',async()=>{
 const pages=[null,parts('第一章','上一章最后一句。'),parts('03 / 备份与恢复','用一个 ZIP 搬走整套书架','小心保存原件。'),parts('04 / 技术设计','第三章','下一章的正文。')];
 const title=pages[2][1].text;
 const candidates=pages.slice(1).flatMap((a,i)=>C.discover(i+1,a,new Set([C.key(title)])));
 const toc=C.merge([{page:2,title,depth:0,para:1,offset:0}],candidates);
 assert.deepEqual(toc.map(t=>[t.page,t.para]),[[1,0],[2,0],[3,0]]);
 const w=await C.windowFor({pages:3,toc},pos(2),pages[2],async n=>pages[n]);
 assert.deepEqual(w.parts.map(x=>x.text),pages[2].map(x=>x.text));
 assert.equal(C.discover(5,parts('3 / 4','第三章'))[0].para,1);
});
test('跨窗借入下一页的续段，返回、跳到续文和翻到下一段使用同一个切点',async()=>{
 const data=[null,...[['前篇。'],['进门。'],['他仔细摸了摸口袋，'],['才知道钥匙不见了。','“我帮你找。”'],['天黑了。']].map(texts=>parts(...texts).map(p=>({...p,reflow:true})))];
 const book={pages:5,toc:[]},window=t=>C.windowFor(book,t,data[t.page],async n=>data[n]);
 const w=await window(pos(1));
 assert.equal(w.parts.at(-1).text,'他仔细摸了摸口袋，才知道钥匙不见了。');
 assert.equal(w.after.page,4);assert.equal(w.after.para,1);
 const b=await window(w.after);
 assert.equal(b.parts[0].text,'“我帮你找。”');
 assert.deepEqual((await window(b.before)).parts,w.parts);
 assert.deepEqual((await window(pos(4,0,3))).parts,w.parts);
 const r={parts:w.parts,chapterWindow:w};
 assert.deepEqual(C.source(r,C.local(r,pos(4,0,3))),{...pos(4,0,3),ratio:3/data[4][0].text.length});
});
test('接续英文留空格，超长段不重新缩进，失效章界不会重复上一页',async()=>{
 const a=['He crossed the','bridge.','甲'.repeat(1000),'乙'.repeat(800),'下一章。'];
 const data=[null,...a.map(t=>parts(t))];
 const book={pages:5,toc:[{...pos(4,1),manual:true}]};
 const w=await C.windowFor(book,pos(1),data[1],async n=>data[n]);
 assert.equal(w.parts[0].text,'He crossed the bridge.');
 assert.equal(w.map[0][1].at,'He crossed the '.length);
 assert.equal(w.parts.at(-1).text,a[2]+a[3]);
 assert.deepEqual(w.map.at(-1).map(s=>s.page),[3,4]);
 assert.equal(w.after.page,5)
});
test('400 种分窗、跨页续段和页内章界，双向翻阅与每一处续段的原文位置一致',async()=>{
 let seed=412;
 const rnd=n=>(seed=seed*16807%2147483647)%n;
 for(let k=0;k<400;k++){
  const book={pages:5+rnd(13),toc:[]},data=[null];
  for(let page=1;page<=book.pages;page++){
   const list=parts(...Array.from({length:1+rnd(5)},(_,i)=>'字'+page+'段'+i+['，','。','中'][rnd(3)]));
   list[0].reflow=true;data.push(list);
   if(rnd(4)===0)book.toc.push(pos(page,rnd(list.length),rnd(3)))
  }
  async function window(p){
   const page=data[p.page];
   if(p.previousTail)p=pos(p.page,page.length-1,page.at(-1).text.length-1);
   return C.windowFor(book,p,page,async n=>data[n])
  }
  let t=pos(1);const all=[];
  while(t){
   const w=await window(t);
   assert.ok(w&&w.pages.size<=5&&(!w.after||C.compare(w.after,t)>0));
   if(w.pages.size===5){
    const last=Math.max(...w.pages.keys());
    assert.ok(w.map.some(row=>row.some(s=>s.page===last-1)&&row.some(s=>s.page===last)));
   }
   all.push(w);t=w.after;
   for(const spans of w.map)for(const s of spans){
    const p=pos(s.page,s.para,s.from),r={chapterWindow:w,parts:w.parts};
    const a=C.source(r,C.local(r,p));
    assert.equal(C.compare(a,p),0);
   }
  }
  const join=xs=>xs.map(x=>x.text).join('');
  assert.equal(join(all.flatMap(w=>w.parts)),join(data.slice(1).flat()));
  for(let i=all.length-1;i>0;i--)assert.equal(join((await window(all[i].before)).parts),join(all[i-1].parts));
 }
});
test('一页被上窗借用后，继续检查紧随的分句和跨页闭引号，直接跳转与反向映射一致', async()=>{
 const raw=['序。','开始了。','他说：“我们','今晚出发，回来','就可以吃饭了。','”饭还没凉。','下一段。'];
 const data=[null,...raw.map(t=>[{text:t,reflow:true}])];
 const book={pages:7,toc:[]}, read=async n=>data[n];
 const window=t=>C.windowFor(book,t,data[t.page],read);
 const a=await window(pos(1)),b=await window(a.after);
 assert.equal(a.parts.at(-1).text,'他说：“我们今晚出发，');
 assert.equal(b.parts[0].text,'回来就可以吃饭了。”饭还没凉。');
 assert.deepEqual((await window(pos(4,0,4))).parts,a.parts);
 assert.deepEqual((await window(pos(4,0,5))).parts,b.parts);
 assert.deepEqual((await window(b.before)).parts,a.parts);
 assert.ok(b.parts[0].continued);
});
test('窗口边缘的小数点、英文引号和省略号不会形成孤段，长段技术切片合并为同一个显示段',async()=>{
 const data=[null,...['前言。','开门。','值为3.','14，接着说……','”好了。','结束。'].map(t=>[{text:t,reflow:true}])];
 const book={pages:6,toc:[]},read=async n=>data[n];
 const w=await C.windowFor(book,pos(1),data[1],read);
 assert.ok(w.parts.at(-1).text.endsWith('3.14，'));
 const long=[{text:'甲'.repeat(1300)+'他看见了',reflow:true},{text:'那棵树，向前走。',continued:true}];
 const one=await C.windowFor({pages:1,toc:[]},pos(1),long,async()=>null);
 assert.equal(one.parts.length,1);
 assert.deepEqual(one.map[0].map(s=>s.para),[0,1]);
});
test('连续两页无分句终点时，只借必要的下一页，正反向和直接跳转指向同一处',async()=>{
 const data=[null,...['前一段。','门外传来声音。','他回头','从窗户','看过去。','楼下静悄悄的。','后来。']
  .map(text=>[{text,reflow:true}])];
 const book={pages:7,toc:[]},read=async n=>data[n];
 const view=t=>C.windowFor(book,t,data[t.page],read);
 const first=await view(pos(1));
 assert.equal(first.parts.at(-1).text,'他回头从窗户看过去。');
 assert.equal(first.after.page,6);
 const second=await view(first.after);
 assert.equal(second.parts[0].text,'楼下静悄悄的。');
 assert.deepEqual((await view(pos(second.before.page,0,3))).map,first.map);
 for(const w of [first,second])for(const spans of w.map)for(const s of spans){
   const r={chapterWindow:w,parts:w.parts};
   for(const offset of [s.from,s.from+s.length-1]){
     const p=pos(s.page,s.para,offset);
     assert.deepEqual((await view(p)).map,w.map);
     assert.equal(C.compare(p,C.source(r,C.local(r,p))),0);
   }
 }
});
test('页中章界、标题和明确缩进阻止跨窗串章，旧段落与内容不被改写',async()=>{
 const data=[null,...['甲。','乙。','丙','丁','戊己庚','辛','壬','癸']
   .map(text=>[{text,reflow:true}])];
 data[6][0].heading=true;
 data[8][0].indent=true;
 const saved=JSON.stringify(data), book={pages:8,toc:[pos(5,0,1)]};
 const view=t=>C.windowFor(book,t,data[t.page],async n=>data[n]);
 const a=await view(pos(1)),b=await view(a.after),c=await view(b.after);
 assert.deepEqual(a.parts.map(x=>x.text),['甲。','乙。','丙丁戊']);
 assert.deepEqual(b.parts.map(x=>x.text),['己庚','辛','壬']);
 assert.equal(c.parts[0].text,'癸');
 assert.equal(c.parts[0].continued,undefined);
 assert.deepEqual((await view(b.before)).map,a.map);
 assert.equal(JSON.stringify(data),saved);
});
