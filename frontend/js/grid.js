import { api } from "./api.js";
import { editing, markRows, compareVersions } from "./live.js?v=31";

const keys = ("work_date workshop front schedule_time on_schedule reason_schedule start_at end_at plan_duration fact_duration time_status reason_process plan_wagons fact_wagons wagon_pct wagon_status wagon_type reason_request").split(" ");
const writable = new Set(["work_date","reason_schedule","start_at","end_at","reason_process","plan_wagons","fact_wagons","wagon_type","reason_request"]);
const widths = [124,120,175,157,111,185,174,174,115,115,150,200,105,105,105,146,136,183];
const byId = id => document.getElementById(id);
const table = byId("journalMainTable"), body = byId("journalBody"), wrap = byId("bottomScrollWrap");
const head = table.tHead.rows[0], labels = Array.from(head.cells).slice(1).map(c=>c.textContent);
const status = byId("sheetStatus"), undoButton=byId("sheetUndo"), menu=byId("sheetMenu");
const height=48, overscan=8;
let rows=[], previous=[], context, preferences, storageKey, columns, start=-1;
let anchor=null, active=null, dragging=false, editor=null, saving=false, undo=null;
let deferred=null;
const editable = c => context.canEdit && writable.has(keys[c]);
const range = () => [Math.min(anchor.r,active.r),Math.max(anchor.r,active.r),
  Math.min(columns.indexOf(anchor.c),columns.indexOf(active.c)),Math.max(columns.indexOf(anchor.c),columns.indexOf(active.c))];

function message(text,error=false){
  status.textContent=text;
  status.classList.toggle("sheetError",error);
}

function display(row,key){
  if(key==="wagon_pct") return Number(row[key]??0).toFixed(2)+"%";
  if(key==="start_at" || key==="end_at") return (row[key]||"").replace("T"," ").slice(0,16);
  if(key==="plan_duration" || key==="fact_duration"){
    if(row[key]) return row[key];
    const mins=row[key+"_min"];
    if(key==="fact_duration" && !row.end_at) return "В работе";
    if(Number.isFinite(mins)) return String(Math.floor(mins/60)).padStart(2,"0")+":"+String(mins%60).padStart(2,"0");
  }
  return String(row[key]??"");
}

function saveLayout(){
  try{localStorage.setItem(storageKey,JSON.stringify(preferences))}
  catch{message("Браузер не сохранил настройки",true)}
}
function sizeTable(){
  const frozen=preferences.freeze;
  table.style.width=(238+columns.reduce((w,i)=>w+preferences.widths[i],0))+"px";
  table.classList.toggle("sheetFreeze",frozen);
  Array.from(head.cells).forEach((cell,i)=>cell.style.width=(i?preferences.widths[columns[i-1]]:238)+"px");
  byId("topScrollInner").style.width=table.style.width;
}
function layout(){
  active=anchor=null;
  columns=preferences.order.filter(c=>!preferences.hidden.includes(c));
  head.replaceChildren(head.cells[0]);
  for(const c of columns){
    const th=document.createElement("th");
    th.textContent=labels[c];
    th.title=editable(c)?"Двойной щелчок для правки":"Только чтение";
    if(editable(c)) th.className="sheetWritable";
    const handle=document.createElement("span");
    handle.className="sheetResize";
    handle.title="Потяните для изменения ширины · двойной щелчок для сброса";
    handle.onpointerdown=e=>{
      e.preventDefault();
      const x=e.clientX, width=preferences.widths[c];
      handle.setPointerCapture(e.pointerId);
      handle.onpointermove=move=>{
        preferences.widths[c]=Math.max(90,Math.min(540,width+move.clientX-x));
        sizeTable();
      };
      handle.onlostpointercapture=()=>{handle.onpointermove=null; saveLayout()};
    };
    handle.ondblclick=()=>{preferences.widths[c]=widths[c]; sizeTable(); saveLayout()};
    th.append(handle);head.append(th);
  }
  sizeTable();
  menu.replaceChildren();
  function toggle(title,checked,change){
    const label=document.createElement("label"), input=document.createElement("input");
    input.type="checkbox"; input.checked=checked;
    input.onchange=()=>{change(input.checked); saveLayout(); layout()};
    label.append(input,title); menu.append(label);
    return label;
  }
  toggle("Закрепить первый столбец",preferences.freeze,b=>preferences.freeze=b);
  preferences.order.forEach((c,i)=>{
    const label=toggle(labels[c],columns.includes(c),b=>{
      if(b) preferences.hidden=preferences.hidden.filter(n=>n!==c);
      else if(columns.length>1) preferences.hidden.push(c);
    });
    for(const offset of [-1,1]){
      const btn=document.createElement("button");
      btn.textContent=offset<0?"↑":"↓";
      btn.title=offset<0?"Переместить влево":"Переместить вправо";
      btn.disabled=i+offset<0||i+offset>=keys.length;
      btn.onclick=e=>{
        e.preventDefault();
        const order=preferences.order;
        [order[i],order[i+offset]]=[order[i+offset],order[i]];
        saveLayout();layout();
      };
      label.append(btn);
    }
  });
  const reset=document.createElement("button");
  reset.textContent="Сбросить настройки";
  reset.onclick=()=>{preferences=defaults();saveLayout();layout()};
  menu.append(reset);
  render(true);
}

function defaults(){
  return {order:keys.map((_,i)=>i),hidden:[],widths:[...widths],freeze:true};
}
function loadLayout(){
  try{
    const saved=JSON.parse(localStorage.getItem(storageKey));
    const valid=i=>Number.isInteger(i)&&i>=0&&i<keys.length;
    if(saved && Array.isArray(saved.order) && saved.order.length===keys.length &&
       saved.order.every(valid) && new Set(saved.order).size===keys.length &&
       Array.isArray(saved.hidden) && saved.hidden.length<keys.length && saved.hidden.every(valid) &&
       Array.isArray(saved.widths) && saved.widths.length===keys.length &&
       saved.widths.every(w=>Number.isFinite(w)&&w>=90&&w<=540) && typeof saved.freeze==="boolean"){
      return saved;
    }
  }catch{ /* Storage can be unavailable or contain malformed JSON. */ }
  return defaults();
}
function spacer(count){
  if(!count) return;
  const tr=body.insertRow(),td=tr.insertCell();
  tr.className="sheetSpacer";tr.setAttribute("aria-hidden","true");
  td.colSpan=columns.length+1;td.style.height=count*height+"px";
}
function render(force=false){
  if(editor || !columns) return;
  const first=Math.max(0,Math.min(rows.length-1,Math.floor(wrap.scrollTop/height))-overscan);
  if(!force && first===start) return;
  start=first;
  const stop=Math.min(rows.length,first+2*overscan+Math.ceil(Math.max(wrap.clientHeight,window.innerHeight*0.64)/height));
  body.replaceChildren();spacer(first);
  for(let r=first;r<stop;r++){
    const row=rows[r],tr=body.insertRow(),actions=tr.insertCell();
    tr.dataset.index=r;
    actions.className="sticky-col-left";
    actions.innerHTML=(context.canEdit?'<button class="sm" data-edit>Изм.</button> <button class="danger sm" data-remove>Удал.</button> ':'')+
      '<button class="secondary sm" data-history>История</button>';
    for(const button of actions.querySelectorAll("button")){
      button.dataset[Object.keys(button.dataset)[0]]=r;
    }
    for(const c of columns){
      const td=tr.insertCell(),key=keys[c];
      td.dataset.c=c;
      td.textContent=display(row,key)||(key==="end_at"?"— В работе —":"");
      td.title=td.textContent;
      if([4,10,15].includes(c)){
        td.className=(!row.end_at||row.status==="in_progress")?"bg-yellow":
          (row[key]===(c===4?"Да":"Выполнено")?"bg-green":"bg-red");
      }
      if(editable(c)) td.classList.add("sheetEditable");
    }
  }
  spacer(rows.length-stop);
  markRows(rows,previous);
  paint();
}

function paint(){
  const [top,bottom,left,right]=active?range():[-1,-1,-1,-1];
  body.querySelectorAll("td[data-c]").forEach(cell=>{
    const r=+cell.parentNode.dataset.index,c=+cell.dataset.c;
    cell.classList.toggle("sheetSelected",r>=top&&r<=bottom&&columns.indexOf(c)>=left&&columns.indexOf(c)<=right);
    cell.classList.toggle("sheetActive",active?.r===r&&active.c===c);
  });
  if(!active){byId("sheetAddress").textContent="—";byId("sheetValue").textContent="";return}
  const [a,b,x,y]=range();
  const ref=(r,c)=>String.fromCharCode(65+c)+(r+1);
  byId("sheetAddress").textContent=ref(a,x)+(a===b&&x===y?"":"–"+ref(b,y));
  byId("sheetValue").textContent=labels[active.c]+" · "+display(rows[active.r],keys[active.c]);
}
function select(r,c,extend=false,scroll=true){
  if(!rows.length || editor || saving) return;
  r=Math.max(0,Math.min(r,rows.length-1));
  active={r,c};
  if(!extend || !anchor) anchor=active;
  wrap.focus({preventScroll:true});
  if(scroll){
    const visible=wrap.clientHeight-head.offsetHeight;
    if(r*height<wrap.scrollTop) wrap.scrollTop=r*height;
    if((r+1)*height>wrap.scrollTop+visible) wrap.scrollTop=(r+1)*height-visible;
    render();
    const index=columns.indexOf(c);
    const left=columns.slice(0,index).reduce((n,i)=>n+preferences.widths[i],238);
    const frozen=238+(preferences.freeze&&index>0?preferences.widths[columns[0]]:0);
    if(left-frozen<wrap.scrollLeft) wrap.scrollLeft=left-frozen;
    else if(left+preferences.widths[c]>wrap.scrollLeft+wrap.clientWidth)
      wrap.scrollLeft=left+preferences.widths[c]-wrap.clientWidth;
  }
  paint();
}
function move(dx,dy,extend=false){
  let i=columns.indexOf(active.c)+dx,r=active.r+dy;
  if(i>=columns.length){i=0;r++}
  if(i<0){i=columns.length-1;r--}
  select(r,columns[i],extend);
}

function normalized(c,value){
  const text=value.trim();
  if([12,13].includes(c)&&!/^\d{1,9}$/.test(text)) throw Error("Введите целое неотрицательное число");
  if([0,6,7].includes(c)) return text.replace(/^(\d\d)\.(\d\d)\.(\d{4})/,"$3-$2-$1").replace(" ","T");
  return text;
}

async function commit(patches,undoing=false){
  if(saving||!patches.length) return;
  saving=true;undoButton.disabled=true;message("Сохранение…");
  const station=context.station, reload=context.reload;
  const reverse=patches.map(p=>{
    const old=rows.find(row=>row._id===p.id);
    return {id:p.id,fields:Object.fromEntries(Object.keys(p.fields).map(k=>[k,old?.[k]??""]))};
  });
  try{
    const result=await api("/api/wagon/grid",{method:"PATCH",body:JSON.stringify({station,rows:patches})});
    const updated=new Map(result.items.map(r=>[r._id,r]));
    if(context.station!==station)return;
    undo=undoing?null:reverse.map(p=>({...p,revision:updated.get(p.id).revision}));
    for(let r=0;r<rows.length;r++) if(updated.has(rows[r]._id)) rows[r]=updated.get(rows[r]._id);
    message(undoing?"Изменение отменено":"Сохранено · строк: "+patches.length);
    render(true);
    deferred=reload;
  }catch(e){
    message(e.message,true);
    if(e.status===409 && patches.length===1 && !undoing){
      const p=patches[0];
      await compareVersions(p.id,p.fields,context.reload);
    }
    if(e.status===409){if(undoing) undo=null;deferred=reload}
  }finally{
    saving=false;undoButton.disabled=!undo;flush();
  }
}
function flush(){
  if(deferred&&!editor&&!saving){
    const refresh=deferred;deferred=null;refresh();
  }
}

function begin(seed){
  if(!active||editor||saving)return;
  const {r,c}=active,row=rows[r],key=keys[c];
  if(!editable(c)){message("Только чтение · для остальных полей используйте «Изм.»");return}
  const cell=body.querySelector('tr[data-index="'+r+'"] td[data-c="'+c+'"]');
  if(!cell)return;
  const options=c===16?context.refs.wagon_types:key.startsWith("reason_")?context.refs.reasons:null;
  const input=document.createElement(options?"select":"input");
  if(options) for(const label of new Set(["",...options,row[key]||""]))input.add(new Option(label||"—",label));
  else input.type=c===0?"date":[6,7].includes(c)?"datetime-local":"text";
  input.value=seed??String(row[key]??"");
  const original=input.value;
  editor=input;editing(row._id);
  input.setAttribute("aria-label",labels[c]);
  cell.replaceChildren(input);input.focus();
  if(input.type==="text"&&seed===undefined) input.select();
  message("Enter — сохранить · Esc — отменить");
  function finish(cancel=false,dx=0,dy=0){
    if(editor!==input)return;
    let value;
    try{ if(!cancel)value=normalized(c,input.value) }
    catch(e){message(e.message,true);input.focus();return}
    editor=null;editing(null);input.onblur=null;render(true);
    if(dx||dy)move(dx,dy);
    if(!cancel && (seed!==undefined||input.value!==original)){
      commit([{id:row._id,revision:row.revision??"0",fields:{[key]:value}}]);
    }else{message(cancel?"Отменено":"Без изменений");flush()}
  }
  input.onkeydown=e=>{
    e.stopPropagation();
    if(["Enter","Tab","Escape"].includes(e.key)){
      e.preventDefault();
      finish(e.key==="Escape",e.key==="Tab"?(e.shiftKey?-1:1):0,e.key==="Enter"?(e.shiftKey?-1:1):0);
      if(!editor) wrap.focus({preventScroll:true});
    }
  };
  input.onblur=()=>{
    try{normalized(c,input.value)}
    catch(e){finish(true);message(e.message+" · правка отменена",true);return}
    finish();
  };
}

function paste(text){
  const matrix=text.replace(/\r\n?/g,"\n").replace(/\n$/,"").split("\n").map(s=>s.split("\t"));
  const [a,b,x,y]=range(), fill=matrix.length===1&&matrix[0].length===1;
  const height=fill?b-a+1:matrix.length,width=fill?y-x+1:matrix[0].length;
  if(height>200||a+height>rows.length||x+width>columns.length||matrix.some(row=>row.length!==matrix[0].length))
    throw Error("Выберите прямоугольник в пределах загруженных строк (до 200 строк)");
  const changes=[];
  for(let i=0;i<height;i++){
    const row=rows[a+i],fields={};
    for(let j=0;j<width;j++){
      const c=columns[x+j],key=keys[c];
      if(!editable(c)) throw Error("Только чтение: "+labels[c]);
      const value=normalized(c,fill?matrix[0][0]:matrix[i][j]);
      if(value!==String(row[key]??"")) fields[key]=value;
    }
    if(Object.keys(fields).length)changes.push({id:row._id,revision:row.revision??"0",fields});
  }
  if(!changes.length)return message("Без изменений");
  if(height*width>1 && !confirm("Сохранить диапазон "+height+" × "+width+"?"))return;
  commit(changes);
}

wrap.addEventListener("copy",e=>{
  if(!active||editor)return;
  const [a,b,x,y]=range();
  e.preventDefault();
  const text=rows.slice(a,b+1).map(row=>columns.slice(x,y+1).map(c=>{
    const v=display(row,keys[c]).replace(/[\t\r\n]/g," ");
    return /^\s*[=+@-]/.test(v)?"'"+v:v;
  }).join("\t")).join("\n");
  e.clipboardData.setData("text/plain",text);
  message("Скопировано: "+(b-a+1)*(y-x+1));
});
wrap.addEventListener("paste",e=>{
  if(editor||!active||saving)return;
  e.preventDefault();
  try{paste(e.clipboardData.getData("text/plain"))}catch(err){message(err.message,true)}
});
wrap.addEventListener("keydown",e=>{
  if(editor||saving||!rows.length||e.target!==wrap)return;
  if(!active)select(0,columns[0]);
  if(e.ctrlKey||e.metaKey){
    if(e.key.toLowerCase()==="z"){e.preventDefault();undoButton.click()}
    return;
  }
  const arrows={ArrowRight:[1,0],ArrowLeft:[-1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
  if(arrows[e.key]){e.preventDefault();move(...arrows[e.key],e.shiftKey)}
  else if(e.key==="Tab"){e.preventDefault();move(e.shiftKey?-1:1,0)}
  else if(e.key==="Escape"){anchor=active;paint()}
  else if(["Enter","F2"].includes(e.key)){e.preventDefault();begin()}
  else if(/^[0-9]$/.test(e.key)&&[12,13].includes(active.c)){e.preventDefault();begin(e.key)}
});
function point(e){
  const td=e.target.closest("td[data-c]");
  return td&&[+td.parentNode.dataset.index,+td.dataset.c];
}
body.onmousedown=e=>{
  const p=point(e);
  if(!p||editor||e.button!==0)return;
  e.preventDefault();dragging=true;select(...p,e.shiftKey,false);
};
body.onmouseover=e=>{const p=point(e);if(dragging&&p)select(...p,true,false)};
window.addEventListener("mouseup",()=>dragging=false);
body.ondblclick=e=>{if(point(e))begin()};
wrap.addEventListener("scroll",()=>render(),{passive:true});
window.addEventListener("resize",()=>render(true));
undoButton.onclick=()=>{if(undo&&!saving&&!editor)commit(undo,true)};
window.addEventListener("beforeunload",e=>{if(saving||editor){e.preventDefault();e.returnValue=""}});

export function clearGrid(){
  rows=[];previous=[];start=-1;active=anchor=null;
  wrap.scrollTop=0;
  body.replaceChildren();
  paint();
}

export function deferGrid(callback){
  if(!editor&&!saving)return false;
  deferred=callback;return true;
}

export function showGrid(items,old,config){
  const same=context?.station===config.station&&context?.user===config.user;
  const current=active&&rows[active.r]?rows[active.r]._id:null;
  const origin=anchor&&rows[anchor.r]?rows[anchor.r]._id:null;
  const changedUser=storageKey!=="railways.grid.v1."+config.user;
  const selected=active?rows.slice(Math.min(anchor.r,active.r),Math.max(anchor.r,active.r)+1):[];
  context=config;rows=items;previous=old;
  if(!same){undo=null;undoButton.disabled=true;message("Enter или двойной щелчок — правка");wrap.scrollTop=0}
  if(changedUser){
    storageKey="railways.grid.v1."+config.user;
    preferences=loadLayout();
    layout();
  }else{
    const r=rows.findIndex(row=>row._id===current),a=rows.findIndex(row=>row._id===origin);
    if(!same||r<0||a<0) active=anchor=null;
    else if(selected.length!==Math.abs(r-a)+1 || selected.some((row,i)=>{
      const fresh=rows[Math.min(r,a)+i];
      return row._id!==fresh._id || row.revision!==fresh.revision;
    })){
      active=anchor=null;
      message("Данные обновились · выберите диапазон заново");
    }else{active.r=r;anchor.r=a}
    if(rows.length<=start) wrap.scrollTop=0;
    render(true);
  }
}
