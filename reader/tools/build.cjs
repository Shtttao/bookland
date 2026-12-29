const fs = require('node:fs'),path = require('node:path'),lucide = require('lucide');
process.chdir(path.resolve(__dirname,'..'));
const read=p=>fs.readFileSync(p,'utf8'), b64=p=>fs.readFileSync(p).toString('base64');
const root=path.dirname(require.resolve('pdfjs-dist/package.json'));
const clean=s=>s.replace(/<\/script/gi,'<\\/script');
const binary={};
let notices=['lucide/LICENSE','jszip/LICENSE.markdown','pdfjs-dist/LICENSE'].map(p=>read(path.join(path.dirname(require.resolve(p.split('/')[0]+'/package.json')),p.split('/')[1])));
for(let dir of ['cmaps','wasm','standard_fonts'])for(let f of fs.readdirSync(root+'/'+dir)){
 const p=root+'/'+dir+'/'+f;
 if(f.startsWith('LICENSE'))notices.push(dir+'/'+f+'\n'+read(p));
 else if(!f.endsWith('.js'))binary[f]=b64(p);
}
const icons={};
for(const n of 'LibraryBig BookOpen BookMarked BookOpenText Bookmark Heart CircleHelp FilePlus2 Plus Upload Download Archive ArchiveRestore Search X Ellipsis Pencil Trash2 Grid2X2 List ListTree ChevronLeft ChevronRight ChevronDown ChevronsUpDown ArrowLeft ArrowRight ArrowUpDown ArrowDownToLine Settings2 Settings CloudOff HardDrive FolderOpen Check FileText ZoomIn ZoomOut Type Sun Moon Menu Book Headphones Minus PanelLeft ScanText TextSearch Highlighter FolderInput PackageOpen MoveRight CornerUpLeft Monitor Smartphone SlidersHorizontal Info AlignLeft ArrowUpRight FileUp FileDown FileArchive RefreshCcw Clock3 LayoutGrid Maximize2 Minimize2 CheckCheck Sparkles Paintbrush PanelRightOpen MessageCircle Send Quote Square BookText TextQuote ShieldCheck ArrowUp PlugZap History Focus RotateCw CheckCircle2 ListFilter CircleStop'.split(' ')){
 if(!lucide[n])throw Error(n);
 icons[n]=lucide[n].map(([tag,attrs])=>'<'+tag+' '+Object.entries(attrs).map(([key,value])=>key+'="'+value+'"').join(' ')+'/>').join('');
}
const samples=[{title:'潮汐邮局',author:'Bookland',pages:5,pdf:b64('assets/tide.pdf'),cover:'data:image/png;base64,'+b64('assets/tide-cover.png')}];
const data=JSON.stringify({version:require('../package.json').version,binary,icons,samples,licenses:notices});
const scripts=[require.resolve('jszip/dist/jszip.min.js'),'web/archive.js','web/text.js','web/chapters.js','web/app.js','web/library.js','web/stream-archive.js','web/reader.js','web/pager.js','web/context.js','web/book-worker.js','web/fullbook.js','web/proofread.js','web/conversion.js','web/plugins.js','web/ai.js'].map(p=>'<script>'+clean(read(p))+'</script>').join('\n');
const lib=['pdf.worker','pdf'].map(n=>'<script type="module">'+clean(read(root+'/legacy/build/'+n+'.min.mjs'))+'</script>').join('\n');
const html=read('web/index.html').replace('/*CSS*/',()=>['web/style.css','web/pager.css','web/ai.css'].map(read).join('\n')).replace('MARK_SVG',()=>read('assets/mark.svg')).replaceAll('SHORE_SVG','data:image/svg+xml;base64,'+b64('assets/shore.svg')).replace('<!--CODE-->',()=>'<script>const assets='+clean(data)+'</script>\n'+lib+'\n'+scripts);
fs.mkdirSync('dist',{recursive:true});
fs.writeFileSync('dist/index.html',html);console.log('Built standalone HTML',Math.ceil(Buffer.byteLength(html)/1024),'KiB');
