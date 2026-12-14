import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { data, editPrepare, prepare, slice } from './tools.mjs';
import { hi3d, quoteGeneration, quoteMulticolor, downloadGlb, findGlb } from './hi3d.mjs';

export function invalid(message, status=400) { return Object.assign(new Error(message),{status}); }
export function settingsOf(input={}) {
  const height=Number(input.height_mm??70), cut=Number(input.cut_mm??1);
  const max=Number(input.max_colors??5), min=Number(input.min_percent??1);
  const poseMode=input.pose_mode??'auto', pitch=Number(input.pitch_deg??0), roll=Number(input.roll_deg??0);
  if (!Number.isFinite(height)||height<15||height>250||!Number.isFinite(cut)||cut<0||cut>5||
      !Number.isInteger(max)||max<1||max>5||!Number.isFinite(min)||min<0||min>2) {
    throw invalid('高度须为 15–250 mm，切底 0–5 mm，颜色上限 1–5，小色阈值 0–2%。');
  }
  if (!['flash','quality','master'].includes(input.model_type??'flash')) throw invalid('支持极速、高质或大师档。');
  if (!['auto','source','manual'].includes(poseMode)||!Number.isFinite(pitch)||!Number.isFinite(roll)||Math.abs(pitch)>35||Math.abs(roll)>35)
    throw invalid('请选择有效的摆放方式。手动俯仰和侧倾范围为 −35° 到 35°。');
  if (input.locked_colors!==undefined && !Array.isArray(input.locked_colors)) throw invalid('锁色必须为颜色列表。');
  const locks=[...new Set((input.locked_colors??[]).map(c=>String(c).toUpperCase()))];
  if (locks.length>max||locks.some(c=>!/^#[A-F0-9]{6}$/.test(c))) throw invalid('锁色必须是有效颜色且不能超过颜色上限。');
  return {height_mm:height,cut_mm:cut,max_colors:max,min_percent:min,model_type:input.model_type??'flash',locked_colors:locks,
    pose_mode:poseMode,pitch_deg:pitch,roll_deg:roll};
}
export const idFormat=/^[a-f0-9-]{36}$/;
export const brushViews=['front','side','back','bottom'];
const brushStages=['await_model','await_export','complete'];
const editFiles=['base.glb','overlay.png','view.png','mask.png'];
const mib=1024*1024;

export function brushRequest(body={}) {
  const view=body.view, prompt=typeof body.prompt==='string'?body.prompt.trim():'';
  if (!brushViews.includes(view)) throw invalid('请在正面、侧面、背面或底面视图上圈选。');
  if (!prompt||prompt.length>1000) throw invalid('请写下修改要求（1000 字以内）。');
  const match=/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(body.mask??'');
  const mask=match?Buffer.from(match[1],'base64'):null;
  if (!mask||mask.length>2*mib||!mask.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) throw invalid('圈选遮罩无效，请重新圈选。');
  return {view,prompt,mask};
}
const inProgress=['edit_work','prepare_work','slice_work','generation_quote_work','multicolor_quote_work','generation_submit_work','multicolor_submit_work','generation_poll_work','multicolor_poll_work','reconcile_work'];
const ready=['edit_queue','prepare_queue','slice_queue','generation_quote_queue','multicolor_quote_queue','generation_submit_queue','multicolor_submit_queue','generation_poll_queue','multicolor_poll_queue','reconcile_queue'];
const paid=new Set(['generation_submit_work','multicolor_submit_work']);
const knownStatuses=new Set(['succeeded','success','completed']);
const endedStatuses=new Set(['failed','cancelled','canceled','error']);

export function hash(file) {
  return new Promise((resolve,reject)=>{
    const sum=createHash('sha256');
    const stream=createReadStream(file);
    stream.on('error',reject);
    stream.on('data',chunk=>sum.update(chunk));
    stream.on('end',()=>resolve(sum.digest('hex')));
  });
}

function cleanMessage(error) {
  return String(error?.message??error).replace(/https?:\/\/\S+/g,'[链接已隐藏]').slice(0,2200);
}

export class Jobs {
  constructor() {
    this.db=new DatabaseSync(path.join(data,'jobs.sqlite'));
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
    this.db.exec('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, stage TEXT NOT NULL, changed INTEGER NOT NULL, due INTEGER NOT NULL, snapshot TEXT NOT NULL); CREATE INDEX IF NOT EXISTS queue ON jobs(stage,due); CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, job_id TEXT REFERENCES jobs(id), at INTEGER, stage TEXT, detail TEXT);');
  }
  recover() {
    for (const row of this.db.prepare('SELECT snapshot FROM jobs').all()) {
      const job=JSON.parse(row.snapshot);
      if (!inProgress.includes(job.stage)) continue;
      if (paid.has(job.stage)) this.update(job,'uncertain',{uncertainKind:job.stage.split('_')[0],error:'提交时服务被中断。请先到 Hi3D 核对任务记录，避免重复扣费。'});
      else this.update(job,job.stage.replace(/_work$/,'_queue'),{},'重启后恢复');
    }
  }
  get(id) {
    if (!idFormat.test(id)) throw invalid('任务不存在。',404);
    const row=this.db.prepare('SELECT snapshot FROM jobs WHERE id=?').get(id);
    if (!row) throw invalid('任务不存在。',404);
    return JSON.parse(row.snapshot);
  }
  list() {
    return this.db.prepare('SELECT snapshot FROM jobs ORDER BY changed DESC LIMIT 100').all().map(row=>{
      const {id,name,stage,changed,revision,progress,output,model,edit,parent}=JSON.parse(row.snapshot);
      return {id,name,stage,changed,revision,progress,colors:model?.colors.length,seconds:output?.seconds,grams:output?.grams,
        parent:parent??null,editReady:!!edit?.selection,prompt:edit?.prompt};
    });
  }
  history(id) {
    return this.db.prepare('SELECT at,stage,detail FROM events WHERE job_id=? ORDER BY seq DESC LIMIT 40').all(id);
  }
  next() {
    const row=this.db.prepare('SELECT snapshot FROM jobs WHERE stage IN ('+ready.map(()=>'?').join(',')+') AND due<=? ORDER BY changed LIMIT 1').get(...ready,Date.now());
    return row?JSON.parse(row.snapshot):null;
  }
  // A brush edit becomes a child job. The parent stays untouched; the child carries the
  // circled area and the request until an AI returns an edited model.
  async createEdit(parentId, body) {
    const parent=this.get(parentId);
    if (!brushStages.includes(parent.stage)||!parent.folder||!parent.model) throw invalid('模型处理完成后才能用画笔修改。',409);
    const {view,prompt,mask}=brushRequest(body);
    const from=path.join(data,'jobs',parent.id,parent.folder);
    if (await hash(path.join(from,'model.3mf'))!==parent.modelHash) throw invalid('模型文件发生变化，请重新处理后再修改。',409);
    const id=randomUUID(), edit=path.join(data,'jobs',id,'edit');
    await mkdir(edit,{recursive:true});
    await copyFile(path.join(from,'model.3mf'),path.join(edit,'base.3mf'));
    await copyFile(path.join(from,view+'.png'),path.join(edit,'view.png'));
    await writeFile(path.join(edit,'mask.png'),mask);
    const reference=parent.mime?path.join('jobs',parent.id,parent.input):parent.edit?.reference??null;
    const now=Date.now();
    const settings={...parent.settings,cut_mm:0,pose_mode:'source',pitch_deg:0,roll_deg:0,locked_colors:[]};
    const job={id,name:parent.name.replace(/( · 修改 \d+)?$/,'')+' · 修改 '+(this.children(parent.id)+1),stage:'edit_queue',created:now,changed:now,due:now,
      revision:1,input:null,mime:null,source:null,settings,cloud:{},spend:[],parent:parent.id,
      edit:{prompt,view,parentName:parent.name,parentRevision:parent.revision,reference,selection:null}};
    this.db.prepare('INSERT INTO jobs VALUES (?,?,?,?,?)').run(id,job.stage,now,now,JSON.stringify(job));
    this.db.prepare('INSERT INTO events(job_id,at,stage,detail) VALUES (?,?,?,?)').run(id,now,job.stage,'画笔修改：'+prompt.slice(0,80));
    return job;
  }
  children(parentId) {
    return this.db.prepare("SELECT count(*) AS n FROM jobs WHERE json_extract(snapshot,'$.parent')=?").get(parentId).n;
  }
  editRequest(id) {
    const job=this.get(id);
    if (!job.edit) throw invalid('这个任务不是画笔修改。',404);
    const dir=path.join(data,'jobs',id,'edit');
    return {job_id:id,stage:job.stage,prompt:job.edit.prompt,view:job.edit.view,parent:job.parent,parent_name:job.edit.parentName,
      selection:job.edit.selection,
      files:{model_glb:path.join(dir,'base.glb'),overlay_png:path.join(dir,'overlay.png'),view_png:path.join(dir,'view.png'),
        reference_image:job.edit.reference?path.join(data,job.edit.reference):null},
      output_glb:path.join(dir,'edited.glb')};
  }
  async editDone(id) {
    const job=this.get(id);
    if (job.stage!=='await_edit') throw invalid('这个任务当前不在等待 AI 修改。',409);
    const file=path.join(data,'jobs',id,'edit','edited.glb');
    const info=await stat(file).catch(()=>null);
    if (!info?.isFile()) throw invalid('还没有找到修改后的模型：'+file,409);
    if (info.size>200*mib) throw invalid('修改后的模型超过 200 MiB。',413);
    const head=(await readFile(file)).subarray(0,12);
    if (head.toString('ascii',0,4)!=='glTF'||head.readUInt32LE(4)!==2) throw invalid('修改结果必须是 GLB 文件。');
    return this.update(job,'prepare_queue',{source:'edit/edited.glb',sourceHash:await hash(file),error:null},'AI 已提交修改结果');
  }

  create(id, name, source, mime, settings, sha256) {
    const now=Date.now(), image=!!mime;
    const stage=image?'generation_quote_queue':'prepare_queue';
    const job={id,name,stage,created:now,changed:now,due:now,revision:1,input:source,mime,
      source:image?null:source,inputHash:sha256,settings, cloud:{}, spend:[]};
    this.db.prepare('INSERT INTO jobs VALUES (?,?,?,?,?)').run(id,stage,now,now,JSON.stringify(job));
    return job;
  }
  update(job, stage, fields={}, detail='') {
    const now=Date.now();
    const updated={...job, ...fields, stage,changed:now,due:fields.due??now};
    this.db.exec('BEGIN');
    try {
      this.db.prepare('UPDATE jobs SET stage=?,changed=?,due=?,snapshot=? WHERE id=?')
        .run(stage,now,updated.due,JSON.stringify(updated),job.id);
      if (stage!==job.stage || detail) this.db.prepare('INSERT INTO events(job_id,at,stage,detail) VALUES (?,?,?,?)').run(job.id, now, stage, detail);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return updated;
  }

  action(id, kind, body={}) {
    const job=this.get(id);
    if (kind==='settings') {
      if (!job.source || !['await_model','await_export','complete','failed','prepare_queue','slice_queue'].includes(job.stage)) throw invalid('当前阶段不能更新参数。',409);
      const settings=settingsOf({...job.settings,...body});
      return this.update(job,'prepare_queue',{revision:job.revision+1,settings,folder:null,model:null,output:null,quote:null,
        modelHash:null,sliceHash:null,approvedModel:null,approvedExport:null,error:null});
    }
    if (kind==='quote') {
      if (!['await_generation_quote','await_multicolor_quote'].includes(job.stage)) throw invalid('没有可确认的报价。',409);
      if (body.quoteRef!==job.quote.ref) throw invalid('报价已经变化，请重新查看。',409);
      if (Date.now()>=Date.parse(job.quote.expires)) throw invalid('报价已过期，请刷新。',409);
      return this.update(job,job.quote.kind+'_submit_queue',{error:null,failedOp:null});
    }
    if (kind==='refresh_quote') {
      const phase=job.quote?.kind??job.failedOp?.split('_')[0];
      const quoteVisible=['await_generation_quote','await_multicolor_quote'].includes(job.stage);
      const knownRejection=job.stage==='failed' && /^(generation|multicolor)_(quote|submit)_work$/.test(job.failedOp??'');
      if (!['generation','multicolor'].includes(phase) || (!quoteVisible && !knownRejection)) {
        throw invalid('当前没有可刷新的报价。',409);
      }
      if (job.quote && job.stage!=='failed' && Date.now()<Date.parse(job.quote.expires)) throw invalid('当前报价仍有效。',409);
      return this.update(job,phase+'_quote_queue',{quote:null,error:null});
    }
    if (kind==='approve_model') {
      if (job.stage!=='await_model'||body.revision!==job.revision||body.modelHash!==job.modelHash)
        throw invalid('模型版本或审批状态已变化。',409);
      return this.update(job,'slice_queue',{approvedModel:job.modelHash,error:null});
    }
    if (kind==='approve_export') {
      if (job.stage!=='await_export'||body.revision!==job.revision||body.sliceHash!==job.sliceHash)
        throw invalid('切片版本或审批状态已变化。',409);
      return this.update(job,'complete',{approvedExport:job.sliceHash,error:null});
    }
    if (kind==='cancel_edit') {
      if (!job.edit||!['edit_queue','await_edit'].includes(job.stage)&&!(job.stage==='failed'&&job.failedOp==='edit_work'))
        throw invalid('当前不能取消这次修改。',409);
      return this.update(job,'failed',{failedOp:'edit_cancelled',error:'已取消这次画笔修改，原模型没有变化。'});
    }
    if (kind==='retry') {
      if (job.stage!=='failed'||!['edit_work','prepare_work','slice_work','generation_poll_work','multicolor_poll_work'].includes(job.failedOp))
        throw invalid('请按当前错误提示处理。',409);
      return this.update(job,job.failedOp.replace(/_work$/,'_queue'),{error:null,pollErrors:0});
    }
    if (kind==='reconcile') {
      if (job.stage!=='uncertain'||!/^[a-f0-9]{32}$/i.test(body.taskId??'')) throw invalid('需要确认账号中的原任务 ID。');
      return this.update(job,'reconcile_queue',{reconcileId:body.taskId,error:null});
    }
    throw invalid('未知任务操作。',404);
  }

  async execute(queued) {
    let job=this.update(queued,queued.stage.replace(/_queue$/,'_work'));
    const folder=path.join(data,'jobs',job.id);
    try {
      switch (job.stage) {
        case 'edit_work': {
          const selection=await editPrepare(path.join(folder,'edit'),job.edit.view);
          return this.update(job,'await_edit',{edit:{...job.edit,selection},error:null});
        }
        case 'prepare_work': {
          const sub='rev-'+job.revision+'-'+randomUUID();
          const where=path.join(folder,sub);
          const model=await prepare(path.join(folder,job.source),where,job.settings);
          const modelHash=await hash(path.join(where,'model.3mf'));
          return this.update(job,'await_model',{folder:sub,model,modelHash,error:null,output:null});
        }
        case 'slice_work': {
          const where=path.join(folder,job.folder);
          if (job.approvedModel!==job.modelHash || await hash(path.join(where,'model.3mf'))!==job.modelHash) {
            throw new Error('已审批的模型文件发生变化，请重新处理和审核。');
          }
          const output=await slice(where);
          const sliceHash=await hash(path.join(where,'print.gcode.3mf'));
          return this.update(job,'await_export',{output,sliceHash,error:null});
        }
        case 'generation_quote_work': {
          const quote=await quoteGeneration(path.join(folder,job.input),job.mime,job.settings.model_type);
          return this.quote(job,'generation',quote);
        }
        case 'multicolor_quote_work': {
          const quote=await quoteMulticolor(job.cloud.generation,path.join(folder,'generated.glb'));
          return this.quote(job,'multicolor',quote);
        }
        case 'generation_submit_work':
        case 'multicolor_submit_work': {
          const phase=job.stage.split('_')[0];
          if (!job.quote?.id || Date.now()>=Date.parse(job.quote.expires)) {
            return this.update(job,'await_'+phase+'_quote',{error:'报价已过期，请刷新并重新确认。'});
          }
          const result=await hi3d(phase==='generation'?'create_generation':'create_multicolor',{quote_id:job.quote.id,confirmed:true});
          if (!result.task_id) throw new Error('未收到任务 ID，提交结果未知。');
          return this.submitted(job,phase,result.task_id,result.next_poll_after);
        }
        case 'reconcile_work': {
          try {
            const prior=await hi3d('get_task',{task_id:job.reconcileId});
            const isMulticolor=(prior.parameters?.scene==='multi-color-print'||String(prior.summary??'').includes('模型多色'));
            if (prior.task_type!=='model3d'||isMulticolor!==(job.uncertainKind==='multicolor')) throw new Error('该任务和正在核对的阶段不匹配。');
            return this.submitted(job,job.uncertainKind,job.reconcileId,prior.next_poll_after);
          } catch(error) {return this.update(job,'uncertain',{error:cleanMessage(error)});}
        }
        case 'generation_poll_work':
        case 'multicolor_poll_work': {
          const phase=job.stage.split('_')[0], id=job.cloud[phase];
          const result=await hi3d('get_task',{task_id:id});
          if (endedStatuses.has(result.status)) return this.update(job,'failed',{failedOp:'remote_terminal',error:'Hi3D 任务已结束：'+(result.error?.message??result.status)+'。请在 Hi3D 核对账单。'});
          if (!knownStatuses.has(result.status)) return this.update(job,phase+'_poll_queue',{
            due:Date.now()+Math.max(10,result.next_poll_after??10)*1000,progress:result.progress,pollErrors:0});
          const outputs=await hi3d('get_task_outputs',{task_id:id});
          const asset=findGlb(outputs);
          const filename=phase==='generation'?'generated.glb':'segmented.glb';
          const dest=path.join(folder,filename);
          // A restart after the download can reuse the already written artifact.
          if (!(await stat(dest).catch(()=>null))) await downloadGlb(asset,dest);
          if (phase==='generation') return this.update(job,'multicolor_quote_queue',{progress:null,pollErrors:0,error:null});
          return this.update(job,'prepare_queue',{source:filename,sourceHash:await hash(dest),progress:null,pollErrors:0,error:null});
        }
      }
      throw new Error('Unknown worker stage');
    } catch (error) {
      if (paid.has(job.stage)) {
        if (['QUOTE_EXPIRED','INSUFFICIENT_POINTS','INPUT_REJECTED'].includes(error.serviceCode))
          return this.update(job,'failed',{failedOp:job.stage,error:cleanMessage(error)});
        return this.update(job,'uncertain',{uncertainKind:job.stage.split('_')[0],error:cleanMessage(error)+'。先核对 Hi3D 历史任务。'});
      }
      if (job.stage.endsWith('_poll_work')&&(job.pollErrors??0)<2) {
        return this.update(job,job.stage.replace(/_work$/,'_queue'),{pollErrors:(job.pollErrors??0)+1,due:Date.now()+20000,error:cleanMessage(error)});
      }
      return this.update(job,'failed',{failedOp:job.stage,error:cleanMessage(error)});
    }
  }
  quote(job,kind,result) {
    const expires=Date.parse(result.expires_at);
    if (!result.quote_id||!result.can_submit||!Number.isFinite(result.estimated_points)||!Number.isFinite(expires)||expires<=Date.now()) {
      throw new Error(result.message??'Hi3D 未返回可提交的报价，请检查积分或素材。');
    }
    return this.update(job,'await_'+kind+'_quote',{quote:{kind,id:result.quote_id,ref:randomUUID(),points:result.estimated_points,expires:result.expires_at},error:null,failedOp:null});
  }
  submitted(job,phase,taskId,next) {
    return this.update(job,phase+'_poll_queue',{cloud:{...job.cloud,[phase]:taskId},quote:null,progress:0,
      spend:[...job.spend,{phase,taskId,quotedPoints:job.quote?.points??null}],
      due:Date.now()+Math.max(10,next??10)*1000,error:null,pollErrors:0});
  }
}

export function publicJob(job) {
  const {id,name,stage,created,changed,revision,settings,model,output,modelHash,sliceHash,error,progress,cloud,spend,mime,failedOp}=job;
  const quote=job.quote ? (({kind,ref,points,expires})=>({kind,ref,points,expires}))(job.quote) : null;
  const artifacts={};
  if (model && job.folder) {
    for (const file of ['front.png','side.png','back.png','bottom.png','model.3mf']) artifacts[file]='/api/jobs/'+id+'/artifact/'+file+'?r='+revision;
  }
  if (output && job.folder) artifacts['slice.png']='/api/jobs/'+id+'/artifact/slice.png?r='+revision;
  if (stage==='complete' && job.approvedExport===sliceHash) artifacts['print.gcode.3mf']='/api/jobs/'+id+'/artifact/print.gcode.3mf?r='+revision;
  if (job.edit?.selection) artifacts['edit.png']='/api/jobs/'+id+'/artifact/edit.png?r='+revision;
  if (job.cloud.generation) artifacts['generated.glb']='/api/jobs/'+id+'/artifact/generated.glb?r='+revision;
  return {id,name,stage,created,changed,revision,settings,model,output,modelHash,sliceHash,error,progress,cloud,spend,
    quote,artifacts,failedOp,hasLocalModel:!!job.source,inputKind:mime?'image':job.edit?'edit':'model',parent:job.parent??null,
    edit:job.edit?{prompt:job.edit.prompt,view:job.edit.view,parentName:job.edit.parentName,selection:job.edit.selection}:null};
}
