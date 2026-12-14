import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.P3C_DATA_DIR=await mkdtemp(path.join(os.tmpdir(),'p3c-jobs-unit-'));
const { Jobs, settingsOf, publicJob, brushRequest }=await import('../src/jobs.mjs');
const { findGlb }=await import('../src/hi3d.mjs');
const id='b13773a2-7a58-47c9-acbe-dead4fed2950';

test('model options default to 70 mm and at most five colors',()=>{
  assert.deepEqual(settingsOf(),{height_mm:70,cut_mm:1,max_colors:5,min_percent:1,model_type:'flash',locked_colors:[],
    pose_mode:'auto',pitch_deg:0,roll_deg:0});
  assert.deepEqual(settingsOf({locked_colors:['#ffffff','#FFFFFF']}).locked_colors,['#FFFFFF']);
  assert.throws(()=>settingsOf({max_colors:6}),/颜色/);
  assert.throws(()=>settingsOf({locked_colors:['#123456','#ffffff'],max_colors:1}),/锁色/);
  assert.equal(settingsOf({pose_mode:'manual',pitch_deg:-4.5}).pitch_deg,-4.5);
  assert.equal(settingsOf({model_type:'master'}).model_type,'master');
  assert.throws(()=>settingsOf({pose_mode:'manual',roll_deg:40}),/侧倾/);
});
test('Hi3D downloads select only GLB even when the result also contains 3MF',()=>{
  const preview={format:'GLB',url:'https://service/preview/model'};
  const original={format:'glb',url:'https://service/model'};
  const native={format:'3MF',url:'https://service/native'};
  assert.equal(findGlb({assets:[native,preview,original]}),original);
  assert.throws(()=>findGlb({assets:[native]}),/GLB/);
});
test('approvals require current version and changing settings invalidates old slices',()=>{
  const jobs=new Jobs();
  try {
    let j=jobs.create(id,'fixture.glb','input.glb',null,settingsOf(),'hash');
    j=jobs.update(j,'await_model',{folder:'r1',model:{},modelHash:'original'});
    assert.throws(()=>jobs.action(id,'approve_model',{revision:0,modelHash:'original'}),/审批/);
    jobAgreement();
    function jobAgreement(){
      j=jobs.action(id,'approve_model',{revision:1,modelHash:'original'});
      assert.equal(j.stage,'slice_queue');
      j=jobs.update(j,'await_export',{output:{},sliceHash:'sliced'});
      assert.equal(publicJob(j).artifacts['print.gcode.3mf'],undefined);
      j=jobs.action(id,'approve_export',{revision:1,sliceHash:'sliced'});
      assert.ok(publicJob(j).artifacts['print.gcode.3mf']);
      j=jobs.action(id,'settings',{height_mm:75});
      assert.equal(j.revision,2);
      assert.equal(j.approvedExport,null);
      assert.equal(publicJob(j).artifacts['print.gcode.3mf'],undefined);
    }
  } finally {jobs.db.close();}
});
test('recovery resumes local work and parks uncertain paid submissions',()=>{
  const jobs=new Jobs();
  const jid='33a2eb10-960c-4968-abca-2fafee90dddb';
  try {
    let j=jobs.create(jid,'ref.png','input.png','image/png',settingsOf(),'hash');
    jobs.update(j,'generation_submit_work');
    jobs.recover();
    j=jobs.get(jid);
    assert.equal(j.stage,'uncertain');
    assert.equal(j.uncertainKind,'generation');
    assert.throws(()=>jobs.action(jid,'refresh_quote'),/刷新/);
    const local=jobs.get(id);
    jobs.update(local,'prepare_work');
    jobs.recover();
    assert.equal(jobs.get(id).stage,'prepare_queue');
  } finally{jobs.db.close();}
});
test('brush requests need a known view, an instruction and a PNG mask',()=>{
  const png='data:image/png;base64,'+Buffer.from('89504e470d0a1a0a0000','hex').toString('base64');
  const ok=brushRequest({view:'front',prompt:' 给眼睛上色 ',mask:png});
  assert.equal(ok.prompt,'给眼睛上色');
  assert.equal(ok.mask.subarray(0,4).toString('hex'),'89504e47');
  assert.throws(()=>brushRequest({view:'slice',prompt:'x',mask:png}),/视图/);
  assert.throws(()=>brushRequest({view:'front',prompt:'  ',mask:png}),/修改要求/);
  assert.throws(()=>brushRequest({view:'front',prompt:'x',mask:'data:image/jpeg;base64,/9j/'}),/遮罩/);
  assert.throws(()=>brushRequest({view:'front',prompt:'x'.repeat(1001),mask:png}),/1000/);
});
