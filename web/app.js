const $=id=>document.getElementById(id);
const stageNames={
  prepare_queue:'等待处理',prepare_work:'正在处理和渲染',await_model:'等待模型审批',slice_queue:'等待切片',slice_work:'正在切片与校验',
  await_export:'等待打印文件审批',complete:'切片包可下载',generation_quote_queue:'等待建模报价',generation_quote_work:'正在获取建模报价',
  await_generation_quote:'等待确认建模积分',generation_submit_queue:'等待提交建模',generation_submit_work:'正在提交建模',
  generation_poll_queue:'Hi3D 建模中',generation_poll_work:'Hi3D 建模中',multicolor_quote_queue:'等待分色报价',multicolor_quote_work:'正在获取分色报价',
  await_multicolor_quote:'等待确认分色积分',multicolor_submit_queue:'等待提交分色',multicolor_submit_work:'正在提交分色',
  multicolor_poll_queue:'Hi3D 分色中',multicolor_poll_work:'Hi3D 分色中',failed:'处理遇到问题',
  uncertain:'待核对 Hi3D 任务',reconcile_queue:'等待核对',reconcile_work:'正在核对'
};
let active=new URLSearchParams(location.search).get('job') || localStorage.getItem('p3cActive');
let shown='', listHash='', busy=false, noticeTimer;
const e=(type,text,cls)=>{
  const element=document.createElement(type);
  if (text!==undefined) element.textContent=text;
  if (cls) element.className=cls;
  return element;
};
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
function card(title) {
  const x=e('section',undefined,'card');
  x.append(e('h2',title));
  return x;
}
function fmtTime(seconds) {
  const mm=Math.round(seconds/60);
  return Math.floor(mm/60)+' 小时 '+(mm%60)+' 分钟';
}
function label(key,value,min,max,step) {
  const field=e('input');
  field.type='number';field.name=key;field.value=value;field.min=min;field.max=max;field.step=step;field.required=true;
  return field;
}
function colorSwatch(hex) {
  const s=e('span',undefined,'swatch');s.style.backgroundColor=hex;return s;
}
function addLink(node,url,text) {
  if (!url) return;
  const a=e('a',text,'action-link secondary');a.href=url;node.append(a);
}
function button(label,func,secondary=false) {
  const b=e('button',label,secondary?'secondary':undefined);b.type='button';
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
function addFigure(parent,path,caption) {
  if(!path)return;
  const f=e('figure');
  const img=e('img');img.src=path;img.alt=caption;
  f.append(img,e('figcaption',caption));parent.append(f);
}
function settingsCard(j) {
  const c=card('模型参数');
  const form=e('form'), columns=e('div',undefined,'columns');
  for (const [title,k,min,max,step] of [['目标高度（mm）','height_mm',15,250,.5],['切底（mm）','cut_mm',0,5,.1],['颜色上限','max_colors',1,5,1],['小色阈值（%）','min_percent',0,2,.1]]) {
    const l=e('label',title);
    l.append(label(k,j.settings[k],min,max,step));columns.append(l);
  }
  const pose=e('select');
  for(const [value,title] of [['auto','自动摆正'],['source','沿用原姿态'],['manual','手动调整']]){
    const option=e('option',title);option.value=value;pose.append(option);
  }
  pose.value=j.settings.pose_mode??'auto';
  const poseLabel=e('label','摆放方式');poseLabel.append(pose);columns.append(poseLabel);
  const pitch=label('pitch_deg',j.settings.pitch_deg??0,-35,35,.5);
  const roll=label('roll_deg',j.settings.roll_deg??0,-35,35,.5);
  const pitchLabel=e('label','前后俯仰（°）'), rollLabel=e('label','左右侧倾（°）');
  pitchLabel.append(pitch);rollLabel.append(roll);columns.append(pitchLabel,rollLabel);
  const updateTilt=()=>{pitch.disabled=roll.disabled=pose.value!=='manual';};
  pose.addEventListener('change',updateTilt);updateTilt();
  form.append(columns);
  if(j.model?.raw_colors?.length) {
    const d=e('details'),swatches=e('div',undefined,'colors');d.append(e('summary','锁定要保留的原色'));
    for(const color of j.model.raw_colors){
      const l=e('label'), input=e('input');input.type='checkbox';input.name='lock';input.value=color.hex;
      input.checked=j.settings.locked_colors.includes(color.hex);
      l.append(input,colorSwatch(color.hex),document.createTextNode(color.hex+' · '+color.percent.toFixed(2)+'%'));
      swatches.append(l);
    }
    d.append(swatches);form.append(d);
  }
  const b=e('button','应用参数并重新处理');b.type='submit';
  form.append(b);c.append(form);
  form.addEventListener('submit',async ev=>{
    ev.preventDefault();if(busy)return;
    busy=true;b.disabled=true;
    const data=new FormData(form);
    try{
      await act(j,'settings',{
        ...Object.fromEntries(['height_mm','cut_mm','max_colors','min_percent'].map(k=>[k,Number(data.get(k))])),
        pose_mode:pose.value,pitch_deg:Number(pitch.value),roll_deg:Number(roll.value),
        locked_colors:j.model?.raw_colors?data.getAll('lock'):j.settings.locked_colors
      });
    }catch(err){notice(err.message);}
    finally{busy=false;b.disabled=false;}
  });
  return c;
}
function render(j) {
  const detail=$('detail'), headline=e('section',undefined,'headline');
  headline.append(e('h2',j.name),e('span',stageNames[j.stage]??j.stage,'status'));
  const sections=[headline];
  if(j.error) {
    const c=card('任务提示');c.append(e('p',j.error,'error'));
    const actions=e('div',undefined,'actions');
    if(j.stage==='failed'&&/^(prepare|slice|generation_poll|multicolor_poll)_work$/.test(j.failedOp??'')) actions.append(button('重试当前步骤',()=>act(j,'retry')));
    if(j.stage==='failed'&&/(quote|submit)_work$/.test(j.failedOp??'')) actions.append(button('重新取报价',()=>act(j,'refresh_quote')));
    addLink(actions,j.artifacts['generated.glb'],'下载原始 GLB');
    c.append(actions);sections.push(c);
  }
  if(j.stage==='uncertain'){
    const c=card('核对原任务'), field=e('input');field.type='text';field.placeholder='Hi3D 任务 ID';field.setAttribute('aria-label','Hi3D 任务 ID');
    c.append(e('p','在 Hi3D 历史记录中找到本次提交的任务后，可以用原 ID 继续查询。'),field,button('恢复查询',()=>act(j,'reconcile',{taskId:field.value.trim()})));
    sections.push(c);
  }
  if(j.quote&&j.stage.startsWith('await_')&&j.stage.endsWith('_quote')){
    const c=card(j.quote.kind==='generation'?'Hi3D 建模报价':'Hi3D 多色处理报价');
    c.append(e('p',j.quote.points+' 积分 · '+new Date(j.quote.expires).toLocaleTimeString('zh-CN')+' 前有效'));
    const actions=e('div',undefined,'actions');
    actions.append(button('确认使用 '+j.quote.points+' 积分',()=>act(j,'quote',{quoteRef:j.quote.ref})),button('刷新过期报价',()=>act(j,'refresh_quote'),true));
    c.append(actions);sections.push(c);
  }
  if(j.progress!=null) {
    const c=card('Hi3D 处理进度');
    c.append(e('p',String(j.progress)+'%'));sections.push(c);
  }
  if(j.model) {
    const c=card('模型预览');const gallery=e('div',undefined,'views');
    for(const [file,name] of [['front','正面'],['side','侧面'],['back','背面'],['bottom',j.model.pose?'底面（绿色贴床）':'底面']])addFigure(gallery,j.artifacts[file+'.png'],name);
    c.append(gallery,e('p',j.model.dimensions_mm.join(' × ')+' mm · '+j.model.colors.length+' 色 · '+j.model.components+' 个连通网格','muted'));
    if(j.model.pose&&j.model.bed_contact){
      const {pitch_deg,roll_deg}=j.model.pose;
      const {span_mm,front_mm2,back_mm2}=j.model.bed_contact;
      c.append(e('p','俯仰 '+pitch_deg+'° · 侧倾 '+roll_deg+'° · 贴床 '+j.model.bed_area_mm2+' mm²（前 '+front_mm2+' / 后 '+back_mm2+'）· 接触跨度 '+span_mm.join(' × ')+' mm','muted'));
    }
    const colors=e('div',undefined,'colors');
    for(const color of j.model.colors){
      const row=e('div');row.append(colorSwatch(color.hex),document.createTextNode(color.hex+' · '+color.area_percent.toFixed(2)+'%'));
      colors.append(row);
    }
    c.append(colors);
    const actions=e('div',undefined,'actions');
    addLink(actions,j.artifacts['model.3mf'],'下载模型 3MF');
    if(j.stage==='await_model')actions.append(button('确认模型并切片',()=>act(j,'approve_model',{revision:j.revision,modelHash:j.modelHash})));
    c.append(actions);sections.push(c);
  }
  if(j.output){
    const c=card('切片结果');
    c.append(e('p',fmtTime(j.output.seconds)+' · '+j.output.grams.toFixed(2)+' g · '+j.output.filaments.length+' 路 PLA Basic'));
    c.append(e('p','P3C '+j.output.printer_id+' · 0.20 mm · 树状支撑 25°','muted'));
    const colors=e('div',undefined,'colors');
    for(const color of j.output.filaments){
      const row=e('div');row.append(colorSwatch(color.hex),document.createTextNode(color.hex+' · '+color.grams.toFixed(2)+' g'));colors.append(row);
    }
    c.append(colors);
    const figure=e('div',undefined,'figure-slice');addFigure(figure,j.artifacts['slice.png'],'切片缩略图');c.append(figure);
    const actions=e('div',undefined,'actions');
    if(j.stage==='await_export')actions.append(button('确认并解锁切片包',()=>act(j,'approve_export',{revision:j.revision,sliceHash:j.sliceHash})));
    else addLink(actions,j.artifacts['print.gcode.3mf'],'下载 P3C 切片包');
    c.append(actions,e('p','使用 Bambu Studio 核对实际料位后发送。','muted'));sections.push(c);
  }
  if(j.hasLocalModel&&['await_model','await_export','complete','failed'].includes(j.stage))sections.push(settingsCard(j));
  if(j.history?.length){
    const d=e('details',undefined,'card');d.append(e('summary','任务记录'));
    for(const event of j.history.slice(0,20))d.append(e('p',new Date(event.at).toLocaleTimeString('zh-CN')+' · '+(stageNames[event.stage]??event.stage)+(event.detail?' · '+event.detail:'')));
    sections.push(d);
  }
  detail.replaceChildren(...sections);
}
function updateList(list) {
  const key=JSON.stringify(list.map(j=>[j.id,j.stage,j.changed,active]));
  if(key===listHash)return;
  listHash=key;
  $('jobs').replaceChildren(...list.map(j=>{
    const b=button(j.name,async()=>{active=j.id;localStorage.setItem('p3cActive',active);shown='';await refresh(true);},true);
    b.setAttribute('aria-current',String(active===j.id));b.append(e('small',stageNames[j.stage]??j.stage));return b;
  }));
}
let fetching=false;
async function refresh(force=false) {
  if(fetching){if(force)shown='';return;}
  if(busy&&!force)return;
  fetching=true;
  try {
    const list=await api('/api/jobs');
    if(!list.some(j=>j.id===active))active=list[0]?.id;
    updateList(list);
    const row=list.find(j=>j.id===active);
    if(row&&(force||shown!==row.id+' '+row.changed)){
      const data=await api('/api/jobs/'+row.id);
      shown=data.id+' '+data.changed;render(data);
    }
  } catch(error){ if(force)notice(error.message); }
  finally{fetching=false;}
}
$('input').addEventListener('change',()=>{
  const file=$('input').files[0];
  $('filename').textContent=file?.name??'PNG、JPG、WebP、GLB、3MF';
  $('cloud-settings').hidden=!/\.(png|jpe?g|webp)$/i.test(file?.name??'');
});
$('new-job').addEventListener('submit',async ev=>{
  ev.preventDefault();const file=$('input').files[0];
  if(!file||busy)return;
  busy=true;$('create').disabled=true;
  try{
    const options=new FormData(ev.currentTarget);
    const job=await api('/api/jobs',{method:'POST',headers:{
      'X-P3C-Local':'1','X-P3C-Filename':encodeURIComponent(file.name),
      'X-P3C-Settings':JSON.stringify({model_type:options.get('model_type')}),'Content-Type':'application/octet-stream'
    },body:file});
    active=job.id;localStorage.setItem('p3cActive',active);shown='';
    await refresh(true);
  }catch(err){notice(err.message);}
  finally{busy=false;$('create').disabled=false;}
});
$('cloud').addEventListener('click',async()=>{
  $('cloud').disabled=true;
  try {await api('/api/hi3d/status');notice('Hi3D 已连接。');}
  catch(error){notice(error.message);}
  finally{$('cloud').disabled=false;}
});
refresh(true);
setInterval(refresh,1800);
