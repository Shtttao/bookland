const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
function reader(root){
 const ctx=vm.createContext({console});
 for(const name of ['text','chapters','conversion']){
   const src=fs.readFileSync(root+'/web/'+name+'.js','utf8');
   vm.runInContext(src.replace('ShuLayout=Object.freeze({','ShuLayout=Object.freeze({format,'),ctx);
 }
 function page(text,layout,number=1){
   const blocks=ctx.PageText.readingLines(text,layout);
   const row={number,blocks,lines:true};
   return JSON.parse(JSON.stringify(ctx.ShuLayout.format(row,{pages:{},headers:[],headings:[],joins:[]})));
 }
 return {page,C:ctx.ShuChapters,P:ctx.PageText}
}
const {page,C,P}=reader(__dirname+'/..');
const row=(s,x,y,w=s.length*15)=>[s,[x/600,y/800,w/600,15/800]];
const read=lines=>page(lines.map(x=>x[0]).join('\n'),lines.map(x=>x[1]));
const texts=lines=>read(lines).map(p=>p.text);
test('相邻行混入迟到的字、倒序碎片和标点，恢复原序和二字缩进',()=>{
 assert.deepEqual(texts([row('等雨小一',106,80),row('些，我们就',166,80),row('。',76,105),row('发',256,81),row('出',241,79),
 row('“走吧。”',106,145),row('“等等。”',106,185)]),['等雨小一些，我们就出发。','“走吧。”','“等等。”'])
});
test('满行句号后仍在同段，独立对白、章名、短尾和无句号新段分开',()=>{
 assert.deepEqual(texts([row('第一章 雨',190,20),row('雨停了。',106,72),row('他走到桥上',76,96),row('等等',106,134),row('“谁？”',106,172),
   row('“小云。”',106,210)]),['第一章 雨','雨停了。他走到桥上','等等','“谁？”','“小云。”']);
 assert.equal(P.chapter('第二章里提到的那个人，后来怎样了？'),false);
});
test('坐标不足时保留明确换段，接上半句、冒号内的对白和短尾，不编字',()=>{
 const s='他从码头望向远处的\n山。\n\n　　“到家了？”\n　　“快了。”\n小宋抬头说：\n“就快到了。”';
 assert.deepEqual(page(s,[[0,0,0,1]]).map(p=>p.text),['他从码头望向远处的山。','“到家了？”','“快了。”','小宋抬头说：“就快到了。”']);
});
test('跨原页的标点、短尾和四页阅读窗口准确续接，不跨章节，位置可逆',async()=>{
 const data=[null,...['“你先走，','我这就','来。”','他望着雨中','那座桥。','风停了。'].map(s=>page(s))];
 const b={pages:6,toc:[{page:6,title:'下一章'}]},read=async n=>data[n];
 const w=await C.windowFor(b,{page:1},data[1],read);
 assert.deepEqual(Array.from(w.parts,p=>p.text),['“你先走，我这就来。”']);
 const r={chapterWindow:w,parts:w.parts},pos={page:3,para:0,offset:1};
 assert.equal(C.source(r,C.local(r,pos)).offset,1);
 assert.deepEqual(Array.from((await C.windowFor(b,w.after,data[w.after.page],read)).parts,x=>x.text),['他望着雨中那座桥。']);
 assert.ok(!(await C.windowFor(b,{page:6},data[6],read)).parts[0].continued);
});
test('600 种确定性换行、延迟碎片、字号和坐标抖动，逐字逐段对照',()=>{
 let seed=601;
 const pick=n=>(seed=seed*16807%2147483647)%n;
 const expected=['海面泛着一点白光。风一吹，岸上的几盏灯就晃了一下。','“等等，我的伞还在那边！”','“哪一把？”','“蓝的。”','他点了点头，转身向那条狭窄的小巷里跑去。'];
 for(let round=0;round<600;round++){
   const em=11+pick(7),width=9+pick(13),rows=[];let top=18;
   for(let para of expected){
     let indent=2;
     while(para){
       const t=para.slice(0,width-indent),k=1+pick(t.length);
       const unit=(s,offset)=>[s,[(68+(indent+offset)*em)/600,(top+pick(3)-1)/800,s.length*em/600,em/800]];
       const parts=[unit(t.slice(0,k),0)];
       if(k<t.length)parts.push(unit(t.slice(k),k));
       if(pick(2))parts.reverse();
       rows.push(parts);top+=em*1.6;indent=0;para=para.slice(t.length);
     }
     top+=pick(2)*em;
   }
   const lines=rows.flat();
   for(let i=0;i<lines.length-1;i++)if(pick(4)===0&&Math.abs(lines[i][1][1]-lines[i+1][1][1])<.004&&i+2<lines.length){
     lines.splice(i+2,0,...lines.splice(i+1,1));i+=2
   }
   assert.deepEqual(texts(lines),expected,'round '+round)
 }
});
test('仅入库、抢先阅读与后台完稿使用同一断句，未准备好时不依赖全书数据库',()=>{
 const rows=[row('“怎么还在',106,22),row('等？”',76,46),row('“我等人。”',106,83)];
 const ctx=vm.createContext({});
 for(const name of ['text','conversion'])vm.runInContext(fs.readFileSync(__dirname+'/../web/'+name+'.js','utf8'),ctx);
 assert.deepEqual(JSON.parse(JSON.stringify(ctx.ShuLayout.preview(rows.map(r=>r[0]).join('\n'),rows.map(r=>r[1]),1))),read(rows));
});
test('同名自动目录随新版段号更新，人工目录与重复同名小节不动',()=>{
 const match={title:'第一章 起航',page:2,para:1,auto:true};
 const manual={title:'回来找这里',page:2,para:6,manual:true};
 const items=C.merge([{...match,para:3},manual],[match]);
 assert.deepEqual(Array.from(items,x=>x.para),[1,6]);
 const duplicate={...match,para:4};
 assert.equal(C.merge([match,duplicate],[match,duplicate]).length,2);
});
test('原生已按列排序时不跨过窄栏距重新混排',()=>{
 const parts=page('甲甲甲甲\n乙乙乙乙\n丙丙丙丙\n丁丁丁丁',[[.1,.1,.32,.08],[.1,.21,.32,.08],[.5,.1,.32,.08],[.5,.21,.32,.08]]);
 assert.equal(parts.map(x=>x.text).join(''),'甲甲甲甲乙乙乙乙丙丙丙丙丁丁丁丁')
});
test('无缩进规律时保留两个已经句号收尾的等宽段落',()=>{
 const parts=page('门口的人站了起来。\n桌边的人坐了下去。',[[.1,.1,.6,.05],[.1,.17,.6,.05]]);
 assert.equal(parts.length,2);
});
test('自动升级只替换旧本机版，保留旧 Codex 排版、手动暂停与仅入库选择',async()=>{
 const starts=[];
 const ctx=vm.createContext({ShuFiles:{},actions:{},window:{webkit:{messageHandlers:{ai:{}}}},
   prefs:{},books:[],$:()=>({}),ShuLayout:{init:async()=>{},status:b=>b,start:(b,remote)=>starts.push([b.name,remote])}});
 vm.runInContext(fs.readFileSync(__dirname+'/../web/plugins.js','utf8'),ctx);
 await ctx.ShuAI.init([]);
 for(const b of [{name:'local'},{name:'paid',ai:true},{name:'only',shelfOnly:true},{name:'manual',state:'paused'},{name:'current',engine:7}]){
   await ctx.ShuAI.prepare({engine:6,state:'done',...b})
 }
 assert.deepEqual(starts,[['local',false]])
});
test('先读到下一行开头、后收到上一整行，仍按纸面顺序还原同栏正文',()=>{
 const lines=[row('水',76,124),row('小船缓缓驶过那片，',106,100),row('面平静的浅滩。',91,124),
   row('浪。',76,210),row('岸边忽然卷起一阵，',106,162),row('透着阳光的银色的',76,186)];
 assert.deepEqual(texts(lines),['小船缓缓驶过那片，水面平静的浅滩。','岸边忽然卷起一阵，透着阳光的银色的浪。'])
});
test('同基线开引号和迟到字符相隔超过五个碎块也能归位',()=>{
 const lines=[row('“',106,100),...Array.from('一路顺风！', (c,i)=>row(c,76+i*15,124)),row('慢一点，',121,100),row('”',151,124)];
 assert.deepEqual(texts(lines),['“慢一点，一路顺风！”'])
});
test('单栏整行被提到数段之前，短句与居中的小标题也应按纸面顺序读',()=>{
 const a=[row('到了。',76,360),row('天还没亮。',106,20),row('风吹过码头。',106,60),row('候船',265,108,42),
    row('他从车站出发。',106,158),row('她回头看。',106,200),row('远处的灯亮起来了。',106,240),
    row('他抬起手。',106,290),row('想起家人盼了很久的信终于',106,336)];
 assert.deepEqual(texts(a),['天还没亮。','风吹过码头。','候船','他从车站出发。','她回头看。','远处的灯亮起来了。','他抬起手。','想起家人盼了很久的信终于到了。'])
});
test('正文字尾的纪年括号和数词不误作新列表，分项编号单独成段',()=>{
 const a=[row('事情发生在第三年',106,25),row('（1543）春天。',76,49),row('他看过卷十和卷',106,88),row('十一、卷十二。',76,112),row('（1）第一项',106,152),row('（2）第二项',106,192)];
 assert.deepEqual(texts(a),['事情发生在第三年（1543）春天。','他看过卷十和卷十一、卷十二。','（1）第一项','（2）第二项']);
 assert.ok(P.connects({text:'次年'},{text:'（1541）六月。'}));
});
test('人物档案与规整分行的诗歌保留行界，日期和后面的说明留在同一项',()=>{
 const profile=['姓名：林冬','别名：小冬','故乡：临海','职业：船工'];
 assert.deepEqual(texts(profile.map((t,i)=>row(t,105,60+40*i))),profile);
 const verse=['月落在篷上','灯火还未眠','晚风知我意','送我过长川'];
 assert.deepEqual(texts(verse.map((t,i)=>row(t,106,24+40*i))),verse);
 assert.deepEqual(texts([row('1831—1833',107,60,90),row('出海',210,60),row('1834—1836',107,102,90),row('回乡',210,102)]),['1831—1833 出海','1834—1836 回乡'])
});
test('落款、两行尾页、段内列举和年份后缀保持纸面顺序',()=>{
 assert.deepEqual(texts([row('家。',76,49),row('他从车站沿着河堤往南走了两里才到',106,25)]),['他从车站沿着河堤往南走了两里才到家。']);
 assert.deepEqual(texts([row('山边的夜。',106,26),row('下段。',106,142),row('——笔记',420,68)]),['山边的夜。','——笔记','下段。']);
 assert.deepEqual(texts([row('有两条路，一、先过河。',106,21),row('二、绕山。',76,45),
  row('一年后',106,85),row('（1902），他回来了。',76,109)]),['有两条路，一、先过河。二、绕山。','一年后（1902），他回来了。'])
});
test('清理中文行内密集排版空格，保留英文和正常的分隔空格',()=>{
 const a=[row('远 处 的 小 船 ， 在 风 里 轻 轻 摇 晃 。',106,60,242),row('译者 林一  编者 王二',106,100,168),row('A letter from home.',106,140)];
 assert.deepEqual(texts(a),['远处的小船，在风里轻轻摇晃。','译者 林一  编者 王二','A letter from home.']);
});
test('居中加大的单字小标题不与相邻正文合并',()=>{
 const lines=[row('他终于等到了那一天。',106,84),row('窗外的花全开了。',106,124),['春',[.48,.22,.04,.028]],row('风从窗外吹了进来。',106,240),row('小河又涨水了。',106,280)];
 assert.equal(read(lines)[2].heading,true)
});
