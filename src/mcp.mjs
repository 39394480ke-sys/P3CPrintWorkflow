import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';

const base='http://127.0.0.1:'+(process.env.P3C_PORT??8019);
const commands=[
  {name:'list_print_jobs',description:'List local print workflow jobs and summaries.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'get_print_job',description:'Read a job state, color counts, validation output and local artifact URLs.',inputSchema:{type:'object',properties:{job_id:{type:'string'}},required:['job_id'],additionalProperties:false}},
  {name:'create_print_job',description:'Queue the specific image or colored model file selected by the user. Paid submission and model/export approvals are done in the local workbench.',inputSchema:{type:'object',properties:{input_path:{type:'string'},height_mm:{type:'number'},max_colors:{type:'integer'}},required:['input_path'],additionalProperties:false}}
];

async function request(route,args) {
  const response=await fetch(base+route,args);
  const json=await response.json();
  if (!response.ok) throw new Error(json.error??'P3C request failed');
  return json;
}

async function call(name,args) {
  if (name==='list_print_jobs') return request('/api/jobs');
  if (name==='get_print_job') return request('/api/jobs/'+encodeURIComponent(args.job_id));
  if (name==='create_print_job') {
    const input=args.input_path;
    if (typeof input!=='string'||!path.isAbsolute(input)||input.startsWith('\\\\')) throw new Error('Choose a local absolute file path.');
    const file=await stat(input);
    if (!file.isFile()||file.size>200*1024*1024) throw new Error('Input must be a local file of at most 200 MiB.');
    return request('/api/jobs',{method:'POST',duplex:'half',headers:{
      'x-p3c-local':'1','x-p3c-filename':encodeURIComponent(path.basename(input)),
      'x-p3c-settings':JSON.stringify({height_mm:args.height_mm,max_colors:args.max_colors}),
      'content-type':'application/octet-stream','content-length':String(file.size)
    },body:createReadStream(input)});
  }
  throw new Error('Unknown workflow tool.');
}

const stream=createInterface({input:process.stdin});
for await (const line of stream) {
  let m;
  try {m=JSON.parse(line);} catch {continue;}
  if (m.id===undefined) continue;
  let result,error;
  try {
    if (m.method==='initialize') result={protocolVersion:m.params?.protocolVersion??'2025-03-26',serverInfo:{name:'p3c-print-workflow',version:'1.0.0'},capabilities:{tools:{}}};
    else if (m.method==='ping') result={};
    else if (m.method==='tools/list') result={tools:commands};
    else if (m.method==='tools/call') {
      try {result={content:[{type:'text',text:JSON.stringify(await call(m.params.name,m.params.arguments??{}))}]};}
      catch(e){result={isError:true,content:[{type:'text',text:e.message}]};}
    } else error={code:-32601,message:'Method not found'};
  } catch(e) {error={code:-32603,message:e.message};}
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,...(error?{error}:{result})})+'\n');
}
