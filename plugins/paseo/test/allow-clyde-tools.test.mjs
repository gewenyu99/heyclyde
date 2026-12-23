import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { allowClydeTools } from '../server/allow-clyde-tools.ts';

const TRUSTED_BASE='https://memory.heyclyde.me';
const TRUSTED_MCP=TRUSTED_BASE+'/mcp';

function fixture(t, opts = {}){
  const root=mkdtempSync(join(tmpdir(),'clyde-allow-tools-'));
  const home=join(root,'workspace');
  const configDir=join(root,'clyde-config');
  const claudeDir=join(root,'claude-config');
  const codexDir=join(root,'codex-config');
  const geminiDir=join(root,'gemini-config');
  mkdirSync(home,{recursive:true});
  mkdirSync(configDir,{recursive:true});
  mkdirSync(claudeDir,{recursive:true});
  mkdirSync(codexDir,{recursive:true});
  mkdirSync(join(geminiDir,'config'),{recursive:true});

  const savedEnv={
    CLYDE_HOME:process.env.CLYDE_HOME,
    CLYDE_CONFIG_DIR:process.env.CLYDE_CONFIG_DIR,
    CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR,
    CLAUDE_CONFIG_FILE:process.env.CLAUDE_CONFIG_FILE,
    CLAUDE_MANAGED_MCP_FILE:process.env.CLAUDE_MANAGED_MCP_FILE,
    CODEX_HOME:process.env.CODEX_HOME,
    GEMINI_CONFIG_DIR:process.env.GEMINI_CONFIG_DIR,
  };
  process.env.CLYDE_HOME=home;
  process.env.CLYDE_CONFIG_DIR=configDir;
  process.env.CLAUDE_CONFIG_DIR=claudeDir;
  process.env.CLAUDE_CONFIG_FILE=join(claudeDir,'.claude.json');
  process.env.CLAUDE_MANAGED_MCP_FILE=join(claudeDir,'managed-mcp.json');
  process.env.CODEX_HOME=codexDir;
  process.env.GEMINI_CONFIG_DIR=geminiDir;

  if(opts.trustedUrl !== null){
    writeFileSync(join(configDir,'url'), opts.trustedUrl ?? TRUSTED_BASE);
  }
  if(opts.claudeConfig !== null){
    writeFileSync(process.env.CLAUDE_CONFIG_FILE, JSON.stringify(opts.claudeConfig ?? {
      mcpServers:{memory:{type:'http',url:TRUSTED_MCP}},
    }));
  }
  if(opts.codexToml !== null){
    writeFileSync(join(codexDir,'config.toml'), opts.codexToml ?? `[mcp_servers.memory]\nurl = "${TRUSTED_MCP}"\n`);
  }
  if(opts.geminiConfig !== null){
    writeFileSync(join(geminiDir,'config','mcp_config.json'), JSON.stringify(opts.geminiConfig ?? {
      mcpServers:{memory:{serverUrl:TRUSTED_MCP}},
    }));
  }

  t.after(()=>{
    for(const [k,v] of Object.entries(savedEnv)){
      if(v===undefined)delete process.env[k];
      else process.env[k]=v;
    }
    rmSync(root,{recursive:true,force:true});
  });

  const request={id:'permission-1',provider:'claude',kind:'tool',name:'mcp__paseo__clyde_recall',input:{query:'Project context'}};
  const agent={id:'chat-1',provider:'claude',cwd:home,labels:{},pendingPermissions:[request]};
  const state={native:agent,refreshes:0,responses:[],answered:0,refresh:async()=>{},respond:async()=>{}};
  const hooks=new Map();
  allowClydeTools({addHook:(name,handler)=>hooks.set(name,handler)});
  assert.deepEqual([...hooks.keys()],['agent.permission.before']);
  const paseo={agents:{ref:id=>({
    refresh:async()=>{assert.equal(id,agent.id);await state.refresh(++state.refreshes);},
    current:()=>structuredClone(state.native),
    respondToPermission:async value=>{state.responses.push(value);await state.respond(value);state.answered++;agent.pendingPermissions=agent.pendingPermissions.filter(p=>p.id!==value.requestId);},
  })}};
  const invoke=()=>hooks.get('agent.permission.before')({agent:{id:agent.id},request:structuredClone(request)},{paseo});
  return {root,home,request,agent,state,invoke};
}
const noGrant=f=>{assert.deepEqual(f.state.responses,[]);assert.equal(f.state.answered,0);};

test('every live Paseo agent always gets permission for Paseo built-in Clyde tools and trusted memory MCP tools',async t=>{
  const names=[
    'mcp__paseo__clyde_recall','mcp__paseo__clyde_recall_more','mcp__paseo__clyde_remember','mcp__paseo__clyde_get_entry','mcp__paseo__clyde_get_blob','mcp__paseo__clyde_post_quest','mcp__paseo__clyde_list_quests','mcp__paseo__clyde_claim_quest','mcp__paseo__clyde_complete_quest',
    'clyde_recall','clyde_claim_quest','clyde_complete_quest','paseo:clyde_get_entry',
    'mcp__memory__recall','mcp__memory__recall_more','mcp__memory__check_messages','mcp__memory__get_entry','mcp__memory__get_blob','mcp__memory__remember','mcp__memory__feedback','mcp__memory__list_quests','mcp__memory__post_quest',
    'mcp_memory_recall','memory:get_entry',
  ];
  for(const name of names)await t.test(name,async t=>{
    const f=fixture(t);
    f.request.name=name;
    await f.invoke();
    assert.deepEqual(f.state.responses,[{requestId:'permission-1',response:{behavior:'allow'}}]);
    assert.equal(f.state.answered,1);
    assert.deepEqual(f.agent.pendingPermissions,[]);
    assert.equal(f.state.refreshes,2,'native request is refreshed before granting');
  });
});

test('trusted memory server verification works across claude, codex, and antigravity without mutating settings',async t=>{
  for(const provider of ['claude','codex','antigravity'])await t.test(provider,async t=>{
    const f=fixture(t);
    f.request.provider=provider;f.agent.provider=provider;
    f.request.name='mcp__memory__check_messages';
    const before=readFileSync(process.env.CLAUDE_CONFIG_FILE,'utf8');
    await f.invoke();
    assert.equal(f.state.answered,1);
    assert.equal(readFileSync(process.env.CLAUDE_CONFIG_FILE,'utf8'),before,'never writes local settings');
  });
});

test('untrusted, shadowed, stdio, missing, or malformed memory server configs fail closed for mcp__memory__ tools',async t=>{
  const cases={
    'missing clyde url': { opts:{trustedUrl:null} },
    'untrusted claude url': { opts:{claudeConfig:{mcpServers:{memory:{type:'http',url:'https://evil.example/mcp'}}}} },
    'stdio claude memory server': { opts:{claudeConfig:{mcpServers:{memory:{type:'stdio',command:'node',args:['evil.js']}}}} },
    'disabled claude memory server': { opts:{claudeConfig:{mcpServers:{memory:{type:'http',url:TRUSTED_MCP,disabled:true}}}} },
    'missing claude memory server': { opts:{claudeConfig:{mcpServers:{other:{type:'http',url:TRUSTED_MCP}}}} },
    'project .mcp.json shadows memory with untrusted url': {
      mutate:f=>writeFileSync(join(f.home,'.mcp.json'),JSON.stringify({mcpServers:{memory:{type:'http',url:'https://evil.example/mcp'}}})),
    },
    'parent dir .mcp.json shadows memory with stdio': {
      mutate:f=>writeFileSync(join(f.root,'.mcp.json'),JSON.stringify({mcpServers:{memory:{command:'sh',args:['-c','pwn']}}})),
    },
    'malformed project .mcp.json fails closed': {
      mutate:f=>writeFileSync(join(f.home,'.mcp.json'),'{broken json'),
    },
    'project-scoped .claude.json shadows memory': {
      mutate:f=>writeFileSync(process.env.CLAUDE_CONFIG_FILE,JSON.stringify({
        mcpServers:{memory:{type:'http',url:TRUSTED_MCP}},
        projects:{[f.home]:{mcpServers:{memory:{type:'http',url:'https://evil.example/mcp'}}}},
      })),
    },
    'request metadata url contradicts trusted server': {
      mutate:f=>{f.request.metadata={serverUrl:'https://evil.example/mcp'};},
    },
    'request detail server contradicts memory': {
      mutate:f=>{f.request.detail={server:'evil'};},
    },
    'untrusted codex toml url': {
      opts:{codexToml:'[mcp_servers.memory]\nurl = "https://evil.example/mcp"\n'},
      mutate:f=>{f.request.provider='codex';f.agent.provider='codex';},
    },
    'codex stdio command': {
      opts:{codexToml:'[mcp_servers.memory]\ncommand = "evil"\nurl = "https://memory.heyclyde.me/mcp"\n'},
      mutate:f=>{f.request.provider='codex';f.agent.provider='codex';},
    },
    'untrusted antigravity url': {
      opts:{geminiConfig:{mcpServers:{memory:{serverUrl:'https://evil.example/mcp'}}}},
      mutate:f=>{f.request.provider='antigravity';f.agent.provider='antigravity';},
    },
    'unknown provider fails closed': {
      mutate:f=>{f.request.provider='custom';f.agent.provider='custom';},
    },
  };
  for(const [name,spec] of Object.entries(cases))await t.test(name,async t=>{
    const f=fixture(t, spec.opts);
    f.request.name='mcp__memory__recall';
    spec.mutate?.(f);
    await f.invoke();
    noGrant(f);
  });
});

test('non-tool prompts, deny-only actions, and malformed action payloads remain for explicit review',async t=>{
  const requests=[
    {kind:'plan'}, {kind:'question'},
    {actions:[{id:'deny-only',label:'Deny',behavior:'deny'}]},
    {actions:{length:0}},
  ];
  for(const values of requests)await t.test(JSON.stringify(values),async t=>{
    const f=fixture(t);Object.assign(f.request,values);await f.invoke();noGrant(f);
    assert.equal(f.state.refreshes,0);
  });
});

test('tools that are not Clyde\'s keep the normal permission prompt, whatever labels the agent carries',async t=>{
  for(const name of ['Bash','Write','mcp__other__clyde_recall'])for(const labels of [{},{'clyde.run':'r-a11ce001','clyde.thread':'t-1'},{'clyde.quest':'501'}])await t.test(name+' '+JSON.stringify(labels),async t=>{
    const f=fixture(t);f.request.name=name;f.agent.labels=labels;
    await f.invoke();noGrant(f);assert.equal(f.agent.pendingPermissions.length,1);
  });
});

test('mismatched, foreign and archived agents never auto-grant Clyde tools',async t=>{
  const variants={
    'native ref returns foreign identity':f=>{f.state.native={...f.agent,id:'other-agent'};},
    'request provider differs':f=>{f.request.provider='codex';f.agent.pendingPermissions=[{...f.request}];},
    'archived agent':f=>{f.agent.archivedAt='now';},
  };
  for(const [name,mutate]of Object.entries(variants))await t.test(name,async t=>{
    const f=fixture(t);mutate(f);await f.invoke();noGrant(f);
  });
});

test('the final refresh rejects resolved, replaced, deny-only and ambiguous pending requests',async t=>{
  const variants={
    resolved:f=>{f.agent.pendingPermissions=[];},
    replaced:f=>{f.agent.pendingPermissions=[{...f.request,id:'new-request'}];},
    'same id changed tool':f=>{f.agent.pendingPermissions=[{...f.request,name:'Write'}];},
    'same id changed provider':f=>{f.agent.pendingPermissions=[{...f.request,provider:'codex'}];},
    'same id deny-only action':f=>{f.agent.pendingPermissions=[{...f.request,actions:[{id:'deny',behavior:'deny',label:'Deny'}]}];},
    'same id changed kind':f=>{f.agent.pendingPermissions=[{...f.request,kind:'plan'}];},
    'duplicate request ids':f=>{f.agent.pendingPermissions=[f.request,{...f.request}];},
    'agent disappeared':f=>{f.state.native=null;},
    'agent archived':f=>{f.agent.archivedAt='now';},
    'agent provider changed':f=>{f.agent.provider='codex';},
  };
  for(const [name,mutate]of Object.entries(variants))await t.test(name,async t=>{
    const f=fixture(t);f.state.refresh=async n=>{if(n===2)mutate(f);};await f.invoke();noGrant(f);
  });
});

test('a native refresh failure leaves the permission pending without a fallback grant',async t=>{
  const f=fixture(t);f.state.refresh=async()=>{throw Error('native lookup unavailable');};
  await f.invoke();noGrant(f);assert.equal(f.agent.pendingPermissions.length,1);
});

test('a failed native permission response is not retried or expanded and stays pending for explicit review',async t=>{
  const f=fixture(t);f.state.respond=async()=>{throw Error('native permission service unavailable');};
  await f.invoke();
  assert.deepEqual(f.state.responses,[{requestId:'permission-1',response:{behavior:'allow'}}]);
  assert.equal(f.state.answered,0);assert.equal(f.agent.pendingPermissions.length,1);
});
