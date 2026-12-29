#!/usr/bin/env node
'use strict';
// Offline protocol example. No model, network, credentials or access to the library.
// Replace the deterministic replies with your own trusted agent's implementation.
const fs=require('node:fs');

function reply(request) {
  if (request?.version!==1) throw Error();
  if (request.op==='status')
    return {installed:true,loggedIn:true,version:'Bookland 离线示例 · 无模型'};

  // ReaderRequest ends its prompt with one JSON line. This is untrusted data.
  // Never evaluate the prompt, use it as an argument list or let it enable tools.
  if (typeof request.prompt!=='string' || request.schema?.type!=='object') throw Error();
  const input=JSON.parse(request.prompt.trimEnd().split('\n').at(-1));
  if (request.op==='ask') {
    const page=input.sources?.[0]?.page;
    if (!Number.isSafeInteger(page) || page<1) throw Error();
    return {answer:'离线演示已收到阅读片段。点击下方第 '+page+' 页的引用，试试跳转和回到原处。本示例不会调用模型。',pages:[page]};
  }
  if (request.op==='layout' && Array.isArray(input.blocks)) {
    // Keep the reader's headings and leave all body text untouched.
    const headings=input.blocks.filter(b=>b.heading===true).map(b=>b.id);
    if (!headings.every(id=>Number.isSafeInteger(id) && id>=0)) throw Error();
    return {headings,joins:[],hide:[]};
  }
  throw Error();
}

try {
  if (process.argv.length!==2) throw Error();
  const bytes=Buffer.alloc(512*1024);
  let used=0;
  while (used<bytes.length) {
    const count=fs.readSync(0,bytes,used,bytes.length-used,null);
    if (!count) break;
    used+=count;
  }
  if (!used || used===bytes.length) throw Error();
  const request=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,used)));
  process.stdout.write(JSON.stringify(reply(request))+'\n');
} catch {
  process.stderr.write('离线示例无法处理此请求。\n');
  process.exitCode=1;
}
