import http from 'node:http';
import path from 'node:path';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { data, openBlender, root } from './tools.mjs';
import { Jobs, hash, invalid, publicJob, settingsOf } from './jobs.mjs';
import { closeBridge, hi3d } from './hi3d.mjs';

const port=Number(process.env.P3C_PORT??8019);
const host='127.0.0.1:'+port;
const uploadKinds={
  '.png':['image/png',20], '.jpg':['image/jpeg',20], '.jpeg':['image/jpeg',20], '.webp':['image/webp',20],
  '.glb':[null,200], '.3mf':[null,200]
};
const staticFiles={'/':['index.html','text/html; charset=utf-8'],'/style.css':['style.css','text/css; charset=utf-8'],
  '/app.js':['app.js','text/javascript; charset=utf-8']};
await mkdir(path.join(data,'jobs'),{recursive:true});
const jobs=new Jobs();

function send(res, status, result) {
  const body=JSON.stringify(result);
  res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
  res.end(body);
}

async function streamFile(res, file, contentType, fileName) {
  const size=(await stat(file).catch(()=>{throw invalid('文件暂不可用。',404);})).size;
  const disposition=fileName?{'content-disposition':'attachment; filename="'+fileName+'"'}:{};
  res.writeHead(200,{'content-length':size,'content-type':contentType,'cache-control':'no-store',...disposition});
  await pipeline(createReadStream(file),res);
}

async function readBody(req, limit=32768) {
  let size=0;
  const chunks=[];
  for await (const chunk of req) {
    size+=chunk.length;
    if (size>limit) throw invalid('请求内容过大。',413);
    chunks.push(chunk);
  }
  if (!size) return {};
  try {return JSON.parse(Buffer.concat(chunks).toString('utf8'));}
  catch {throw invalid('请求数据不是有效 JSON。');}
}

export function validSignature(ext, b) {
  if (ext==='.glb') return b.length>=12&&b.toString('ascii',0,4)==='glTF'&&b.readUInt32LE(4)===2;
  if (ext==='.3mf') return b.length>=4&&b.readUInt32LE(0)===0x04034b50;
  if (ext==='.png') return b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
  if (ext==='.webp') return b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP';
  return b.subarray(0,3).equals(Buffer.from('ffd8ff','hex'));
}

async function addJob(req) {
  let name, settings;
  try {
    name=decodeURIComponent(req.headers['x-p3c-filename']??'');
    settings=settingsOf(JSON.parse(req.headers['x-p3c-settings']??'{}'));
  } catch(error) {
    throw error.status?error:invalid('上传的文件名或设置不合法。');
  }
  if (!name||name.length>200||/[\\/\x00-\x1f]/.test(name)) throw invalid('请使用有效的文件名。');
  const ext=path.extname(name).toLowerCase();
  if (!uploadKinds[ext]) throw invalid('支持 PNG、JPG、WebP、分色 GLB 或 3MF。');
  const [mime,mib]=uploadKinds[ext];
  const limit=mib*1024*1024;
  if (Number(req.headers['content-length'])>limit) throw invalid('文件超过 '+mib+' MiB。',413);
  const id=randomUUID(), folder=path.join(data,'jobs',id), source='input'+ext;
  await mkdir(folder);
  const file=path.join(folder,source);
  let size=0;
  try {
    await pipeline(req,new Transform({transform(chunk,_encoding,callback){
      size+=chunk.length;
      if(size>limit)callback(invalid('文件超过 '+mib+' MiB。',413));
      else callback(null,chunk);
    }}),createWriteStream(file,{flags:'wx'}));
    const reader=await open(file);
    const header=Buffer.alloc(12);
    let bytesRead;
    try {({bytesRead}=await reader.read(header,0,12,0));}finally{await reader.close();}
    if (!validSignature(ext,header.subarray(0,bytesRead))) throw invalid('文件内容和扩展名不匹配。');
    return jobs.create(id,name,source,mime,settings,await hash(file));
  } catch(error) {
    const {rm}=await import('node:fs/promises');
    await rm(file,{force:true}).catch(()=>{});
    await (await import('node:fs/promises')).rmdir(folder).catch(()=>{});
    throw error;
  }
}

async function artifact(res,id,file,version) {
  const job=jobs.get(id);
  if (Number(version)!==job.revision) throw invalid('文件版本已更新。',409);
  const available=publicJob(job).artifacts;
  if (!Object.hasOwn(available,file)) throw invalid('尚未生成或审批该文件。',404);
  const from=file==='edit.png'?path.join(data,'jobs',id,'edit','overlay.png'):path.join(data,'jobs',id,file==='generated.glb'?'':job.folder,file);
  if (file==='print.gcode.3mf') {
    if (await hash(from)!==job.approvedExport) throw invalid('切片包发生变化，导出已暂停。',409);
  }
  if (file==='model.3mf' && await hash(from)!==job.modelHash) throw invalid('模型文件发生变化。',409);
  const isImage=file.endsWith('.png');
  return streamFile(res,from,isImage?'image/png':'application/octet-stream',isImage?null:file);
}

async function route(req,res) {
  if (req.headers.host!==host) return send(res,421,{error:'请使用本机工作台地址。'});
  const origin=req.headers.origin;
  if (origin&&origin!=='http://'+host) return send(res,403,{error:'仅接受本地工作台请求。'});
  if (req.method==='POST'&&req.headers['x-p3c-local']!=='1') return send(res,403,{error:'缺少本地操作标记。'});
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  const url=new URL(req.url,'http://'+host);
  const pathname=url.pathname;
  if (req.method==='GET'&&Object.hasOwn(staticFiles,pathname)) {
    const [name,type]=staticFiles[pathname];
    return streamFile(res,path.join(root,'web',name),type);
  }
  if (pathname==='/api/health'&&req.method==='GET') return send(res,200,{local:true,hi3dConfigured:!!process.env.P3C_CODEX});
  if (pathname==='/api/hi3d/status'&&req.method==='GET') {
    await hi3d('get_capabilities',{});
    return send(res,200,{connected:true});
  }
  if (pathname==='/api/jobs'&&req.method==='GET') return send(res,200,jobs.list());
  if (pathname==='/api/jobs'&&req.method==='POST') return send(res,201,publicJob(await addJob(req)));
  const matching=pathname.match(/^\/api\/jobs\/([a-f0-9-]{36})(?:\/(.*))?$/);
  if (!matching) throw invalid('未找到页面。',404);
  const [,id,action]=matching;
  if (req.method==='GET'&&!action) return send(res,200,{...publicJob(jobs.get(id)),history:jobs.history(id)});
  if (req.method==='GET'&&action?.startsWith('artifact/')) return artifact(res,id,action.slice(9),url.searchParams.get('r'));
  if (req.method==='POST'&&action==='brush') return send(res,201,publicJob(await jobs.createEdit(id,await readBody(req,3*1024*1024))));
  if (req.method==='GET'&&action==='edit_request') return send(res,200,jobs.editRequest(id));
  if (req.method==='POST'&&action==='edit_done') return send(res,200,publicJob(await jobs.editDone(id)));
  if (req.method==='POST'&&action==='open_blender') {
    const request=jobs.editRequest(id);
    if (request.stage!=='await_edit') throw invalid('圈选区域定位完成后才能打开。',409);
    return send(res,200,await openBlender(request.files.model_glb));
  }
  if (req.method==='POST'&&action) return send(res,200,publicJob(jobs.action(id,action,await readBody(req))));
  throw invalid('未知任务操作。',404);
}

const server=http.createServer((req,res)=>route(req,res).catch(error=>{
  if (res.headersSent || res.destroyed) return;
  const message=String(error.message??'无法完成请求。').replace(/https?:\/\/\S+/g,'[链接已隐藏]');
  send(res,error.status??500,{error:message});
}));
server.requestTimeout=180000;
let running=false, timer;
server.listen(port,'127.0.0.1',()=>{
  jobs.recover();
  console.log('P3C 工作台 http://'+host);
  timer=setInterval(()=>{
    if (running) return;
    const task=jobs.next();
    if (!task) return;
    running=true;
    jobs.execute(task).catch(error=>console.error('任务状态保存失败',error.message)).finally(()=>{running=false;});
  },500);
});
function stop() {
  clearInterval(timer);
  closeBridge();
  server.close();
  if (!running) jobs.db.close();
  process.exit();
}
process.once('SIGINT',stop);
process.once('SIGTERM',stop);
