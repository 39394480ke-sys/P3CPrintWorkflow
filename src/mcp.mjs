import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';

const base='http://127.0.0.1:'+(process.env.P3C_PORT??8019);
const commands=[
  {name:'list_print_jobs',description:'List local print workflow jobs and summaries.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'get_print_job',description:'Read a job state, color counts, validation output and local artifact URLs.',inputSchema:{type:'object',properties:{job_id:{type:'string'}},required:['job_id'],additionalProperties:false}},
  {name:'list_edit_requests',description:'List brush edit requests: areas a user circled on the P3C workbench with an instruction, waiting for an AI to edit the model in Blender.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'get_edit_request',description:'Read one brush edit request: the user instruction, the circled area, local file paths and the exact steps for editing it through the Blender MCP.',inputSchema:{type:'object',properties:{job_id:{type:'string'}},required:['job_id'],additionalProperties:false}},
  {name:'submit_edit_result',description:'Tell the workbench the edited GLB has been exported to the request output path. The workbench then checks, renders and slices it as a new version for the user to approve.',inputSchema:{type:'object',properties:{job_id:{type:'string'}},required:['job_id'],additionalProperties:false}},
  {name:'create_print_job',description:'Queue the specific image or colored model file selected by the user. Paid submission and model/export approvals are done in the local workbench.',inputSchema:{type:'object',properties:{input_path:{type:'string'},height_mm:{type:'number'},max_colors:{type:'integer'}},required:['input_path'],additionalProperties:false}}
];

async function request(route,args) {
  const response=await fetch(base+route,args);
  const json=await response.json();
  if (!response.ok) throw new Error(json.error??'P3C request failed');
  return json;
}

function steps(r) {
  const palette=r.selection?.palette?.join(', ')??'';
  return [
    'User instruction (their own words): '+r.prompt,
    'Circled on the '+r.view+' view: '+(r.selection?.faces??0)+' faces, '+(r.selection?.area_mm2??0)+' mm². Current print colors: '+palette+'.',
    'Look at files.overlay_png (circled area tinted green) and files.reference_image (the original concept image, when present) before editing.',
    '1. Blender must be open with the Blender MCP add-on. If the Blender MCP tools cannot connect, ask the user to press 在 Blender 中打开 on the workbench.',
    '2. With execute_blender_code, remove old objects and import files.model_glb with bpy.ops.import_scene.gltf. It has two meshes: P3CModel (the whole model, colors in the CORNER color attribute "Color") and BrushRegion (a copy of the circled faces, for locating them).',
    '3. Locate the circled faces on P3CModel, for example with a mathutils.kdtree built from BrushRegion face centres. Edit as the instruction asks. You may recolor faces, subdivide locally for detail, or change the mesh. Check your work with the look tool.',
    '4. Keep it printable: one closed mesh, same scale (millimetres as Blender units), bottom flat at z=0, at most 5 distinct colors in total (prefer the current print colors; a new color replaces one). Colors must be written to the "Color" CORNER attribute.',
    '5. Delete BrushRegion, select only P3CModel and export to output_glb with bpy.ops.export_scene.gltf(filepath=output_glb, export_format="GLB", use_selection=True, export_vertex_color="ACTIVE", export_materials="NONE").',
    '6. Call submit_edit_result with job_id. The workbench re-checks, renders and slices it; the user approves the new version there. The original model is kept.'
  ].join('\n');
}

async function call(name,args) {
  if (name==='list_edit_requests') {
    const jobs=await request('/api/jobs');
    return jobs.filter(j=>j.parent).map(({id,name,stage,prompt})=>({job_id:id,name,stage,prompt,waiting_for_ai:stage==='await_edit'}));
  }
  if (name==='get_edit_request') {
    const r=await request('/api/jobs/'+encodeURIComponent(args.job_id)+'/edit_request');
    return {...r,instructions:steps(r)};
  }
  if (name==='submit_edit_result') {
    const job=await request('/api/jobs/'+encodeURIComponent(args.job_id)+'/edit_done',{method:'POST',headers:{'x-p3c-local':'1'}});
    return {job_id:job.id,stage:job.stage,next:'The workbench is checking and rendering the edited model. The user approves it in the workbench.'};
  }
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
