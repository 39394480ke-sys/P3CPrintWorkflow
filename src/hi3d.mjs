import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { open, readFile, rename, rm, stat } from 'node:fs/promises';
import { run } from './tools.mjs';

function executable() {
  if (!process.env.P3C_CODEX) throw new Error('请通过 launch.ps1 启动以连接本机 Codex OAuth');
  return process.env.P3C_CODEX;
}

function messageOf(error) {
  return String(error).replace(/https?:\/\/\S+/g, '[链接已隐藏]').slice(0,900);
}

let active;
async function openBridge() {
  const process = spawn(executable(), ['app-server'], {windowsHide:true, stdio:['pipe','pipe','ignore'], cwd:undefined});
  const pending = new Map();
  let next = 0;
  const close = error => {
    active = undefined;
    for (const p of pending.values()) { clearTimeout(p.timeout); p.reject(error); }
    pending.clear();
  };
  process.stdin.on('error', close);
  process.once('error', close);
  process.once('exit', () => close(new Error('Codex MCP 连接已关闭')));
  createInterface({input:process.stdout}).on('line', line => {
    let m;
    try { m=JSON.parse(line); } catch { return; }
    const p=pending.get(m.id);
    if (!p || m.method) return;
    pending.delete(m.id);
    clearTimeout(p.timeout);
    if (m.error) p.reject(new Error(messageOf(m.error.message)));
    else p.resolve(m.result);
  });
  const req = (method, params) => new Promise((resolve,reject) => {
    const id=++next;
    const timeout=setTimeout(() => {
      pending.delete(id);
      process.kill();
      reject(new Error('Hi3D MCP 请求超时'));
    }, 150000);
    pending.set(id,{resolve,reject,timeout});
    process.stdin.write(JSON.stringify({id,method,params})+'\n');
  });
  try {
    await req('initialize',{clientInfo:{name:'p3c_print_workflow',version:'1.0.0'}});
    process.stdin.write('{"method":"initialized"}\n');
    const thread=await req('thread/start',{ephemeral:true});
    if (!thread?.thread?.ephemeral) throw new Error('MCP 客户端未得到临时会话');
    return {process,req,threadId:thread.thread.id};
  } catch (error) { process.kill(); throw error; }
}

export function closeBridge() {
  active?.then(b => b.process.kill()).catch(()=>{});
}

export async function hi3d(tool, args) {
  active ??= openBridge().catch(error => { active=undefined; throw error; });
  const { req, threadId }=await active;
  const raw=await req('mcpServer/tool/call',{threadId,server:'hi3d',tool,arguments:args});
  const result=raw.result ?? raw;
  const object=result.structuredContent ?? JSON.parse(result.content?.find(c=>c.type==='text')?.text ?? '{}');
  if (result.isError || object.code && !object.view && !object.task_id) {
    throw Object.assign(new Error(messageOf(object.message ?? object.code ?? 'Hi3D 请求失败')),{serviceCode:object.code});
  }
  return object;
}

export async function uploadImage(file, mime) {
  const input=await hi3d('upload_input',{image_base64:(await readFile(file)).toString('base64'),mime_type:mime});
  if (!input.file_token) throw new Error('Hi3D 没有返回图片令牌');
  return input.file_token;
}

export async function quoteGeneration(file, mime, modelType) {
  const fileToken=await uploadImage(file,mime);
  return hi3d('quote_generation',{file_tokens:[fileToken],version:'v3.0',model_type:modelType,
    generation_type:'model_with_texture',pbr:true,license:'private'});
}

export async function downloadGlb(asset, target) {
  const url = new URL(asset.url);
  if (url.protocol !== 'https:' || url.username || url.password ||
      !['hitem3dstatic.zaohaowu.net','www.hi3d.ai','agent.hi3d.ai'].includes(url.hostname)) {
    throw new Error('Hi3D 返回了不在许可范围内的下载地址');
  }
  const partial=target+'.partial';
  try {
    await run('curl.exe',['-fsS','--proto','=https','--max-time','100','--max-filesize','209715200','--output',partial,url.href],undefined,110000);
    const file=await open(partial,'r');
    const magic=Buffer.alloc(4);
    try { await file.read(magic,0,4,0); } finally { await file.close(); }
    if ((await stat(partial)).size < 12 || magic.toString() !== 'glTF') {
      throw new Error('下载的模型不是有效的 GLB 文件');
    }
    await rename(partial,target);
  } catch(error) {
    await rm(partial,{force:true});
    throw new Error('下载 Hi3D 模型失败。'+messageOf(error.message));
  }
}

export function findGlb(result) {
  const glbs=(result.assets??[]).filter(a=>String(a.format).toUpperCase()==='GLB' && typeof a.url==='string' && a.url.trim());
  const asset=glbs.find(a=>!a.url.includes('/preview/'))??glbs[0];
  if (!asset) throw new Error('Hi3D 没有返回可下载的 GLB 模型');
  return asset;
}

export async function quoteMulticolor(taskId, localCopy) {
  try { return await hi3d('quote_multicolor',{model_task_id:taskId,license:'private'}); }
  catch (error) { if (error.serviceCode!=='INPUT_REJECTED') throw error; }
  const found=findGlb(await hi3d('get_task_outputs',{task_id:taskId}));
  try { return await hi3d('quote_multicolor',{model_url:found.url,license:'private'}); }
  catch (error) { if (error.serviceCode!=='INPUT_REJECTED') throw error; }
  if ((await stat(localCopy)).size > 20*1024*1024) throw new Error('源站拒绝了下载地址。本地模型仍可下载，请在 Hi3D 网页处理后导入分色文件。');
  const input=await hi3d('upload_model',{filename:'model.glb',model_base64:(await readFile(localCopy)).toString('base64')});
  const token=input.model_file_token??input.file_token;
  if (!token) throw new Error('Hi3D 没有返回模型令牌');
  return hi3d('quote_multicolor',{model_file_token:token,license:'private'});
}
