#!/usr/bin/env node
'use strict';
// Run --create once to make an independent copy outside the source tree.
// The reader invokes the copy without arguments; book content only enters via stdin.
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const config=null; // Replaced only in the user-created copy.
function check(ok) { if (!ok) throw Error('Invalid adapter configuration or response'); }

function configure([action,provider,cli,output,credentials,...extra]) {
  check(action==='--create' && extra.length===0 && ['claude','kimi'].includes(provider));
  check(path.isAbsolute(cli) && fs.statSync(cli).isFile() && !/\.(cmd|bat|ps1)$/i.test(cli));
  check(path.isAbsolute(output) && output.endsWith('.cjs'));
  check(provider==='kimi' ? path.isAbsolute(credentials) && fs.statSync(credentials).isDirectory()
                          : credentials===undefined);
  const data=JSON.stringify({provider,cli,credentials});
  let source=fs.readFileSync(__filename,'utf8')
    .replace('const config=null;',()=> 'const config='+data+';');
  // Apps opened from Finder don't inherit shell setup such as nvm. Prefer
  // the stable Homebrew symlink when it resolves to the same interpreter.
  const node=process.execPath;
  if (process.platform!=='win32') {
    const found=['/opt/homebrew/bin/node','/usr/local/bin/node','/usr/bin/node'].find(fs.existsSync);
    if (!found || fs.realpathSync(found)!==node) {
      check(path.isAbsolute(node) && !/\s/.test(node) && Buffer.byteLength(node)<=250);
      source=source.replace(/^#!.*/,()=>'#!'+node);
    }
  }
  fs.writeFileSync(output,source,{flag:'wx',mode:0o700});
}
function input() {
  const buf=Buffer.alloc(512*1024);
  let at=0;
  while (at<buf.length) {
    const n=fs.readSync(0,buf,at,buf.length-at,null);
    if (!n) break;
    at+=n;
  }
  check(at>0 && at<buf.length);
  const r=JSON.parse(buf.toString('utf8',0,at));
  check(r.version===1 && ['status','ask','layout'].includes(r.op));
  if (r.op==='status') return {op:'status',text:''};
  check(typeof r.prompt==='string' && r.prompt.trim() && r.schema?.type==='object');
  return {op:r.op,text:'只返回符合此结构的 JSON 对象，无代码围栏。\n'+JSON.stringify(r.schema)+'\n'+r.prompt+'\n'};
}
function validate(raw,op) {
  const v=JSON.parse(raw);
  const ids=x=>Array.isArray(x) && x.every(Number.isSafeInteger);
  if (op==='ask') {
    check(Object.keys(v).length===2 && typeof v.answer==='string' && v.answer.trim() &&
          v.answer.length<=16000 && ids(v.pages) && v.pages.every(n=>n>0));
  } else {
    check(Object.keys(v).length===3 && ids(v.headings) && ids(v.joins) && ids(v.hide));
    const all=[...v.headings,...v.joins,...v.hide];
    check(all.every(n=>n>=0) && new Set(all).size===all.length);
  }
  // The native client additionally checks page/paragraph IDs against its source set.
  check(Buffer.byteLength(JSON.stringify(v))<=128*1024);
  return v;
}
function envForCLI() {
  const env={};
  for (const k of ['HOME','PATH','PATHEXT','USERPROFILE','SystemRoot','SYSTEMROOT','APPDATA',
       'LOCALAPPDATA','TEMP','TMP','TMPDIR','LANG','HTTPS_PROXY','HTTP_PROXY','NO_PROXY','SSL_CERT_FILE']) {
    if (process.env[k]) env[k]=process.env[k];
  }
  if (process.platform!=='win32') {
    env.PATH=path.dirname(process.execPath)+path.delimiter+(env.PATH||'/usr/bin:/bin');
  }
  return env;
}
function runner(cwd,env) {
  const nodeScript=/\.[cm]?js$/i.test(config.cli);
  if (nodeScript && process.versions.electron) env.ELECTRON_RUN_AS_NODE='1';
  return (args,text='',expected=0)=>{
    const r=spawnSync(nodeScript?process.execPath:config.cli,nodeScript?[config.cli,...args]:args,{
      cwd, env, input:text, timeout:text?95000:3800, killSignal:'SIGKILL', maxBuffer:512*1024,
      stdio:['pipe','pipe','ignore'], encoding:'utf8', shell:false, windowsHide:true
    });
    check(!r.error && r.status===expected);
    return r.stdout.trim();
  };
}
function claude(request,cwd) {
  const run=runner(cwd,{...envForCLI(),CLAUDE_CODE_DISABLE_ARTIFACT:'1',CLAUDE_CODE_SAFE_MODE:'1'});
  const help=run(['--help']);
  const flags=['--safe-mode','--tools','','--strict-mcp-config','--disable-slash-commands',
               '--no-session-persistence','--permission-mode','dontAsk','--output-format','json'];
  check(flags.filter(f=>f.startsWith('--')).every(f=>help.includes(f)));
  // Claude Code documents a zero exit code for an authenticated session.
  run(['auth','status']);
  if (request.op==='status') return {installed:true,loggedIn:true,version:'Claude Code CLI'};
  const reply=JSON.parse(run(['-p',...flags],request.text));
  check(reply.type==='result' && reply.subtype==='success' && reply.is_error===false);
  return validate(reply.result,request.op);
}

function kimi(request,cwd) {
  // Only the explicitly chosen OAuth directory is linked, never an existing
  // profile with hooks, tools, plugins, global prompts, models or transcripts.
  const home=path.join(cwd,'kimi-home'), auth=path.join(home,'credentials');
  fs.mkdirSync(home,{mode:0o700});
  const policy='[tools]\nenabled = ["Read"]\ndisabled = ["Read"]\n';
  const file=path.join(home,'config.toml');
  fs.writeFileSync(file,policy,{flag:'wx',mode:0o600});
  const run=runner(cwd,{...envForCLI(),KIMI_CODE_HOME:home,KIMI_DISABLE_TELEMETRY:'1',
    KIMI_CODE_BUILTIN_PRODUCT_SKILLS:'0',KIMI_LOOP_MAX_STEPS_PER_TURN:'1'});
  const help=run(['--help']);
  check(help.includes('--stdin') && help.includes('--output-format') && help.includes('doctor'));
  // Reject older CLIs which silently ignore these fields. A supported
  // validator must reject the wrong type for each list independently.
  const probe=path.join(home,'probe.toml');
  for (const key of ['enabled','disabled']) {
    fs.writeFileSync(probe,'[tools]\n'+key+' = false\n',{mode:0o600});
    run(['doctor','config',probe],'',1);
  }
  fs.unlinkSync(probe);
  run(['doctor','config',file]);
  check(fs.readFileSync(file,'utf8')===policy);
  check(fs.readdirSync(config.credentials).some(x=>x.endsWith('.json')));
  if(request.op==='status')
    return {installed:true,loggedIn:true,version:'Kimi Code CLI · 已配置，登录状态未联网验证'};
  fs.symlinkSync(config.credentials,auth,process.platform==='win32'?'junction':'dir');
  let output;
  try { output=run(['-p','--stdin','--output-format','stream-json'],request.text); }
  finally { fs.unlinkSync(auth); }
  let result;
  for (const line of output.split(/\r?\n/).filter(Boolean)) {
    const item=JSON.parse(line);
    check(item.role!=='tool' && !item.tool_calls?.length && !item.error && !/error|tool/.test(item.type||''));
    if (item.role==='assistant' && item.content!=null) result=item.content;
  }
  return validate(result,request.op);
}

function invoke(request) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'shuyu-agent-'));
  try {
    if (config.provider==='claude') return claude(request,cwd);
    if (config.provider==='kimi') return kimi(request,cwd);
    throw Error('Unsupported CLI');
  } catch {
    if (request.op==='status')
      return {installed:fs.existsSync(config.cli),loggedIn:false,version:'请检查 CLI 版本、权限与登录'};
    throw Error('Request failed');
  } finally { fs.rmSync(cwd,{recursive:true,force:true}); }
}

try {
  if (!config) configure(process.argv.slice(2));
  else {
    check(process.argv.length===2);
    process.stdout.write(JSON.stringify(invoke(input()))+'\n');
  }
} catch {
  process.stderr.write('书屿适配器未完成请求，请检查本机配置和输出格式。\n');
  process.exitCode=1;
}
