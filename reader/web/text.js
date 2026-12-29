(() => {
  function chapter(s) {
    if (s.length >= 65) return false;
    const title = s.normalize('NFKC').trim();
    if(/[。！？；!?;][”’」』）)]*$/u.test(title)||/^(?:第[一二三四五六七八九十百千零两〇0-9]+[章回节卷篇部]|序言|后记)(?:里|中|所说|提到|讲的|说的)/u.test(title))return false;
    return /^(?:第[零一二三四五六七八九十百千万两兩\d〇壹贰叁肆伍陆柒捌玖拾]+[卷章篇部节節回]|序章|序言|前言|后记|後記|附录|附錄|引言|结语|結語|楔子|尾声|尾聲|终章|終章)/u.test(title.replace(/\s+/gu,'')) ||
      /^(?:chapter|part)\s+(?:\d+|[ivxlcdm]+)\b/i.test(title);
  }
  // Local detection, Codex and saved editions must agree on which edge
  // lines can be hidden. Closing quotes and brackets can follow a sentence.
  function headerKey(block, i, count) {
    if (count < 2 || (i !== 0 && i !== count-1) || block.heading) return '';
    const text = block.text.trim();
    if (!text || text.length > 55 || chapter(text) || /[。？！.!?；;…][\s\p{Pe}\p{Pf}"']*$/u.test(text)) return '';
    return (i === 0 ? 'top:' : 'bottom:') + text;
  }
  // A single large gap may be a label, not a gutter. Require repeated
  // aligned splits on different baselines before reordering a two-column run.
  function columns(items) {
    if(items.length>20000)return items;
    const rows=[];
    for(const item of items){
      if(!item.str?.trim())continue;
      const [,,,,x,y]=item.transform;
      const h=Math.max(1,item.height||Math.hypot(...item.transform.slice(0,2)));
      let row=rows.at(-1);
      if(!row||Math.abs(row.y-y)>=h*.43||x<row.x-h*.3){
        row={x,y,h,items:[]};rows.push(row)
      }
      if(row.items.length&&x-row.end>h*3){
        if(row.split)row.multiple=true;
        else{row.split=row.items.length;row.leftEnd=row.end;row.right=x}
      }
      row.items.push(item);row.end=x+item.width
    }
    const ordered=[];
    let changed=false;
    for(let i=0;i<rows.length;){
      const row=rows[i];
      let j=i+1;
      if(row.split&&!row.multiple){
        while(j<rows.length){
          const next=rows[j];
          if(!next.split||next.multiple||Math.abs(next.right-row.right)>row.h*2||
            Math.abs(next.x-row.x)>row.h*2||next.y>=rows[j-1].y||row.right-next.leftEnd<row.h*2)break;
          j++
        }
      }
      if(j-i>1){
        changed=true;
        for(const side of [0,1])for(let n=i;n<j;n++){
          const line=rows[n];
          ordered.push(...(side?line.items.slice(line.split):line.items.slice(0,line.split)))
        }
      }else ordered.push(...row.items);
      i=j;
    }
    return changed?ordered:items
  }
  // PDF.js reports glyph runs in PDF coordinates. Both the worker and the
  // foreground reader need the same top-left line boxes as the PDFKit bridge.
  // Use the scale-1 viewport so rotation and nonzero crop origins are included.
  function pdfLayer(items,viewport) {
    const {width:w,height:h,transform:m}=viewport||{};
    if(!(w>0&&h>0&&m?.length===6))return null;
    const rows=[];
    for(const item of columns(items)){
      const text=typeof item.str==='string'?item.str.replace(/[\u0000-\u001f]+/gu,' ').trim():'';
      if(!text)continue;
      const [,,a,b,tx,ty]=item.transform;
      const size=Math.max(1,Math.hypot(m[0]*a+m[2]*b,m[1]*a+m[3]*b));
      const x=m[0]*tx+m[2]*ty+m[4],y=m[1]*tx+m[3]*ty+m[5],right=x+Math.max(1,item.width);
      const prev=rows.at(-1);
      if(prev&&Math.abs(y-prev.y)<size*.43&&x>prev.x-size*.3&&x-prev.right<size*3){
        const gap=x-prev.right;
        prev.text+=(gap>size*.2||(/\w$/u.test(prev.text)&&/^\w/u.test(text)&&gap>size*.1)?' ':'')+text;
        prev.right=Math.max(prev.right,right);prev.size=Math.max(prev.size,size);
      }else rows.push({text,x,y,right,size});
    }
    return rows.map(r=>({text:r.text,box:[r.x/w,(r.y-r.size)/h,(r.right-r.x)/w,r.size/h]}));
  }
  function blocks(items) {
    const lines = [];
    for (const item of columns(items)) {
      if (!item.str?.trim()) continue;
      const [,,,,x,y] = item.transform;
      const h = Math.max(1,item.height||Math.hypot(...item.transform.slice(0,2)));
      const prev = lines.at(-1);
      const s = item.str.replace(/[\u0000-\u001f]+/g,' ').trim();
      if (!s) continue;
      if (prev && Math.abs(prev.y-y)<h*.43 && x>=prev.x-h*.3) {
        const gap=x-prev.end;
        prev.text += (gap>h*.2||(/[\w]$/.test(prev.text)&&/^\w/.test(s)&&gap>h*.1)?' ':'')+s;
        prev.end=x+item.width;
        if(gap>h*3)prev.column=x;
      } else lines.push({text:s,x,y,h,end:x+item.width});
    }
    if(lines.length>1&&/^\s*\d+\s*\/\s*\d+\s*$/.test(lines.at(-1).text))lines.pop();
    if(!lines.length)return [];
    const median=a=>a.sort((a,b)=>a-b)[Math.floor(a.length*.5)];
    const normal=median(lines.map(l=>l.h)),edge=median(lines.map(l=>l.end));
    const result=[];
    for (const [i,line] of lines.entries()) {
      const prev=lines[i-1],last=result.at(-1);
      const heading=line.text.length<85&&(chapter(line.text)||line.h>normal*1.2);
      const fresh=!prev||heading||last.heading||prev.y-line.y<0||prev.y-line.y>line.h*1.78||
        line.x>(prev.column??prev.x)+line.h*1.35||Math.abs(line.h-prev.h)>normal*.2||
        prev.end<edge-normal*2||line.column!==undefined||
        /[。！？.!?：:][”’」』)]?$/.test(prev.text)&&line.x>=prev.x-1||last.text.length>480;
      if(fresh)result.push({text:line.text,heading});
      else if(/[a-z]-$/i.test(last.text)&&/^[a-z]/.test(line.text))last.text=last.text.slice(0,-1)+line.text;
      else last.text+=(/[a-z0-9,;]$/i.test(last.text)&&/^[a-z0-9]/i.test(line.text)?' ':'')+line.text;
    }
    return result;
  }
  // PDFKit sometimes reports the last glyph(s) after the following line.
  // Only regroup nearby fragments touching the same baseline. Native column
  // order is authoritative and distinct, overlapping runs are never deleted.
  const quantile=(a,p)=>a.sort((x,y)=>x-y)[Math.floor((a.length-1)*p)];
  const hardEnd=/[。！？!?…；;][”’」』）)】"']*$/u;
  const listStart=/^(?:[•●◆▪]|[（(][一二三四五六七八九十\d]+[）)]|\d+[、)]|[一二三四五六七八九十]+、)/u;
  function newItem(a,b){
    if(!listStart.test(b))return false;
    if(/年\s*[前后後]?\s*$/u.test(a)&&/^[（(]\d{3,4}[）)]/u.test(b))return false;
    if(/^[一二三四五六七八九十]+、/u.test(b)&&/[，；。：,;:][一二三四五六七八九十]+、/u.test(a))return false;
    // A numeral can finish a word from the previous line (e.g. 卷十一、卷十二).
    if(/^[一二三四五六七八九十]+、/u.test(b)&&/\p{Script=Han}$/u.test(a)&&
       !/^(?:[一二三四五六七八九十]+、|[（(][一二三四五六七八九十\d]+[）)])/u.test(a))return false;
    return true
  }
  const speaker=(a,b)=>/[”」』"]$/u.test(a)&&/^[“「『"]/u.test(b);
  function connects(a,b,crossPage=false){
    if(!a||!b||a.heading||b.heading||b.indent||chapter(b.text)||newItem(a.text,b.text)||speaker(a.text,b.text))return false;
    if(/^[、。，；？！：”’」』）】]/u.test(b.text))return true;
    if(crossPage){
      if(/^[…⋯,.!?;:\p{Pe}\p{Pf}]/u.test(b.text))return true;
      if(/[，,。．.!！?？;；…⋯]$/u.test(a.text)&&/^["']/u.test(b.text))return true;
      if(/[0-9０-９][.．,，]$/u.test(a.text)&&/^[0-9０-９]/u.test(b.text))return true;
    }
    if(a.full && b.flush)return true;
    if(hardEnd.test(a.text)||/\.$/.test(a.text))return false;
    if(/[：:]$/u.test(a.text))return /^[“「『"]/u.test(b.text);
    return /[\p{Script=Han}，、（“「『《—\da-z]$/iu.test(a.text)&&/^[\p{Script=Han}“「『《（\da-z]/iu.test(b.text);
  }
  const spaceBetween=(a,b)=>/[a-z,;]$/i.test(a)&&/^[a-z]/i.test(b)?' ':'';
  // A PDFKit line may include the entire table row, while PDF.js returns
  // separate cells. Only read across a gutter for a repeated, aligned field
  // pattern. Ordinary two-column prose stays in the extractor's column order.
  function fieldRows(rows,height,em){
    const groups=[];
    for(const r of rows){
      let g=groups.at(-1);
      if(!g||g.mid!==r.mid)groups.push(g={mid:r.mid,cells:[]});
      g.cells.push(r);
    }
    for(const g of groups){
      const [a,b]=g.cells;
      g.text=g.cells.map(r=>r.text).join(' ');
      if(g.cells.length===2&&/^\d{1,4}\s+\S{1,12}$/u.test(a.text)&&
         b.x-a.right>em&&b.text.length<=40&&!hardEnd.test(b.text))g.type='numbered';
      if(/^[\p{L}]{1,12}\s+\d+\s+\S.{0,16}\s+\S/u.test(g.text)&&
         (g.cells.length===1||g.cells.length>=3))g.type='table';
    }
    for(const [i,g] of groups.entries()){
      if(!g.type)continue;
      g.repeated=[groups[i-1],groups[i+1]].some(other=>other?.type===g.type&&
        Math.abs(g.mid-other.mid)<height*3.8&&Math.abs(g.cells[0].x-other.cells[0].x)<em&&
        (!g.cells[1]||!other.cells[1]||Math.abs(g.cells[1].x-other.cells[1].x)<em));
    }
    const result=[];
    for(const [i,g] of groups.entries()){
      const [a,b]=g.cells;
      const caption=g.cells.length===2&&groups[i+1]?.type==='numbered'&&groups[i+1].repeated&&
        a.text.length<=12&&b.text.length<=12&&!hardEnd.test(a.text)&&g.mid<groups[i+1].mid;
      const footer=g.cells.length===2&&g.mid>.9&&/^\p{L}{1,12}$/u.test(a.text)&&
        /^\d{1,6}\s*\/\s*\d{1,6}$/u.test(b.text);
      if(g.repeated||caption||footer){
        result.push({...a,text:g.text,right:g.cells.at(-1).right,field:!!g.repeated});
      }else result.push(...g.cells);
    }
    return result;
  }
  function readingLines(text,boxes){
    const lines=[];
    let blank=false;
    for(const raw of text.split(/\r\n?|\n|[\u2028\u2029]/u)){
      const s=raw.trim();
      if(!s){blank=true;continue}
      lines.push({text:s,indent:blank||/^(?:[\t　]| {2})/u.test(raw)});
      blank=false;
    }
    if(!Array.isArray(boxes)||boxes.length!==lines.length||!lines.length||lines.length>1024||
       !boxes.every(b=>Array.isArray(b)&&b.length===4&&b.every(Number.isFinite)&&b[2]>0&&b[3]>0)){
      return lines.map((l,i)=>{
        const part={text:l.text,heading:chapter(l.text)};
        if(l.indent)part.indent=true;
        if(i)part.flow=connects(lines[i-1],part)?1:-1;
        return part;
      });
    }
    const height=quantile(boxes.map(b=>b[3]),.5);
    const sizes=[];
    for(const [i,l] of lines.entries()){
      const t=l.text;
      if(t.length>=4&&/[\u3400-\u9fff]/u.test(t))sizes.push(boxes[i][2]/(t.replace(/[\x00-\x7f]/g,'').length+(t.match(/[\x00-\x7f]/g)?.length||0)*.52));
    }
    const em=quantile(sizes,.5)||height*1.25;
    const bands=[];
    for(const [i,line] of lines.entries()){
      const [x,y,w,h]=boxes[i],right=x+w,mid=y+h/2;
      let row=null;
      const firstBand=line.text.length<=2?0:Math.max(0,bands.length-12);
      for(let j=bands.length-1;j>=firstBand;j--){
        const r=bands[j];
        if(Math.abs(r.mid-mid)>.47*height||
           r.pieces.some(p=>Math.min(right,p.right)-Math.max(x,p.x)>em*.55))continue;
        row=r;break;
      }
      if(!row){row={x,right,mid,h,pieces:[]};bands.push(row)}
      row.x=Math.min(x,row.x);row.right=Math.max(right,row.right);
      row.pieces.push({x,right,index:i,text:line.text});
    }
    // Decide on gaps only after late punctuation has filled any holes.
    // Keep separate columns in their original reading order.
    const fragments=[];
    for(const band of bands){
      let row;
      for(const piece of band.pieces.sort((a,b)=>a.x-b.x)){
        const dated=row&&/^\d{3,4}\s*[—–-]\s*\d{3,4}$/u.test(row.text)&&piece.x-row.right<=em*1.85;
        if(!row||!dated&&piece.x-row.right>em*.45){
          row={x:piece.x,right:piece.right,index:piece.index,mid:band.mid,h:band.h,text:piece.text};
          fragments.push(row);
        }else{
          const pad=dated&&piece.x-row.right>em*.45?' ':piece.x-row.right>.16*em?spaceBetween(row.text,piece.text):'';
          row.text+=pad+piece.text;
          row.right=piece.right;row.index=Math.min(row.index,piece.index);
        }
      }
    }
    const rows=fieldRows(fragments,height,em);
    // Fragments can be dozens of lines out of order. Rebuild from top to
    // bottom only on a demonstrably single-column page. Parallel baselines,
    // narrow offset runs or another column keep the native column order.
    const vertical=rows.slice().sort((a,b)=>a.mid-b.mid);
    const margin=Math.min(...rows.map(r=>r.x));
    const oneColumn=rows.length>=2&&vertical.every((r,i)=>
      (!i||r.mid-vertical[i-1].mid>height*.55)&&
      (r.x-margin<=3.3*em||Math.abs((r.x+r.right)/2-.5)<.09||r.right-r.x>.48||/^——/.test(r.text)));
    if(oneColumn)rows.splice(0,rows.length,...vertical);
    else rows.sort((a,b)=>a.index-b.index);
    // A leading fragment of the NEXT line can have an earlier extraction
    // index than the whole current line. Undo only local inversions within
    // the same text column. Never globally sort a multi-column page by y.
    for(let i=1;i<rows.length;i++){
      const row=rows[i];
      for(let j=i;j>Math.max(0,i-5);j--){
        const prev=rows[j-1],dy=prev.mid-row.mid;
        if(dy<.55*height||dy>5.5*height||Math.abs(row.x-prev.x)>3.2*em||
           Math.min(prev.right,row.right)<=Math.max(prev.x,row.x))break;
        rows[j]=prev;rows[j-1]=row;
      }
    }
    for(const [i,row] of rows.entries()){
      const centered=Math.abs((row.x+row.right)/2-.5)<.055;
      row.heading=chapter(row.text)||(centered&&row.text.length<=24&&row.h>height*1.22&&
        rows.length>=4&&i>0&&i+1<rows.length&&row.mid-rows[i-1].mid>2*height&&
        rows[i+1].mid-row.mid>2*height&&!/[。！？；]$/u.test(row.text));
      // PDFKit inserts synthetic word spaces on widely justified CJK lines.
      // Preserve ordinary word breaks, field separators and deliberate spacing.
      if(!row.heading&&row.text.length>=12){
        const gaps=/([\p{Script=Han}，。！？、“”：《》；（）]) (?=[\p{Script=Han}，。！？、“”：《》；（）])/gu;
        const count=row.text.match(gaps)?.length||0;
        if(count>=4&&count*5>=row.text.length)row.text=row.text.replace(gaps,'$1');
      }
    }
    const body=rows.filter(r=>!r.heading&&Math.abs(r.h-height)<height*.4);
    const sample=body.length?body:rows;
    const left=quantile(sample.map(r=>r.x),.06),right=quantile(sample.map(r=>r.right),.94);
    const steps=rows.slice(1).map((r,i)=>r.mid-rows[i].mid).filter(v=>v>height*.65&&v<height*3.2);
    const step=quantile(steps,.3)||height*1.6;
    // On forms and verse every printed line can be a separate entry. A
    // median based solely on those large gaps would merge the entire page.
    const spaced=step>2.08*height&&sample.length>=2&&sample.filter(r=>r.right-r.x<.58).length>=sample.length*.6;
    const contents=rows.length>2&&/^(?:目\s*录|目\s*錄|contents)$/iu.test(rows[0].text);
    const aligned=sample.some(r=>r.x-left>em*1.05&&r.x-left<em*3.2);
    // A wide inset field can wrap at its own margin. PDFKit may emit its
    // label separately while PDF.js emits one line (or vice versa). Require
    // a full-width value and normal line spacing, never just a shared x.
    const wide=r=>r.right-r.x>=.36&&r.right>=right-Math.max(.09,em*3);
    const regular=(a,b)=>b&&!b.heading&&b.mid-a.mid>=height*.65&&
      b.mid-a.mid<=Math.min(height*1.85,step*1.36)&&Math.abs(a.h-b.h)<height*.24;
    return rows.map((r,i)=>{
      const a=rows[i-1],part={text:r.text,heading:r.heading};
      // Preserve a single bit of geometry for OCR slivers from the opposite page.
      if(i>0&&i<rows.length-1&&/^[0-9]$/u.test(r.text))
        part.marginDigit=(r.right<.04||r.x>.96)&&r.right-r.x<.025;
      const inset=r.x-left>=1.05*em;
      const hanging=inset&&a&&regular(a,r)&&wide(a)&&connects(a,r)&&
        (Math.abs(a.x-r.x)<.45*em||r.x-a.x>3.3*em&&/^\S{1,10} /u.test(a.text));
      if(inset&&!hanging)part.indent=true;
      else if(aligned)part.flush=true;
      if(r.right>=right-em*1.45&&r.right-left>=em*4)part.full=true;
      if(a){
        const dy=r.mid-a.mid;
        const next=rows[i+1];
        if(!contents&&!a.heading&&!r.heading&&Math.abs(dy)<height*.4&&
           a.x-left<em&&r.x-a.x>3.3*em&&r.x-a.right>.45*em&&r.x-a.right<7*em&&
           /^(?:\d{1,4}\s+)?[\p{Script=Han}\w]{1,10}$/u.test(a.text)&&wide(r)&&regular(r,next)&&
           Math.abs(r.x-next.x)<.45*em&&!newItem(a.text,r.text)){
          part.flow=1;part.labelGap=true;return part;
        }
        // Returning from the right cell to the left margin starts a new
        // table row or paragraph, even if the cell ends without a stop.
        const cell=rows[i-2];
        const leftReturn=cell&&Math.abs(a.mid-cell.mid)<height*.4&&
          a.x-cell.right>em&&a.x-r.x>3.3*em&&r.x<=cell.right;
        const subtitle=a.text.length<=24&&a.h>r.h*1.15&&dy>height*1.6&&
          a.right-a.x<.5&&r.right-r.x>.58&&!hardEnd.test(a.text);
        const separate=contents||leftReturn||a.field||r.field||subtitle||r.heading||a.heading||part.indent||dy<height*.45||dy>step*1.36||spaced&&dy>height*2.08||
          newItem(a.text,r.text)||speaker(a.text,r.text);
        const short=a.right<right-2.15*em;
        const wrap=hanging||(!short&&(aligned||!hardEnd.test(a.text)))||
          (part.flush&&!hardEnd.test(a.text))||connects(a,part);
        part.flow=!separate&&wrap?1:-1;
      }
      return part
    });
  }
  function missing(parts,items,view){
    const body=parts.map(p=>p.text).join('').trim();
    if(!body||/^[-—·\s]*\d{1,6}(?:\s*\/\s*\d+)?[-—·\s]*$/.test(body)||
       (body.match(/[\uFFFD\uE000-\uF8FF]/g)||[]).length>body.length*.12)return true;
    // A scan may have selectable running headers but no text in the body.
    // Check coordinates already available, without waiting for a second render.
    if(!items||!view||view[3]<=view[1])return false;
    const margin=(view[3]-view[1])*.12;
    return items.every(item=>!item.str?.trim()||
      item.transform[5]<view[1]+margin||item.transform[5]>view[3]-margin);
  }
  globalThis.PageText={columns,pdfLayer,blocks,chapter,missing,headerKey,readingLines,connects,spaceBetween};
})();
