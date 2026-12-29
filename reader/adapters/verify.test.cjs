'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const {check, verify, requests}=require('./verify.cjs');
const demo=path.join(__dirname,'example.cjs');

function script(t,text){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'书友 验收 '));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'example.cjs');
  fs.writeFileSync(file,'#!'+process.execPath+'\n'+text,{mode:0o700});
  return file;
}
test('demo is an executable and the three operations use the Mac JSON protocol',async t=>{
  fs.accessSync(demo,fs.constants.X_OK);
  const copy=script(t,fs.readFileSync(demo,'utf8').split('\n').slice(1).join('\n'));
  assert.deepEqual(await verify(copy),['status','ask','layout']);
  const r=spawnSync(process.execPath,[demo],{input:JSON.stringify({...requests.ask,version:19}),encoding:'utf8'});
  assert.notEqual(r.status,0);assert.equal(r.stdout,'');
  assert(!r.stderr.includes(requests.ask.prompt));
});
test('verifier rejects extra or missing fields, invalid types, false login, unsafe page and block claims',()=>{
  for(const [op,response] of [
    ['status',{installed:true,loggedIn:false,version:'v'}],
    ['status',{installed:'yes',loggedIn:true,version:'v'}],
    ['status',{installed:true,loggedIn:true,version:'字'.repeat(44)}],
    ['ask',{answer:'',pages:[7]}],
    ['ask',{answer:'x'.repeat(16001),pages:[7]}],
    ['ask',{answer:'x',pages:[7],extra:'!' }],
    ['ask',{answer:'x',pages:[100]}],
    ['ask',{answer:'x',pages:[7,7]}],
    ['ask',{answer:'x',pages:['7']}],
    ['layout',{headings:[20],joins:[20],hide:[]}],
    ['layout',{headings:[21],joins:[],hide:[22]}],
    ['layout',{headings:[200],joins:[],hide:[]}],
    ['layout',{headings:[],joins:[20],hide:[]}],
    ['layout',{headings:[],joins:[]}]
  ])assert.throws(()=>check(op,response),op);
  check('ask',{answer:'演示',pages:[7]});
  check('layout',{headings:[20],joins:[22],hide:[]});
});
test('isolated workspace, no options, no inherited secrets, no output leakage',async t=>{
  const adapter=script(t,`
    const fs=require('node:fs'),p=JSON.parse(fs.readFileSync(0));
    if(process.argv.length!==2||process.env.BOOKLAND_TEST||process.env.HOME!==process.cwd())process.exit(1);
    if(p.op==='status')console.log(JSON.stringify({installed:true,loggedIn:true,version:'demo'}));
    else {console.error(p.prompt);console.log('PRIVATE');}
  `);
  process.env.BOOKLAND_TEST='sensitive';
  try {await assert.rejects(verify(adapter),e=>e.message.includes('ask') && !e.message.includes('PRIVATE') && !e.message.includes('输入资料'));}
  finally {delete process.env.BOOKLAND_TEST;}
});
test('reject invalid UTF-8, chatter, excessive output, subprocess failures and timeouts',async t=>{
  for(const [text,reason] of [
    ["process.stdout.write(Buffer.from([255,123,125]))",/UTF-8/],
    ["console.log('{}\\n{}')",/JSON/],
    ["console.log('x'.repeat(132000))",/128/],
    ["process.exit(9)",/退出/],
    ["setInterval(()=>{},100)",/超时/]
  ])await assert.rejects(verify(script(t,text),{timeout:text.startsWith('setInterval')?400:4000}),reason);
});
