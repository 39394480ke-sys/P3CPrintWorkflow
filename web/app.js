const $=id=>document.getElementById(id);
const stageNames={
  prepare_queue:'等待处理',prepare_work:'正在处理和渲染',await_model:'等待确认模型',slice_queue:'等待切片',slice_work:'正在切片与校验',
  await_export:'等待确认切片包',complete:'切片包可下载',generation_quote_queue:'等待建模报价',generation_quote_work:'正在获取建模报价',
  await_generation_quote:'等待确认建模积分',generation_submit_queue:'等待提交建模',generation_submit_work:'正在提交建模',
  generation_poll_queue:'Hi3D 建模中',generation_poll_work:'Hi3D 建模中',multicolor_quote_queue:'等待分色报价',multicolor_quote_work:'正在获取分色报价',
  await_multicolor_quote:'等待确认分色积分',multicolor_submit_queue:'等待提交分色',multicolor_submit_work:'正在提交分色',
  multicolor_poll_queue:'Hi3D 分色中',multicolor_poll_work:'Hi3D 分色中',failed:'处理遇到问题',
  uncertain:'待核对 Hi3D 任务',reconcile_queue:'等待核对',reconcile_work:'正在核对',
  edit_queue:'等待定位圈选区域',edit_work:'正在定位圈选区域',await_edit:'等待 AI 修改'
};
const attention=/^(await_|failed|uncertain)/;
const editable=['await_model','await_export','complete','failed','prepare_queue','slice_queue'];
const views=[['front','正面'],['side','侧面'],['back','背面'],['bottom','底面'],['slice','切片']];
const brushViews=['front','side','back','bottom'];
const brushStages=['await_model','await_export','complete'];
// Brush mode state. The canvas node is kept across re-renders so strokes survive.
let brush=null;
let active=new URLSearchParams(location.search).get('job') || localStorage.getItem('p3cActive');
let shown='', listHash='', busy=false, noticeTimer, view='front';

function h(tag,props={},...kids) {
  const node=document.createElement(tag);
  for (const [key,value] of Object.entries(props??{})) {
    if (value==null||value===false) continue;
    if (key==='class') node.className=value;
    else if (key==='text') node.textContent=value;
    else if (key==='bg') node.style.backgroundColor=value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2),value);
    else node.setAttribute(key,value===true?'':value);
  }
  for (const kid of kids.flat()) {
    if (kid==null||kid===false) continue;
    node.append(kid.nodeType?kid:document.createTextNode(String(kid)));
  }
  return node;
}
function notice(message) {
  const box=$('notice');box.textContent=message;box.hidden=false;
  clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>{box.hidden=true;},5000);
}
async function api(url,options) {
  const response=await fetch(url,options);
  const body=await response.json();
  if(!response.ok)throw new Error(body.error??'请求失败。');
  return body;
}
function fmtTime(seconds) {
  const mm=Math.round(seconds/60);
  return Math.floor(mm/60)+' 时 '+(mm%60)+' 分';
}
function button(label,func,cls) {
  const b=h('button',{type:'button',class:cls},label);
  b.addEventListener('click',async()=>{
    if(busy)return;
    busy=true;b.disabled=true;
    try {await func();} catch(err){notice(err.message);}
    finally {busy=false;b.disabled=false;}
  });
  return b;
}
async function act(j,action,body={}) {
  await api('/api/jobs/'+j.id+'/'+action,{method:'POST',headers:{'Content-Type':'application/json','X-P3C-Local':'1'},body:JSON.stringify(body)});
  shown='';
  await refresh(true);
}
const statusClass=stage=>/failed|uncertain/.test(stage)?'bad':attention.test(stage)?'warn':'';

function renderHeader(j) {
  $('job-name').textContent=j?'/ '+j.name:'';
  const points=(j?.spend??[]).reduce((sum,s)=>sum+(s.quotedPoints??0),0);
  $('spend').hidden=!points;
  $('spend').replaceChildren('本任务 ',h('strong',{class:'n'},points+' 积分'));
  const count=j?.output?.filaments.length??j?.model?.colors.length;
  $('printer').textContent='P3C · PLA Basic'+(count?' × '+count:'');
}

function renderParams(j) {
  const box=$('params');
  if(!j){box.replaceChildren(h('p',{class:'muted'},'选择右侧任务，或上传新的参考图和模型。'));return;}
  if(!j.hasLocalModel){
    box.replaceChildren(h('div',{class:'label'},'模型参数'),h('p',{class:'muted'},j.edit?'AI 交回修改后的模型后，可以在这里调整高度、颜色和摆放。':'Hi3D 生成的模型下载到本地后，可以在这里调整高度、颜色和摆放。'));
    return;
  }
  const s=j.settings, can=editable.includes(j.stage);
  const form=h('form',{id:'settings',class:'stack grow-col'});
  const num=(title,key,min,max,step)=>h('label',{class:'in'},title,h('input',{class:'n',type:'number',name:key,value:s[key],min,max,step,required:true,disabled:!can}));
  form.append(h('div',{class:'label'},'模型参数'),
    h('div',{class:'grid2'},num('高度 mm','height_mm',15,250,.5),num('切底 mm','cut_mm',0,5,.1),num('颜色上限','max_colors',1,5,1),num('小色阈值 %','min_percent',0,2,.1)));
  const pose=s.pose_mode??'auto';
  const seg=h('div',{class:'seg'},...[['auto','自动摆正'],['source','原姿态'],['manual','手动']].map(([value,title])=>
    h('label',{},h('input',{type:'radio',name:'pose_mode',value,checked:pose===value,disabled:!can}),h('span',{},title))));
  const tilt=h('div',{class:'grid2'},num('前后俯仰 °','pitch_deg',-35,35,.5),num('左右侧倾 °','roll_deg',-35,35,.5));
  form.append(h('fieldset',{class:'field'},h('legend',{class:'label'},'摆放'),seg,tilt));
  const updateTilt=()=>{const manual=form.elements.pose_mode.value==='manual';for(const k of ['pitch_deg','roll_deg'])form.elements[k].disabled=!can||!manual;};
  seg.addEventListener('change',updateTilt);
  if(j.model?.pose&&j.model.bed_contact){
    const {pitch_deg,roll_deg}=j.model.pose, {front_mm2,back_mm2}=j.model.bed_contact;
    form.append(h('div',{class:'facts n'},h('span',{},'俯仰 '+pitch_deg+'°'),h('span',{},'侧倾 '+roll_deg+'°'),
      h('span',{},'贴床 '+j.model.bed_area_mm2+' mm²'),h('span',{},'前 '+front_mm2+' / 后 '+back_mm2)));
  }
  const submit=h('button',{type:'submit',class:'primary',disabled:!can},'应用并重新处理');
  form.append(h('div',{class:'apply'},submit,h('small',{},can?'用已下载的模型，不消耗积分':'当前阶段不能修改参数')));
  form.addEventListener('submit',async ev=>{
    ev.preventDefault();if(busy)return;
    busy=true;submit.disabled=true;
    const data=new FormData(form);
    try{
      await act(j,'settings',{
        ...Object.fromEntries(['height_mm','cut_mm','max_colors','min_percent'].map(k=>[k,Number(data.get(k))])),
        pose_mode:data.get('pose_mode'),pitch_deg:Number(form.elements.pitch_deg.value),roll_deg:Number(form.elements.roll_deg.value),
        locked_colors:j.model?.raw_colors?data.getAll('lock'):s.locked_colors
      });
    }catch(err){notice(err.message);}
    finally{busy=false;submit.disabled=false;}
  });
  box.replaceChildren(form);
  updateTilt();
}

function renderColors(j) {
  const box=$('colors');
  const parts=[h('div',{class:'head'},h('strong',{},'打印颜色'),h('span',{},'占比 · 用量'))];
  if(!j?.model){
    parts.push(h('p',{class:'muted'},j?'模型处理完成后显示每种颜色的占比。':'还没有选择任务。'));
  } else {
    const grams=new Map((j.output?.filaments??[]).map(f=>[f.hex.toUpperCase(),f.grams]));
    for(const c of j.model.colors){
      const g=grams.get(c.hex.toUpperCase());
      parts.push(h('div',{class:'color',title:c.hex},h('span',{class:'sw',bg:c.hex,'aria-hidden':'true'}),
        h('div',{},h('strong',{class:'n'},c.area_percent.toFixed(1)+'%'),h('span',{class:'n'},g!=null?g.toFixed(2)+' g':'切片后显示用量'))));
    }
  }
  if(j?.model?.raw_colors?.length&&j.hasLocalModel){
    const can=editable.includes(j.stage);
    const lock=c=>h('label',{class:'lock',title:c.hex},
      h('input',{type:'checkbox',name:'lock',value:c.hex,form:'settings',checked:j.settings.locked_colors.includes(c.hex),disabled:!can,'aria-label':'锁定 '+c.hex}),
      h('span',{class:'mini',bg:c.hex,'aria-hidden':'true'}),h('span',{class:'n'},c.percent.toFixed(2)+'%'));
    const raw=[...j.model.raw_colors].sort((a,b)=>b.percent-a.percent);
    const merged=new Set(j.model.colors.map(c=>c.hex.toUpperCase()));
    const first=raw.filter(c=>!merged.has(c.hex.toUpperCase())||j.settings.locked_colors.includes(c.hex)).slice(0,4);
    const rest=raw.filter(c=>!first.includes(c));
    parts.push(h('div',{class:'rule'}),h('div',{class:'head'},h('strong',{},'锁定原色'),h('span',{},'合并前比例')));
    parts.push(h('p',{class:'muted'},'勾选后这些颜色不会被合并，改完点左侧「应用并重新处理」。'));
    parts.push(...first.map(lock));
    if(rest.length)parts.push(h('details',{},h('summary',{},'展开其余 '+rest.length+' 种'),h('div',{class:'more'},rest.map(lock))));
  }
  if(j?.history?.length){
    parts.push(h('div',{class:'rule'}),h('details',{class:'history'},h('summary',{},'任务记录'),
      j.history.slice(0,20).map(ev=>h('p',{},new Date(ev.at).toLocaleTimeString('zh-CN')+' · '+(stageNames[ev.stage]??ev.stage)+(ev.detail?' · '+ev.detail:'')))));
  }
  box.replaceChildren(...parts);
}

function editCard(j) {
  const sel=j.edit.selection, ask='用 P3C MCP 处理画笔修改请求 '+j.id;
  return h('section',{class:'card side'},h('h2',{},'等待 AI 修改'),
    h('p',{class:'quote'},j.edit.prompt),
    h('div',{class:'facts n'},h('span',{},'已定位 '+sel.faces.toLocaleString('zh-CN')+' 个面'),h('span',{},sel.area_mm2+' mm²'),
      h('span',{class:'swatches'},sel.colors.slice(0,5).map(c=>h('span',{class:'mini',bg:c.hex,title:c.hex,'aria-hidden':'true'})))),
    h('p',{class:'muted'},'在任意能调用 MCP 的 AI（Claude、Codex 等）里发送下面这句。AI 会通过 Blender MCP 改模型，再交回这里检查和切片。'),
    h('code',{class:'ask'},ask),
    h('div',{class:'actions'},
      button('复制这句',async()=>{await navigator.clipboard.writeText(ask);notice('已复制。');},'primary'),
      button('在 Blender 中打开',async()=>{const r=await api('/api/jobs/'+j.id+'/open_blender',{method:'POST',headers:{'X-P3C-Local':'1'}});notice(r.message);}),
      button('取消修改',()=>act(j,'cancel_edit'))));
}

function brushPanel(j) {
  const title=views.find(([k])=>k===view)?.[1]??'';
  const tools=h('div',{class:'seg'},...[['paint','画笔'],['erase','橡皮']].map(([value,label])=>
    h('label',{},h('input',{type:'radio',name:'brush-tool',value,checked:brush.tool===value,onchange:()=>{brush.tool=value;}}),h('span',{},label))));
  const size=h('input',{type:'range',min:6,max:70,step:1,value:brush.size,'aria-label':'笔刷大小',oninput:ev=>{brush.size=Number(ev.target.value);}});
  const text=h('textarea',{class:'text',rows:4,maxlength:1000,placeholder:'例如：给眼睛上色，跟原图类似，画出瞳孔和高光','aria-label':'修改要求',
    oninput:ev=>{brush.prompt=ev.target.value;}});
  text.value=brush.prompt;
  return h('section',{class:'card side brush-panel'},h('h2',{},'画笔修改 · '+title),
    h('p',{class:'muted'},'在图上涂出要改的地方，写清楚怎么改。提交后会生成一个新任务，原模型保留。'),
    tools,h('label',{class:'in'},'笔刷大小',size),h('label',{class:'in'},'修改要求',text),
    h('div',{class:'actions'},
      button('提交修改',async()=>{
        if(!brush.prompt.trim())throw new Error('请写下修改要求。');
        if(!hasInk(brush.canvas))throw new Error('请先在图上涂出要修改的地方。');
        const child=await api('/api/jobs/'+j.id+'/brush',{method:'POST',headers:{'Content-Type':'application/json','X-P3C-Local':'1'},
          body:JSON.stringify({view,prompt:brush.prompt.trim(),mask:brush.canvas.toDataURL('image/png')})});
        brush=null;active=child.id;localStorage.setItem('p3cActive',active);shown='';listHash='';
        await refresh(true);
      },'primary'),
      button('清空',async()=>{clearCanvas();}),
      button('退出画笔',async()=>{brush=null;shown='';await refresh(true);})));
}

function hasInk(canvas) {
  const {data}=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height);
  for(let i=3;i<data.length;i+=4)if(data[i]>25)return true;
  return false;
}
function clearCanvas() {
  const c=brush?.canvas;
  if(c)c.getContext('2d').clearRect(0,0,c.width,c.height);
}
function makeCanvas() {
  const c=h('canvas',{class:'stage-img brush-canvas',width:440,height:440,'aria-label':'圈选区域，按住拖动涂抹'});
  const ctx=c.getContext('2d');
  let last=null;
  const at=ev=>{const r=c.getBoundingClientRect();return [(ev.clientX-r.left)*c.width/r.width,(ev.clientY-r.top)*c.height/r.height];};
  const paint=(a,b)=>{
    ctx.globalCompositeOperation=brush.tool==='erase'?'destination-out':'source-over';
    ctx.strokeStyle=ctx.fillStyle='#52E07A';ctx.lineWidth=brush.size;ctx.lineCap='round';ctx.lineJoin='round';
    ctx.beginPath();ctx.arc(b[0],b[1],brush.size/2,0,Math.PI*2);ctx.fill();
    ctx.beginPath();ctx.moveTo(...a);ctx.lineTo(...b);ctx.stroke();
  };
  c.addEventListener('pointerdown',ev=>{c.setPointerCapture(ev.pointerId);last=at(ev);paint(last,last);});
  c.addEventListener('pointermove',ev=>{if(!last)return;const p=at(ev);paint(last,p);last=p;});
  for(const name of ['pointerup','pointercancel'])c.addEventListener(name,()=>{last=null;});
  return c;
}

function statusCard(j) {
  if(j.stage==='await_edit'&&j.edit?.selection)return editCard(j);
  if(j.stage==='uncertain'){
    const field=h('input',{class:'text',type:'text',placeholder:'Hi3D 任务 ID','aria-label':'Hi3D 任务 ID'});
    return h('section',{class:'card'},h('h2',{},'核对 Hi3D 原任务'),h('p',{class:'error'},j.error??''),
      h('p',{class:'muted'},'在 Hi3D 历史记录中找到这次提交的任务，填入原任务 ID 后继续查询，不会重复扣费。'),
      field,h('div',{class:'actions'},button('恢复查询',()=>act(j,'reconcile',{taskId:field.value.trim()}),'primary')));
  }
  if(j.quote&&/^await_.*_quote$/.test(j.stage)){
    const expired=Date.now()>=Date.parse(j.quote.expires);
    return h('section',{class:'card'},h('h2',{},j.quote.kind==='generation'?'Hi3D 建模报价':'Hi3D 分色报价'),
      h('div',{class:'big n'},j.quote.points+' 积分'),
      h('p',{class:'muted'},expired?'报价已过期。刷新报价不花积分，确认前会显示新价格。':new Date(j.quote.expires).toLocaleTimeString('zh-CN')+' 前有效。'),
      h('div',{class:'actions'},expired?null:button('确认使用 '+j.quote.points+' 积分',()=>act(j,'quote',{quoteRef:j.quote.ref}),'primary'),
        button('刷新报价',()=>act(j,'refresh_quote'),expired?'primary':null)));
  }
  if(j.error){
    const actions=h('div',{class:'actions'});
    if(j.stage==='failed'&&/^(edit|prepare|slice|generation_poll|multicolor_poll)_work$/.test(j.failedOp??''))actions.append(button('重试当前步骤',()=>act(j,'retry'),'primary'));
    if(j.stage==='failed'&&/(quote|submit)_work$/.test(j.failedOp??''))actions.append(button('重新取报价',()=>act(j,'refresh_quote'),'primary'));
    if(j.artifacts['generated.glb'])actions.append(h('a',{class:'btn',href:j.artifacts['generated.glb']},'下载原始 GLB'));
    return h('section',{class:'card'},h('h2',{},j.stage==='failed'?'处理遇到问题':'提示'),h('p',{class:'error'},j.error),actions);
  }
  if(j.progress!=null&&/poll/.test(j.stage)){
    const bar=h('span');bar.style.width=Math.max(2,j.progress)+'%';
    return h('section',{class:'card'},h('h2',{},stageNames[j.stage]),h('div',{class:'big n'},j.progress+'%'),h('div',{class:'bar'},bar));
  }
  if(!j.model||/_(queue|work)$/.test(j.stage)){
    return h('section',{class:'card'},h('h2',{},stageNames[j.stage]??j.stage),h('p',{class:'muted'},'完成后会自动刷新，无需停留在这个页面。'));
  }
  return null;
}

function renderViewport(j) {
  const box=$('viewport');
  if(!j){box.className='viewport';box.replaceChildren(h('div',{class:'empty'},h('strong',{},'拖入参考图或模型开始'),h('span',{},'左侧上传 PNG、JPG、WebP、分色 GLB 或 3MF')));return;}
  if(brush&&brush.jobId!==j.id)brush=null;
  const available=views.filter(([k])=>j.artifacts[k+'.png']&&(!brush||brushViews.includes(k)));
  if(!available.some(([k])=>k===view))view=available[0]?.[0]??'front';
  if(brush&&brush.view!==view){brush.view=view;clearCanvas();}
  const parts=[];
  const src=j.artifacts[view+'.png']??j.artifacts['edit.png'];
  if(src)parts.push(h('img',{class:'stage-img',src,alt:j.artifacts[view+'.png']?(views.find(([k])=>k===view)?.[1]??'')+'视图':'圈选区域'}));
  if(brush)parts.push(brush.canvas);
  const m=j.model;
  const tags=h('div',{class:'tags'},h('span',{class:'tag status '+statusClass(j.stage)},brush?'画笔修改':stageNames[j.stage]??j.stage));
  if(j.edit)tags.append(h('span',{class:'tag'},'改自 '+j.edit.parentName));
  if(m){
    tags.append(h('span',{class:'tag n'},m.dimensions_mm.join(' × ')+' mm'));
    const closed=m.open_or_nonmanifold_edges===0?' · 闭合':'';
    tags.append(h('span',{class:'tag n'},(m.components===1?'单体':m.components+' 个连通体')+closed+(m.faces?' · '+(m.faces/10000).toFixed(1)+' 万面':'')));
    if(view==='bottom'&&m.bed_area_mm2)tags.append(h('span',{class:'tag n'},'绿色为贴床区 · '+m.bed_area_mm2+' mm²'));
  }
  if(j.output&&view==='slice')tags.append(h('span',{class:'tag n'},'P3C '+j.output.printer_id+' · 0.20 mm · 树状支撑 25°'));
  if(['await_export','complete'].includes(j.stage)&&!brush)tags.append(h('span',{class:'tag hint'},'下载后在 Bambu Studio 核对 AMS 料位再发送'));
  if(brush)tags.append(h('span',{class:'tag hint'},'按住拖动涂抹，换视角会清空'));
  parts.push(tags);
  const card=brush?brushPanel(j):statusCard(j);
  if(card)parts.push(card);
  if(brush){
    parts.push(h('div',{class:'toolbar'},h('div',{class:'thumbs'},available.map(([k,title])=>
      h('button',{type:'button',class:'thumb','aria-pressed':String(k===view),'aria-label':title,title,onclick:()=>{view=k;renderViewport(j);}},
        h('img',{src:j.artifacts[k+'.png'],alt:''}))))));
  } else if(available.length||j.model){
    const bar=h('div',{class:'toolbar'});
    if(available.length)bar.append(h('div',{class:'thumbs'},available.map(([k,title])=>
      h('button',{type:'button',class:'thumb','aria-pressed':String(k===view),'aria-label':title,title,onclick:()=>{view=k;shown='';refresh(true);}},
        h('img',{src:j.artifacts[k+'.png'],alt:''})))));
    if(j.output)bar.append(h('span',{class:'stat n'},fmtTime(j.output.seconds)+' · '+j.output.grams.toFixed(2)+' g'));
    else if(m)bar.append(h('span',{class:'stat n'},m.colors.length+' 色'));
    if(j.artifacts['model.3mf']&&j.stage!=='complete')bar.append(h('a',{class:'btn',href:j.artifacts['model.3mf']},'模型 3MF'));
    if(brushStages.includes(j.stage)&&j.artifacts['front.png'])bar.append(h('button',{type:'button',onclick:()=>{
      if(!brushViews.includes(view))view='front';
      brush={jobId:j.id,view,tool:'paint',size:26,prompt:'',canvas:makeCanvas()};renderViewport(j);
    }},'画笔修改'));
    if(j.stage==='await_model')bar.append(button('确认模型并切片',()=>act(j,'approve_model',{revision:j.revision,modelHash:j.modelHash}),'primary'));
    if(j.stage==='await_export')bar.append(button('确认并解锁切片包',()=>act(j,'approve_export',{revision:j.revision,sliceHash:j.sliceHash}),'primary'));
    if(j.artifacts['print.gcode.3mf'])bar.append(h('a',{class:'btn primary',href:j.artifacts['print.gcode.3mf']},'下载切片包'));
    parts.push(bar);
  }
  box.className='viewport'+(src?' has-image':'')+(brush?' brushing':'')+(card?.classList.contains('side')?' with-side':'');
  box.replaceChildren(...parts);
}

function render(j) {
  renderHeader(j);renderParams(j);renderColors(j);renderViewport(j);
}

function updateList(list) {
  const key=JSON.stringify(list.map(j=>[j.id,j.stage,j.changed,j.revision,active]));
  if(key===listHash)return;
  listHash=key;
  const tiles=list.map(j=>{
    const label=j.name+' · '+(stageNames[j.stage]??j.stage);
    const b=h('button',{type:'button',class:'job','aria-current':String(active===j.id),'aria-label':label,title:label,onclick:async()=>{
      active=j.id;localStorage.setItem('p3cActive',active);shown='';listHash='';await refresh(true);
    }});
    const fallback=()=>b.replaceChildren(h('span',{class:'txt'},(stageNames[j.stage]??j.stage).replace(/^等待/,'待')));
    if(j.colors||j.editReady){
      const img=h('img',{src:'/api/jobs/'+j.id+'/artifact/'+(j.colors?'front':'edit')+'.png?r='+j.revision,alt:''});
      img.addEventListener('error',fallback);b.append(img);
    } else fallback();
    if(attention.test(j.stage)&&j.stage!=='complete')b.append(h('span',{class:'flag','aria-hidden':'true'}));
    return b;
  });
  $('jobs').replaceChildren(h('button',{type:'button',class:'job new','aria-label':'新建任务',title:'新建任务',onclick:()=>$('input').click()},'+'),...tiles);
}

let fetching=false;
async function refresh(force=false) {
  if(fetching){if(force)shown='';return;}
  if(busy&&!force)return;
  if(brush&&!force)return;
  fetching=true;
  try {
    const list=await api('/api/jobs');
    if(!list.some(j=>j.id===active))active=list[0]?.id;
    updateList(list);
    const row=list.find(j=>j.id===active);
    if(!row){render(null);return;}
    if(force||shown!==row.id+' '+row.changed){
      const editing=!force&&document.activeElement?.closest?.('#settings,#colors');
      if(editing&&shown.startsWith(row.id))return;
      const data=await api('/api/jobs/'+row.id);
      shown=data.id+' '+data.changed;render(data);
    }
  } catch(error){ if(force)notice(error.message); }
  finally{fetching=false;}
}

$('input').addEventListener('change',()=>{
  const file=$('input').files[0];
  $('filename').textContent=file?.name??'拖入或点击上传';
  $('cloud-settings').hidden=!/\.(png|jpe?g|webp)$/i.test(file?.name??'');
  $('create').disabled=!file;
});
$('new-job').addEventListener('submit',async ev=>{
  ev.preventDefault();const file=$('input').files[0], form=ev.currentTarget;
  if(!file||busy)return;
  busy=true;$('create').disabled=true;
  try{
    const options=new FormData(form);
    const job=await api('/api/jobs',{method:'POST',headers:{
      'X-P3C-Local':'1','X-P3C-Filename':encodeURIComponent(file.name),
      'X-P3C-Settings':JSON.stringify({model_type:options.get('model_type')??'flash'}),'Content-Type':'application/octet-stream'
    },body:file});
    active=job.id;localStorage.setItem('p3cActive',active);shown='';listHash='';
    form.reset();$('filename').textContent='拖入或点击上传';$('cloud-settings').hidden=true;
    await refresh(true);
  }catch(err){notice(err.message);$('create').disabled=false;}
  finally{busy=false;}
});
$('cloud').addEventListener('click',async()=>{
  const dot=$('cloud').querySelector('.dot');
  $('cloud').disabled=true;
  try {await api('/api/hi3d/status');dot.className='dot ok';$('cloud').lastChild.textContent='Hi3D 已连接';}
  catch(error){dot.className='dot bad';notice(error.message);}
  finally{$('cloud').disabled=false;}
});
refresh(true);
setInterval(refresh,1800);
