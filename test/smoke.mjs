import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { root } from '../src/tools.mjs';

const file=process.argv[2]??path.join(root,'data','fixtures','doraemon.glb');
if(!process.argv[2] && !existsSync(file)){
  console.error('Usage: node test/smoke.mjs <multicolor.glb>');
  process.exit(1);
}

const temp=await mkdtemp(path.join(os.tmpdir(),'p3c-workflow-smoke-'));
await copyFile(path.join(root,'data','native-p3c.json'),path.join(temp,'native-p3c.json'));
const port=Number(process.env.P3C_SMOKE_PORT??18819);
const endpoint='http://127.0.0.1:'+port;
const server=spawn(process.execPath,[path.join(root,'src','server.mjs')],{
  cwd:root,windowsHide:true,env:{...process.env,P3C_DATA_DIR:temp,P3C_PORT:String(port)},stdio:['ignore','pipe','pipe']
});
server.stdout.pipe(process.stdout);server.stderr.pipe(process.stderr);
const settings={locked_colors:['#F1EA2E','#7E7D7D']};
async function request(route,options={}) {
  const r=await fetch(endpoint+route,options);
  if(!r.ok) throw new Error('HTTP '+r.status+' '+await r.text());
  return r;
}
const requestJson=async (...args)=>(await request(...args)).json();
async function until(id,expected,limit=240000){
  const begin=Date.now();
  while(Date.now()-begin<limit){
    const j=await requestJson('/api/jobs/'+id);
    if(j.stage==='failed'||j.stage==='uncertain')throw new Error(j.stage+': '+j.error);
    if(j.stage===expected)return j;
    await wait(650);
  }
  throw new Error('Timed out waiting for '+expected);
}
const act=(id,action,input)=>requestJson('/api/jobs/'+id+'/'+action,{
  method:'POST',headers:{'Content-Type':'application/json','X-P3C-Local':'1'},body:JSON.stringify(input)
});
try {
  for(let j=0;j<45;j++){
    try{await request('/api/health');break;}
    catch(e){if(j===44||server.exitCode!==null)throw e;await wait(300);}
  }
  const external=!!process.argv[2];
  const job=await requestJson('/api/jobs',{method:'POST',headers:{
    'X-P3C-Local':'1','X-P3C-Filename':encodeURIComponent(path.basename(file)),
    'X-P3C-Settings':JSON.stringify(external?{}:settings),'Content-Type':'application/octet-stream'
  },body:await readFile(file)});
  const prepared=await until(job.id,'await_model');
  assert.equal(prepared.model.components,1);
  assert.equal(prepared.model.dimensions_mm[2],70);
  assert.ok(prepared.model.colors.length<=5);
  if(!external)assert.equal(prepared.model.colors.length,5);
  assert.ok((await request(prepared.artifacts['front.png'])).headers.get('content-type').startsWith('image/png'));
  await assert.rejects(()=>act(job.id,'approve_model',{revision:0,modelHash:prepared.modelHash}),/409/);
  await act(job.id,'approve_model',{revision:prepared.revision,modelHash:prepared.modelHash});
  const sliced=await until(job.id,'await_export');
  assert.equal(sliced.output.printer_id,'N11');
  assert.equal(sliced.output.layer_mm,.2);
  assert.equal(sliced.output.threshold_deg,25);
  assert.equal(sliced.output.filaments.length,prepared.model.colors.length);
  assert.ok(!sliced.artifacts['print.gcode.3mf']);
  await act(job.id,'approve_export',{revision:sliced.revision,sliceHash:sliced.sliceHash});
  const complete=await requestJson('/api/jobs/'+job.id);
  const bytes=Buffer.from(await (await request(complete.artifacts['print.gcode.3mf'])).arrayBuffer());
  assert.equal(bytes.readUInt32LE(),0x04034b50);
  console.log(JSON.stringify({temp,id:job.id,smoke:'passed',model:prepared.model.dimensions_mm,output:complete.output,bytes:bytes.length}));
} finally {server.kill();}
