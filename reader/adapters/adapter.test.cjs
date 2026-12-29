'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const adapter=path.join(__dirname,'adapter.cjs');
const ask={version:1,op:'ask',prompt:'样本文字甲',schema:{type:'object'}};
const status={version:1,op:'status',prompt:'',schema:{}};
function fixture(t,provider,script) {
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'书屿 适配器 '));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const cli=path.join(dir,'mock.cjs'), out=path.join(dir,provider+'.cjs');
  const credentials=path.join(dir,'credentials');
  fs.mkdirSync(credentials);
  fs.writeFileSync(path.join(credentials,'test.json'),'{}');
  fs.writeFileSync(cli,[
    "const fs=require('node:fs'), assert=require('node:assert/strict');",
    "const args=process.argv.slice(2);",
    "const input=fs.readFileSync(0,'utf8');",
    "assert(!args.join('').includes('样本文字甲'));",
    script
  ].join('\n'));
  const build=spawnSync(process.execPath,[adapter,'--create',provider,cli,out,...provider==='kimi'?[credentials]:[]],{encoding:'utf8'});
  assert.equal(build.status,0,build.stderr);
  return request=>spawnSync(process.execPath,[out],{cwd:dir,input:JSON.stringify(request),encoding:'utf8'});
}
const claude=`
  if(args[0]==='--help') console.log('--tools --safe-mode --disable-slash-commands --strict-mcp-config --no-session-persistence --permission-mode --output-format');
  else if(args[0]==='auth'){assert.deepEqual(args,['auth','status']);console.log('{"loggedIn":true}');}
  else {
    assert.equal(args[args.indexOf('--tools')+1],'');
    for(const arg of ['--safe-mode','--disable-slash-commands','--strict-mcp-config','--no-session-persistence']) assert(args.includes(arg));
    assert.equal(process.env.CLAUDE_CODE_DISABLE_ARTIFACT,'1');
    assert(input.includes('样本文字甲'));
    console.error(input);
    console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:JSON.stringify({answer:'河边',pages:[2]})}));
  }`;
test('Claude subscription adapter uses isolated flags, private stdin, JSON only and login probe', t=>{
  const invoke=fixture(t,'claude',claude);
  const probe=invoke(status);
  assert.equal(probe.status,0,probe.stderr);
  assert.equal(JSON.parse(probe.stdout).loggedIn,true);
  const reply=invoke(ask);
  assert.equal(reply.status,0,reply.stderr);
  assert.deepEqual(JSON.parse(reply.stdout),{answer:'河边',pages:[2]});
  assert.equal(reply.stderr,'');
});

const kimi=`
  const home=process.env.KIMI_CODE_HOME;
  const file=require('node:path').join(home,'config.toml');
  assert.equal(fs.readFileSync(file,'utf8'),'[tools]\\nenabled = ["Read"]\\ndisabled = ["Read"]\\n');
  if(args[0]==='--help') console.log('--stdin --output-format --prompt doctor');
  else if(args[0]==='doctor'){
    assert.equal(args[1],'config');
    if(args[2]!==file && fs.readFileSync(args[2],'utf8').includes('= false')) process.exit(1);
  }
  else {
    assert.deepEqual(args,['-p','--stdin','--output-format','stream-json']);
    assert(input.includes('样本文字甲'));
    console.log(JSON.stringify({role:'assistant',content:'{"headings":[],"joins":[3],"hide":[]}'}));
    console.log('{"type":"session.resume_hint"}');
  }`;
test('Kimi CLI uses an isolated tools profile and accepts a single final layout object',t=>{
  const invoke=fixture(t,'kimi',kimi);
  const reply=invoke({...ask,op:'layout'});
  assert.equal(reply.status,0,reply.stderr);
  assert.deepEqual(JSON.parse(reply.stdout),{headings:[],joins:[3],hide:[]});
});
test('reject stale CLI versions, injected tools and malformed responses without echoing input',t=>{
  for (const [provider,script] of [
    ['claude',"if(args[0]==='--help')console.log('--tools --output-format'); else process.exit(2)"],
    ['kimi',kimi.replace("assert(input.includes","console.log(JSON.stringify({role:'tool'}));assert(input.includes")],
    ['kimi',kimi.replace('process.exit(1)','process.exit(0)')],
    ['claude',claude.replace('pages:[2]','pages:[-1]')]
  ]) {
    const reply=fixture(t,provider,script)({...ask,op:provider==='kimi'?'layout':'ask'});
    assert.notEqual(reply.status,0);
    assert.equal(reply.stdout,'');
    assert(!reply.stderr.includes(ask.prompt));
  }
});

test('Mac creates executable adapters for a Node install outside the GUI PATH without leaking project paths',t=>{
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'bookland-nvm-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const output=path.join(dir,'mine.cjs');
  const script=`
    const realNode=process.execPath, output=process.argv[1];
    Object.defineProperty(process,'execPath',{value:'/opt/example/.nvm/versions/node/v22/bin/node'});
    process.argv=[process.execPath,${JSON.stringify(adapter)},'--create','claude',realNode,output];
    require(${JSON.stringify(adapter)});
  `;
  const created=spawnSync(process.execPath,['-e',script,output],{encoding:'utf8'});
  assert.equal(created.status,0);
  const generated=fs.readFileSync(output,'utf8');
  assert.equal(generated.split('\n')[0],'#!/opt/example/.nvm/versions/node/v22/bin/node');
  assert(!generated.includes(__dirname));
  assert(fs.statSync(output).mode & 0o100);
  const duplicate=spawnSync(process.execPath,['-e',script,output],{encoding:'utf8'});
  assert.notEqual(duplicate.status,0);
  assert.equal(fs.readFileSync(output,'utf8'),generated);
});
