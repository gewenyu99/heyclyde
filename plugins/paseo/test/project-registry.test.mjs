import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync,mkdtempSync,realpathSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { projectRegistry } from '../server/project-registry.ts';

function fixture(t){
  const base=realpathSync(mkdtempSync(join(tmpdir(),'clyde-project-registry-')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const repo=name=>{
    const path=join(base,name);mkdirSync(path);
    execFileSync('git',['init','-q',path]);
    execFileSync('git',['-C',path,'-c','user.name=test','-c','user.email=test@example.test','-c','commit.gpgsign=false','commit','--allow-empty','-qm','initial']);
    execFileSync('git',['-C',path,'remote','add','origin','https://github.com/owner/'+name+'.git']);
    return path;
  };
  const likeVincent=repo('like-vincent');
  const projects=[{projectId:'parent',projectDisplayName:'work-code',projectRootPath:base,projectKind:'non_git'},{projectId:'clyde-label',projectDisplayName:'Clyde',projectRootPath:likeVincent,projectKind:'git'}];
  const workspaces=[],handlers=new Map();
  const paseo={projects:{list:async()=>({projects})},agents:{list:async()=>({entries:[],pageInfo:{hasMore:false}})},workspaces:{list:async()=>({entries:workspaces})}};
  projectRegistry({handle:(rpc,handler)=>handlers.set(rpc.name,handler)});
  return {base,likeVincent,projects,workspaces,paseo,list:args=>handlers.get('clyde.projects')(args??{},{paseo})};
}

test('all existing registered Git and folder directories are launchable without choosing a nested checkout',async t=>{
  const f=fixture(t);
  f.projects.push({projectId:'missing',projectDisplayName:'Unavailable',projectRootPath:join(f.base,'not-there'),projectKind:'git'},{projectId:'directory',projectDisplayName:'Directory registry',projectRootPath:f.base,projectKind:'directory'});
  const rows=await f.list();
  assert.equal(rows.length,4);assert.equal(rows.find(p=>p.id==='directory').eligible,true);
  const folder=rows.find(p=>p.id==='parent');assert.equal(folder.kind,'non_git');assert.equal(folder.eligible,true);assert.equal(folder.ineligibleReason,undefined);
  const clyde=rows.find(p=>p.id==='clyde-label');assert.equal(clyde.name,'Clyde');assert.equal(clyde.slug,'owner/like-vincent');assert.equal(clyde.path,f.likeVincent);assert.equal(clyde.eligible,true);
  assert.equal(rows.find(p=>p.id==='missing').eligible,false);
});

test('workspace scoping is exact and an unavailable agent list does not hide registered projects',async t=>{
  const f=fixture(t);
  f.workspaces.push({id:'existing',projectId:'clyde-label',workspaceDirectory:f.likeVincent});
  f.paseo.agents.list=async()=>{throw Error('chat history unavailable');};
  assert.deepEqual((await f.list({workspaceId:'existing'})).map(p=>p.id),['clyde-label']);
  assert.deepEqual(await f.list({workspaceId:'unknown'}),[]);
  assert.equal((await f.list()).length,2);
});
