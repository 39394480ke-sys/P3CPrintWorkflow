import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const data = path.resolve(process.env.P3C_DATA_DIR || path.join(root, 'data'));
export const installed = process.env.P3C_BAMBU || 'C:/Program Files/Bambu Studio/bambu-studio.exe';
export const blender = process.env.P3C_BLENDER || 'C:/Program Files/Blender Foundation/Blender 5.0/blender.exe';
const machine = 'Bambu Lab P3C 0.4 nozzle';
const model = 'Bambu Lab P3C';
const executable = path.basename(installed);
const profiles = path.join(path.dirname(installed), 'resources', 'profiles', 'BBL');
const sourceMachine = path.join(profiles, 'machine');
export const executionProfiles = { machine, model, process: '0.20mm Standard @BBL P3C', filament: 'Bambu PLA Basic @BBL P3C' };

export async function json(file) {
  return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
}

export function run(exe, args, cwd, timeout = 240000) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', chunk => { output = (output + chunk).slice(-16000); });
    }
    let expired = false;
    const timer = setTimeout(() => { expired = true; child.kill(); }, timeout);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0 && !expired) resolve(output);
      else {
        const pythonMessage = output.match(/^(?:RuntimeError|ValueError): (.+)$/m)?.[1]?.trim();
        reject(new Error(expired ? '本地工具运行超时' : pythonMessage || output.trim().slice(-2000) || '本地工具退出，错误码 '+code));
      }
    });
  });
}

export async function flattenProfile(folder, name, chain = []) {
  if (!name || /[\\/:]/.test(name) || chain.includes(name)) throw new Error('本机预设继承关系无效');
  const own = await json(path.join(folder, name+'.json'));
  const history = [...chain, name];
  const options = own.inherits ? await flattenProfile(folder, own.inherits, history) : {};
  for (const include of own.include || []) Object.assign(options, await flattenProfile(folder, include, history));
  const skip = new Set(['inherits','include','name','from','type','instantiation']);
  for (const [key, value] of Object.entries(own)) if (!skip.has(key)) options[key] = value;
  return options;
}

async function overlay(from, to, excluded) {
  await mkdir(to, { recursive: true });
  for (const item of await readdir(from, { withFileTypes: true })) {
    if (excluded.includes(item.name)) continue;
    const target = path.join(to, item.name);
    const source = path.join(from, item.name);
    if (item.isDirectory()) await symlink(source, target, 'junction');
    else if (item.isFile()) await copyFile(source, target);
  }
}

export async function ensureRuntime() {
  const official = await json(path.join(sourceMachine, model+'.json'));
  const flattened = await flattenProfile(sourceMachine, machine);
  if (official.model_id !== 'N11' || flattened.printer_model !== model || flattened.default_print_profile !== executionProfiles.process) {
    throw new Error('本机 P3C 预设与已验证的机型不匹配');
  }
  const info = await stat(installed);
  const runtimeKey = createHash('sha256').update(JSON.stringify([installed,info.mtimeMs,info.size,official,flattened])).digest('hex').slice(0,16);
  const runtime = path.join(data, 'runtime', runtimeKey);
  const complete = path.join(runtime, 'ready.json');
  try { await stat(complete); return runtime; } catch (err) { if (err.code !== 'ENOENT') throw err; }
  // Keep the installed software pristine. Directory junctions only read stock resources.
  const staging = runtime + '-' + randomUUID();
  await mkdir(staging, { recursive: true });
  const install = path.dirname(installed);
  await overlay(install, staging, ['resources','Uninstall.exe']);
  await overlay(path.join(install,'resources'), path.join(staging,'resources'), ['profiles']);
  await overlay(path.dirname(profiles), path.join(staging,'resources','profiles'), ['BBL']);
  const bbl = path.join(staging,'resources','profiles','BBL');
  await overlay(profiles,bbl,['machine_full']);
  const full = path.join(bbl,'machine_full');
  await mkdir(full);
  await writeFile(path.join(full,machine+'.json'), JSON.stringify({ ...flattened, name:machine,type:'machine',from:'system' }));
  await writeFile(path.join(full,model+'.json'), JSON.stringify({model_id:official.model_id,name:model}));
  await writeFile(path.join(staging,'ready.json'),JSON.stringify({runtimeKey,source:installed}));
  await rename(staging,runtime);
  return runtime;
}

export async function prepare(source, folder, settings) {
  await mkdir(folder,{recursive:true});
  await writeFile(path.join(folder,'settings.json'),JSON.stringify(settings),{flag:'wx'});
  await run(blender,['-b','--factory-startup','--python-exit-code','3','--python',path.join(root,'blender','prepare.py'),'--',
    source,path.join(data,'native-p3c.json'),path.join(folder,'model.3mf'),profiles,folder],folder,600000);
  return json(path.join(folder,'model.json'));
}

export async function editPrepare(folder, view) {
  await run(blender,['-b','--factory-startup','--python-exit-code','3','--python',path.join(root,'blender','edit_prepare.py'),'--',
    path.join(folder,'base.3mf'),path.join(folder,'mask.png'),path.join(folder,'view.png'),view,folder],folder,600000);
  return json(path.join(folder,'mask.json'));
}

function listening(port) {
  return new Promise(resolve=>{
    const socket=createConnection({host:'127.0.0.1',port});
    socket.once('connect',()=>{socket.destroy();resolve(true);});
    socket.once('error',()=>resolve(false));
    socket.setTimeout(800,()=>{socket.destroy();resolve(false);});
  });
}

// Opens a windowed Blender with the project's Blender MCP add-on (the add-on cannot run in -b mode)
// and imports the edit package, so any MCP-capable AI can work on it.
export async function openBlender(glb) {
  if (await listening(9876)) return {opened:false,message:'Blender MCP 已在运行（端口 9876）。AI 会通过 MCP 导入模型。'};
  const resources=path.join(root,'data','blender-mcp','blender-user');
  await stat(path.join(resources,'scripts','addons','blender_mcp.py')).catch(()=>{throw new Error('项目的 Blender MCP 插件缺失，见 README。');});
  const env={...process.env,BLENDER_USER_RESOURCES:resources};
  for (const key of ['BLENDER_USER_ADDONS','BLENDER_USER_CONFIG','BLENDER_USER_SCRIPTS','BLENDER_USER_EXTENSIONS']) delete env[key];
  const load='import bpy\n[bpy.data.objects.remove(o) for o in list(bpy.data.objects)]\nbpy.ops.import_scene.gltf(filepath='+JSON.stringify(glb)+')';
  const child=spawn(blender,['--factory-startup','--addons','blender_mcp','--python-expr',load],
    {cwd:root,env,detached:true,stdio:'ignore',windowsHide:false});
  child.unref();
  return {opened:true,message:'已打开 Blender 并导入修改包。'};
}

export async function slice(folder) {
  const runtime = await ensureRuntime();
  const {faces} = await json(path.join(folder,'model.json'));
  // A locally interrupted slice may leave these exact outputs; each file is regenerated atomically at the workflow level.
  for (const file of ['print.gcode.3mf','plate_1.gcode','result.json','slice.png','slice.json']) {
    await rm(path.join(folder,file), {force:true});
  }
  const full = path.join(runtime,'resources','profiles','BBL','machine_full',machine+'.json');
  try {
    await run(path.join(runtime,executable),['--debug','3','--load-settings',full,'--slice','1',
      '--export-3mf','print.gcode.3mf','--outputdir',folder,path.join(folder,'model.3mf')],folder,faces>2100000?1200000:240000);
  } catch (error) {
    const result = await json(path.join(folder,'result.json')).catch(() => null);
    throw new Error(result?.error_string || error.message);
  }
  await run(blender,['-b','--factory-startup','--python-exit-code','3','--python',path.join(root,'blender','verify.py'),'--',folder],folder,60000);
  return json(path.join(folder,'slice.json'));
}
