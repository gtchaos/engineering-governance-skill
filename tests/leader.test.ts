import type {Message,Run} from "../src/types.ts"
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {repo,cli,task,sid,waitForMail,openTerminal,openScreen,typesKeys,until} from './helpers.ts'
import {edit} from '../src/store/store.ts'
import {post,openGate,resolveGate} from '../src/orchestration/protocol.ts'
import {chatSendLeader,beginLeaderTurn,finishLeaderTurn} from '../src/orchestration/leader.ts'

function mock(r:ReturnType<typeof repo>,tool:string,code:string) {
  r.stub(tool,[
    "const cli="+JSON.stringify(cli)+", sid="+JSON.stringify(sid),
    "const fs=require('fs'), cp=require('child_process')",
    "const call=(...args)=>JSON.parse(cp.execFileSync(process.execPath,[cli,...args,'--json'],{encoding:'utf8'}))",
    "const emit=e=>console.log(JSON.stringify(e))",
    "const answer=text=>emit({type:'item.completed',item:{type:'agent_message',text}})",
    "const prompt=process.argv.at(-1)",
    "const role=process.env.FLEET_ROLE==='leader'?'Leader':'Worker'",
    "const fullBrief=prompt.startsWith('Fleet role: '+role)&&prompt.includes('Prefer deletion, reuse')",
    "const shortBrief=role==='Leader'&&prompt.includes('holds the full rules')&&prompt.includes('If a fleet command fails')&&process.argv.some(a=>/resume/.test(a))",
    "if(fullBrief===shortBrief) process.exit(23)",
    "const events=()=>JSON.parse(prompt.split('Incoming events: ').at(-1))",
    code,tool==='codex'?"emit({type:'turn.completed'})":''
  ].join('\n'))
}
const state=(r:ReturnType<typeof repo>,name='demo')=>JSON.parse(fs.readFileSync(path.join(r.cwd,'.git/fleet-node',name,'state.json'),'utf8'))

test('live and background turns share progress accounting and preserve concurrent approvals',t=>{
  const r=repo(t)
  r.init()
  for (const live of [undefined,'session-token']) {
    const s=state(r)
    s.leader={id:'leader',agent:{tool:'codex'},runs:[],actions:2}
    const message=post(s,'user','leader','check this')
    const run:Run={id:'turn',state:'running',live}
    beginLeaderTurn(s,run,[message],'rules')
    assert.equal(message.status,'claimed')
    assert.equal(s.leader.state,'running')
    const result={...run,state:'failed' as const,error:'agent exited'}
    s.leader.actions++
    s.leader.runs[0].autoApproved=1
    finishLeaderTurn(s,result)
    const saved=s.leader.runs[0]
    assert.equal(saved.progressed,true)
    assert.equal(saved.autoApproved,1)
    assert.equal(saved.mark,undefined)
    assert.equal(saved.live,undefined)
    assert.equal(s.leader.state,'blocked')
    assert.equal(message.status,'uncertain')
  }
})

test('a human decision wakes the leader once after the store lock is released',t=>{
  const r=repo(t)
  r.init()
  const dir=path.join(r.cwd,'.git/fleet-node/demo')
  edit(dir,s=>{s.leader={id:'leader',runs:[],state:'idle'}})
  const q=openGate(dir,'api','Choose')
  let wakes=0
  const wake=()=>edit(dir,s=>{
    wakes++
    assert.equal(s.mail.filter(m=>m.to==='leader' && m.gateId===q.id).length,1)
  })
  const first=resolveGate(dir,q.id,'yes',wake)
  assert.equal(resolveGate(dir,q.id,'yes',wake).id,first.id)
  assert.equal(wakes,1)
})

test('cold leader → init → dispatch → ask → exact reply → completion wake', async t=>{
  const r=repo(t)
  mock(r,'claude',[
    "call('send','leader','--note','Checking shape')",
    "const question=call('ask','Which shape?','--timeout','30')",
    "if(question.body!=='array') process.exit(4)",
    "fs.writeFileSync('api','[]')",
    "call('send','user','--message','shape selected')",
    "emit({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'completed array'})"
  ].join('\n'))
  mock(r,'codex',[
    "emit({type:'thread.started',thread_id:sid})",
    "const e=events()[0]",
    "if(e.kind==='objective'){",
    "const plan={branch:'integration',base:'HEAD',name:process.env.FLEET_NAME,checks:{unit:['true']},tasks:[{id:'api',goal:'array',paths:['api'],agent:{tool:'claude'}}],reviewer:{tool:'codex'}}",
    "fs.writeFileSync('.git/test-plan',JSON.stringify(plan))",
    "call('init','.git/test-plan');call('claim','api');call('dispatch','api');answer('dispatched')",
    "}else{",
    "if(!process.argv.includes('resume')||!process.argv.includes(sid))process.exit(5)",
    "if(e.kind==='question') {call('reply',e.id,'--message','array');answer('answered')}",
    "else answer('worker received: '+e.body)",
    "}"
  ].join('\n'))
  const result=r.call('run','implement the feature','-f','demo')
  assert.equal(result.state,'idle')
  await until(()=>state(r).mail.some((m:Message)=>m.body.includes('worker received: passed')))
  const s=state(r)
  assert.equal(s.leader.runs.length,3)
  assert.equal(r.call('status','api','--run','demo').tasks[0].note,'Checking shape')
  assert.equal(s.leader.runs.at(-1).evidence,'confirmed')
  assert.equal(s.tasks[0].state,'passed')
  assert.equal(s.mail.filter((m:Message)=>m.reply).length,1)
  assert.ok(r.call('inbox').some((m:Message)=>m.to==='user'&&m.body==='shape selected'))
  r.fail('reply',s.mail.find((m:Message)=>m.kind==='question').id,'--message','wrong')
  r.call('wake')
  assert.equal(state(r).leader.runs.length,3)
  const follow=()=>r.call('send','leader','--message','check progress','--key','progress')
  const first=follow()
  await until(()=>state(r).leader.runs.length===4 && state(r).leader.state==='idle')
  assert.equal(follow().id,first.id)
  assert.equal(r.call('wake').turns,4)
  assert.ok(state(r).mail.at(-1).body.includes('check progress'))
})

test('busy leader batches messages and stale sessions fail closed',async t=>{
  const r=repo(t)
  mock(r,'codex',[
    "if(process.argv.includes('resume')) {",
    "if(events().length!==2)process.exit(3)",
    "emit({type:'thread.started',thread_id:'22345678-1234-1234-1234-123456789abc'})",
    "} else {emit({type:'thread.started',thread_id:sid});answer('hello');"+waitForMail+"}"
  ].join('\n'))
  const p=spawn(process.execPath,[cli,'-f','demo','run','do work'],{cwd:r.cwd,env:r.env})
  const done=new Promise(resolve=>p.once('exit',resolve))
  await until(()=>fs.existsSync(path.join(r.cwd,'.git/fleet-node/demo/state.json')) && state(r).leader.state==='running')
  r.call('send','leader','--message','one')
  r.call('send','leader','--message','two')
  fs.writeFileSync(path.join(r.cwd,'sent'),'1')
  assert.equal(await done,1)
  assert.equal(state(r).leader.runs.length,2)
  assert.equal(state(r).leader.runs[1].evidence,'mismatch')
  r.call('wake')
  assert.equal(state(r).leader.runs.length,2)
})

test('agent override and missing ID never trigger fallback or replay',t=>{
  const r=repo(t)
  mock(r,'gemini',"emit({type:'result',status:'success'})")
  mock(r,'codex',"fs.writeFileSync('unexpected','bad')")
  r.fail('run','开发登录功能','--agent','gemini','-f','demo')
  r.call('wake')
  assert.equal(state(r).leader.agent.tool,'gemini')
  assert.equal(state(r).leader.runs.length,1)
  assert.ok(!fs.existsSync(path.join(r.cwd,'unexpected')))
})

test('bare fleet keeps multi-turn questions in leader chat without workers, branches or worktrees',
  {skip:!typesKeys,timeout:35000},async t=>{
  const r=repo(t)
  const branches=r.git(r.cwd,'branch','--list')
  mock(r,'codex',"if(!prompt.includes('reply directly') || process.env.FLEET_ROLE!=='leader')process.exit(12);emit({type:'thread.started',thread_id:sid});answer('echo '+events()[0].body)")
  const child=openTerminal('stty rows 26 cols 124; node "'+cli+'"',
    {cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>{if(child.exitCode===null)child.kill()})
  let out='',step=0
  await new Promise<void>((resolve,reject)=>{
    child.stdout.on('data',chunk=>{
      out+=chunk
      if(step===0 && out.includes('Ask a question')) {step++;child.stdin.write('what is a queue?\r')}
      if(step===1 && out.includes('echo what is a queue?')) {step++;child.stdin.write('question 2\r')}
      if(step===2 && out.includes('echo question 2')) {step++;child.stdin.write('question 3\r')}
      if(step===3 && out.includes('echo question 3')) {step++;child.stdin.write('/team\r')}
      if(step===4 && out.slice(out.lastIndexOf('CODING FLEET')).includes('m chat')) {step++;child.stdin.write('q')}
    })
    child.on('exit',code=>code===0?resolve():reject(Error(out)))
  })
  assert.equal(step,5)
  assert.doesNotMatch(out,/TEAM \(Tab switch/)
  assert.deepEqual(r.call('history').mail.filter((m:Message)=>m.from==='user').map((m:Message)=>m.body),['what is a queue?','question 2','question 3'])
  const history=r.call('history')
  assert.equal(history.leader.runs.length,3)
  assert.deepEqual(history.tasks,[])
  assert.deepEqual(history.audits,[])
  assert.equal(history.ref,undefined)
  assert.equal(r.git(r.cwd,'branch','--list'),branches)
  assert.equal(r.git(r.cwd,'worktree','list','--porcelain').split('worktree ').length,2)
})


// An event nobody typed, such as a worker's report. Turns spent on these are the ones the limit counts.
const report=(r:ReturnType<typeof repo>,body:string,name='demo')=>{
  edit(path.join(r.cwd,'.git/fleet-node',name),s=>{post(s,'api','leader',body)})
  r.call('-f',name,'wake')
}

test('last successful direct tool wins and only eight turns nobody asked for may run',async t=>{
  const r=repo(t)
  mock(r,'claude',"emit({type:'result',session_id:process.argv[process.argv.indexOf(process.argv.includes('--resume')?'--resume':'--session-id')+1],is_error:false,result:'ack'})")
  mock(r,'codex',"fs.writeFileSync('unexpected','bad')")
  r.call('run','initial','--agent','claude','-f','prior')
  r.call('run','next','-f','demo')
  assert.equal(state(r).leader.agent.tool,'claude')
  for (let i=2;i<=9;i++) {
    report(r,'report '+i)
    await until(()=>state(r).leader.runs.length===i && state(r).leader.state!=='running')
  }
  assert.equal(state(r).leader.state,'blocked')
  report(r,'one more report')
  assert.equal(state(r).leader.runs.length,9)
  const row=r.call('-f','demo','status','leader').tasks[0]
  assert.equal(row.remaining,0)
  assert.match(row.attention,/Paused after 8 turns without progress/)
  const args=['-f','demo','resume','leader','--attempt',row.attempt]
  r.fail(...args)
  const extended=r.call(...args,'--once')
  assert.equal(extended.lastTurn,'passed')
  assert.equal(extended.remaining,0)
  assert.equal(extended.turns,10)
  r.fail(...args,'--once')
  r.call('-f','demo','wake')
  const runs=state(r).leader.runs
  assert.equal(runs.length,10)
  assert.equal(runs[9].session,runs[8].session)
  assert.ok(!fs.existsSync(path.join(r.cwd,'unexpected')))
})

test('a conversation never runs out of turns and a message restarts a leader that ran out by itself',async t=>{
  const r=repo(t)
  mock(r,'claude',"emit({type:'result',session_id:process.argv[process.argv.indexOf(process.argv.includes('--resume')?'--resume':'--session-id')+1],is_error:false,result:'ack'})")
  r.call('run','start','--agent','claude','-f','demo')
  const settled=(n:number)=>until(()=>state(r).leader.runs.length===n && state(r).leader.state!=='running')
  for (let i=2;i<=11;i++) {
    r.call('-f','demo','send','leader','--message','question '+i)
    await settled(i)
  }
  assert.equal(state(r).leader.state,'idle')
  assert.equal(r.call('-f','demo','status','leader').tasks[0].remaining,8)
  for (let i=12;i<=19;i++) {
    report(r,'report '+i)
    await settled(i)
  }
  assert.equal(state(r).leader.state,'blocked')
  // What a person sends while the leader is paused is what resumes it, and it is answered ahead of the limit.
  const dir=path.join(r.cwd,'.git/fleet-node/demo')
  chatSendLeader(dir,'carry on')
  r.call('-f','demo','wake')
  await settled(20)
  const leader=state(r).leader
  assert.equal(leader.state,'idle')
  assert.equal(leader.runs[19].asked,true)
  assert.equal(r.call('-f','demo','status','leader').tasks[0].remaining,8)
})

test('worker mail is task-scoped and worker replies stay in private history',t=>{
  const r=repo(t)
  mock(r,'codex',[
    "emit({type:'thread.started',thread_id:sid})",
    "const mail=call('inbox')",
    "if(mail.length!==1 || mail[0].body!=='only api' || prompt.includes('only ui')) process.exit(5)",
    "call('send','user','--message','api reply')",
    "fs.writeFileSync('api','ok')"
  ].join('\n'))
  r.init({tasks:['api','ui'].map(id=>({id,goal:id,paths:[id],agent:{tool:'codex'}}))})
  r.call('send','api','--message','only api')
  r.call('send','ui','--message','only ui')
  r.call('claim','api')
  r.call('dispatch','api','--wait')
  assert.ok(r.call('inbox').some((m:Message)=>m.from==='api'&&m.body==='api reply'))
  r.fail('send','review','--message','approve')
  r.fail('send','api','--message','after completion')
  r.fail('send','leader','--message','no leader')
  assert.equal(r.call('history').tasks[1].runs.length,0)
})

test('reserved participant IDs, bad routes and missing binaries fail before launch',t=>{
  const r=repo(t)
  r.fail('run','goal','--agent','unknown')
  assert.deepEqual(r.call('list'),[])
  for(const id of ['leader','user','review']) {
    r.fail('init',r.file({name:'demo',branch:'integration',base:r.base,tasks:[{id,goal:'x',paths:['api'],agent:{tool:'native',provider:'openai'}}]}))
  }
})

test('doctor runs the local probe without a model and denies a blocked leader before bootstrap',t=>{
  const r=repo(t)
  const unexpected="require('fs').writeFileSync('unexpected','model')"
  // The two questions doctor may ask the CLI itself. Anything else would be a model call.
  const checked="const asked=process.argv.slice(2).join(' ');if (asked==='login status') {console.log('Logged in using ChatGPT');process.exit(0)};"+
    "if (asked==='--version') {console.log('codex-cli 0.0.1');process.exit(0)};"+unexpected
  r.stub('codex',checked,"const a=process.argv.slice(process.argv.indexOf('--')+1);require('child_process').execFileSync(a.shift(),a,{stdio:'inherit'});process.exit(0)")
  r.stub('gh',"process.exit(process.argv.slice(2).join(' ')==='auth status --hostname github.com'?0:1)")
  const d=r.call('doctor')
  assert.equal(d.codex,'ok')
  assert.equal(d.github,'ok')
  assert.equal(d.agents.find((a:{tool:string})=>a.tool==='codex').authorization,'Signed in')
  r.stub('gh','process.exit(1)')
  assert.match(r.call('doctor').github,/auth status/)
  r.stub('codex',checked,"process.stdout.write('Git refs: write denied');process.exit(0)")
  assert.match(r.call('doctor').codex,/Git refs/)
  assert.match(r.fail('run','add feature','--agent','codex','--permissions','ask').message,/fleet doctor/)
  r.stub('codex',unexpected,"process.exit(1)")
  assert.match(r.fail('run','add feature','--agent','codex','--permissions','ask').message,/unavailable/)
  assert.deepEqual(r.call('list'),[])
  assert.ok(!fs.existsSync(path.join(r.cwd,'unexpected')))
  // Default --permissions auto uses danger-full-access and does not require a workspace-write probe.
  r.stub('codex',"console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}));console.log(JSON.stringify({type:'turn.completed'}))","process.stdout.write('Git refs: write denied');process.exit(0)")
  assert.equal(r.call('run','add feature','--agent','codex','-f','demo').lastTurn,'passed')
  const argv:string[]=state(r).leader.runs[0].argv
  assert.equal(argv[argv.indexOf('--sandbox')+1],'danger-full-access')
})

test('codex runs pass FLEET_* via shell_environment_policy so subcommands keep their role',t=>{
  const r=repo(t)
  r.stub('codex',[
    "const args=process.argv.slice(2)",
    "for (const k of ['FLEET_ROLE','FLEET_TURN','FLEET_NAME']) {",
    "  const want='shell_environment_policy.set.'+k+'='+JSON.stringify(process.env[k])",
    "  if(!args.includes(want)) process.exit(19)",
    "}",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}))",
    "console.log(JSON.stringify({type:'turn.completed'}))"
  ].join('\n'))
  assert.equal(r.call('run','verify env','--agent','codex','-f','demo').lastTurn,'passed')
})

test('leader initial prompt includes installed agents and fleet attach resolves native resume argv',t=>{
  const r=repo(t)
  r.stub('claude','')
  r.stub('codex',[
    "const prompt=process.argv.at(-1)",
    "if(!prompt.includes('Installed local agents:')||!prompt.includes('codex')||!prompt.includes('claude')) process.exit(21)",
    "if(!prompt.includes('Do not run fleet doctor or fleet discover')) process.exit(22)",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}))",
    "console.log(JSON.stringify({type:'turn.completed'}))"
  ].join('\n'))
  assert.equal(r.call('run','review repo','--agent','codex','-f','demo').lastTurn,'passed')
  const spec=r.call('attach')
  assert.equal(spec.task,'leader')
  assert.equal(spec.tool,'codex')
  assert.deepEqual(spec.argv.slice(-2),['resume',sid])
  r.env.FLEET_ROLE='leader'
  assert.match(r.invoke('attach').stderr,/Only a user/)
  delete r.env.FLEET_ROLE
})

test('user resumes a failed leader once without replaying the original event',t=>{
  const r=repo(t)
  mock(r,'codex',[
    "emit({type:'thread.started',thread_id:sid})",
    "if(!process.argv.includes('resume')) process.exit(1)",
    "if(!process.argv.includes(sid)||events().length!==1||events()[0].type!=='resume')process.exit(3)",
    "answer('reconciled')"
  ].join('\n'))
  r.fail('run','do work','-f','demo')
  r.fail('resume','leader','--session','wrong')
  assert.equal(r.call('wake').turns,1)
  const resumed=r.call('resume','leader')
  assert.equal(resumed.answer,'reconciled')
  assert.equal(resumed.turns,2)
  assert.equal(state(r).mail[0].status,'uncertain')
  assert.equal(state(r).leader.runs[1].evidence,'confirmed')
  r.fail('resume','leader')
})

test('managed host relays native briefs for work and independent SHA review',t=>{
  const r=repo(t)
  const plan=r.file({name:'demo',branch:'integration',base:r.base,
    checks:{unit:['node','--version']},tasks:[{id:'api',agent:{tool:'native',provider:'openai'},goal:'build',paths:['api']}],
    reviewer:{tool:'native',provider:'openai'}})
  mock(r,'codex',[
    "emit({type:'thread.started',thread_id:sid})",
    "if(!prompt.includes('fleet brief review'))process.exit(5)",
    "call('init',"+JSON.stringify(plan)+")",
    "const t=call('claim','api')",
    "function delegate(text,role){",
    " if(!text.startsWith('Fleet role: '+role)||!text.includes('Justify new dependencies'))process.exit(6)",
    " return text.split(' ').at(-1)",
    "}",
    "const brief=delegate(t.brief.prompt,'Worker')",
    "call('bind','api','--session','worker','--brief',brief)",
    "const resumed=call('brief','api')",
    "call('bind','api','--session','worker','--brief',delegate(resumed.prompt,'Worker'))",
    "fs.writeFileSync(t.worktree+'/api','done')",
    "const git=(cwd,...args)=>cp.execFileSync('git',args,{cwd})",
    "git(t.worktree,'add','api');git(t.worktree,'commit','-qm','done')",
    "const done=call('finish','api','--session','worker')",
    "git(process.cwd(),'merge','--ff-only',done.branch)",
    "const review=call('brief','review')",
    "const file=process.env.HOME+'/review.json'",
    "fs.writeFileSync(file,JSON.stringify({session:'peer',brief:delegate(review.prompt,'Reviewer'),commit:done.commit,verdict:'pass',simplicity:{reuse:'existing API',dependencies:'none',complexity:'direct'},coverage:'api',findings:[]}))",
    "call('audit','--review',file)",
    "answer(call('gate').state)"
  ].join('\n'))
  assert.equal(r.call('run','native workflow','--agent','codex','-f','demo').answer,'pass')
})

test('resume restores the original leader and preserves user text',t=>{
  const r=repo(t)
  mock(r,'codex',[
    "emit({type:'thread.started',thread_id:sid})",
    "if(!process.argv.includes('resume'))process.exit(1)",
    "if(!process.argv.includes(sid)||process.env.FLEET_ROLE!=='leader')process.exit(2)",
    "answer('continued')"
  ].join('\n'))
  r.fail('run','leader notes','-f','demo')
  assert.equal(r.call('resume','leader').answer,'continued')
  const updated=state(r)
  assert.equal(updated.leader.id,'leader')
  assert.equal(updated.mail[0].to,'leader')
  assert.equal(updated.mail[0].body,'leader notes')
  assert.equal(r.call('status','leader').tasks[0].session,sid)
})

test('leader continues a quota-stopped agy draft with pinned DeepSeek via Pi, then audits',async t=>{
  const r=repo(t)
  const plan=r.file({name:'demo',base:r.base,branch:'integration',checks:{unit:['node','-e',
    "if(require('fs').readFileSync('api','utf8')!=='partial complete')process.exit(1)"]},
    tasks:[{id:'api',paths:['api'],goal:'implement API',agent:{tool:'agy',model:'Gemini High',transport:'cli'}}],
    reviewer:{tool:'codex'},alternates:[{tool:'pi',provider:'deepseek',model:'chat'}]})
  r.stub('agy',[
    "require('fs').writeFileSync('api','partial')",
    "console.log(JSON.stringify({event:'result',result:{status:'ERROR',error:'Model quota exhausted',conversation_id:'22345678-1234-1234-1234-123456789abc'}}))",
    "process.exit(1)"
  ].join('\n'))
  r.stub('pi',[
    "const fs=require('fs'),a=process.argv",
    "if(a.includes('--session')||fs.readFileSync('api','utf8')!=='partial'||!a.at(-1).includes('continue API'))process.exit(2)",
    "fs.appendFileSync('api',' complete')",
    "console.log(JSON.stringify({type:'session',id:a[a.indexOf('--session-id')+1]}))",
    "console.log(JSON.stringify({type:'message_end',message:{role:'assistant',provider:'deepseek',model:'chat',stopReason:'stop'}}))"
  ].join('\n'))
  r.stub('codex',[
    "const fs=require('fs'),cp=require('child_process'),emit=x=>console.log(JSON.stringify(x))",
    "const call=(...a)=>JSON.parse(cp.execFileSync(process.execPath,["+JSON.stringify(cli)+",...a,'--json']))",
    "if(process.env.FLEET_ROLE==='review'){",
    "emit({type:'thread.started',thread_id:'32345678-1234-1234-1234-123456789abc'})",
    "const commit=cp.execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()",
    "emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({commit,coverage:'api',findings:[],verdict:'pass',simplicity:{reuse:'draft',dependencies:'none',complexity:'direct'}})}})",
    "}else{",
    "emit({type:'thread.started',thread_id:'"+sid+"'})",
    "const [m]=JSON.parse(process.argv.at(-1).split('Incoming events: ')[1])",
    "if(m.kind==='objective'){call('init',"+JSON.stringify(plan)+");call('claim','api');call('dispatch','api')}",
    "else if(m.failure==='quota_exhausted'){call('handoff','api','--agent','pi','--provider','deepseek','--model','chat','--summary','continue API');call('dispatch','api')}",
    "else if(m.phase==='passed'){",
    "const work=call('status','api').tasks[0].worktree",
    "cp.execFileSync('git',['commit','-am','done'],{cwd:work})",
    "const task=call('finish','api');cp.execFileSync('git',['merge','--ff-only',task.branch]);call('audit');call('gate')",
    "}else process.exit(8)",
    "call('ack',m.id)}","emit({type:'turn.completed'})"
  ].join('\n'))
  r.call('run','complete API','-f','demo','--vendors','openai,google,deepseek')
  await until(()=>{
    const s=state(r)
    return s.gated && s.leader.state==='idle' || s.leader.state==='blocked'
  })
  const s=state(r), task=s.tasks[0]
  assert.equal(s.leader.state,'idle',s.leader.error)
  assert.equal(s.leader.runs.length,3)
  assert.equal(task.transfer.reason,'quota_exhausted')
  assert.equal(fs.readFileSync(path.join(task.retained[0],'api'),'utf8'),'partial')
  assert.equal(fs.readFileSync(path.join(r.cwd,'api'),'utf8'),'partial complete')
  assert.deepEqual(task.runs.map((x:Run)=>x.agent?.vendor),['google','deepseek'])
  assert.equal(r.call('status').progress.nextAction,'ready')
})

test('registry picks an eligible agy leader and reuses its confirmed model',t=>{
  const r=repo(t)
  mock(r,'agy',"if(!process.argv.includes('Gemini High'))process.exit(7);emit({event:'result',result:{conversation_id:sid,status:'SUCCESS',response:'ok'}})")
  r.fail('run','first','--vendors','google','--effort','high','--transport','cli')
  r.stub('agy',"if(process.argv[2]==='models'){console.log('Gemini High');process.exit(0)};if(!process.argv.includes('Gemini High'))process.exit(5);console.log(JSON.stringify({event:'result',result:{conversation_id:'"+sid+"',status:'SUCCESS',response:'ok'}}))")
  r.call('run','first','--vendors','google','--effort','high','--transport','cli','-f','demo')
  assert.equal(state(r).leader.agent.tool,'agy')
  r.call('run','second','--effort','high','--transport','cli','-f','next')
  assert.equal(state(r,'next').leader.agent.model,'Gemini High')
})

test('explicit leader transfer keeps work and starts a new vendor session after quota',t=>{
  const r=repo(t)
  mock(r,'codex',"emit({type:'thread.started',thread_id:sid});emit({type:'turn.completed',usage:{total_tokens:80}});emit({type:'turn.failed',error:{code:'quota_exhausted'}})")
  mock(r,'gemini',"process.exit(7)")
  mock(r,'claude',[
    "if(events()[0].goal!=='finish api'||prompt.includes('PRIVATE_SESSION')||process.argv.includes('--resume'))process.exit(7)",
    "if(call('status','api').tasks[0].state!=='host_change_required')process.exit(8)",
    "emit({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'continued',usage:{total_tokens:20}})"
  ].join('\n'))
  r.fail('run','finish api','--agent','codex','-f','demo','--vendors','openai,anthropic')
  r.init({reviewer:{tool:'claude'}})
  const {worktree}=r.call('claim','api')
  fs.writeFileSync(path.join(worktree,'api'),'draft')
  const args=['handoff','leader','--agent','claude']
  r.fail('handoff','leader','--agent','gemini')
  r.fail(...args,'--attempt','old')
  r.fail('resume','leader')
  fs.unlinkSync(path.join(r.bin,'codex'))
  const result=r.call(...args,'--session',sid)
  assert.equal(result.answer,'continued')
  const leader=r.call('status','leader').tasks[0]
  assert.deepEqual(leader.tokensByVendor,{openai:80,anthropic:20})
  assert.equal(leader.reportedTokens,100)
  assert.match(r.fail('bind','api','--brief','old','--session','wrong').message,/original host/)
  const s=state(r)
  assert.equal(s.leader.runs.length,2)
  assert.notEqual(s.leader.runs[1].session,sid)
  assert.equal(s.leader.runs[0].session,sid)
  assert.equal(s.tasks[0].worktree,worktree)
  assert.equal(fs.readFileSync(path.join(worktree,'api'),'utf8'),'draft')
  assert.equal(r.call('status','api').tasks[0].remaining,3)
  r.fail(...args)
})

test('leader handoff preserves Run-level --publish while clearing single-audit pr allow grants',t=>{
  const r=repo(t)
  mock(r,'codex',"emit({type:'thread.started',thread_id:sid});emit({type:'turn.failed',error:{code:'quota_exhausted'}})")
  mock(r,'claude',"emit({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'handed off'})")
  r.fail('run','finish api','--agent','codex','-f','demo','--vendors','openai,anthropic','--publish','ready')
  const file=path.join(r.cwd,'.git/fleet-node','demo','state.json')
  const before=JSON.parse(fs.readFileSync(file,'utf8'))
  before.publication={repo:'o/r',branch:'integration',base:'main',head:r.base,draft:false,audit:'a1'}
  fs.writeFileSync(file,JSON.stringify(before))
  assert.equal(r.call('handoff','leader','--agent','claude').answer,'handed off')
  const after=state(r)
  assert.equal(after.autoPublish,'ready')
  assert.equal(after.publication,undefined)
})

test('login expiry cannot be overridden by a leader transfer',t=>{
  const r=repo(t)
  mock(r,'claude','process.exit(7)')
  mock(r,'codex',"emit({type:'thread.started',thread_id:sid});emit({type:'turn.failed',error:{code:'login_expired'}})")
  r.fail('run','goal','-f','demo','--agent','codex')
  assert.match(r.fail('handoff','leader','--agent','claude','--reason','override').message,/Sign in/)
  assert.equal(state(r).leader.runs.length,1)
})

test('model hints precede history and ambiguous routes never launch',t=>{
  const r=repo(t)
  mock(r,'codex',"emit({type:'thread.started',thread_id:sid})")
  mock(r,'gemini',"process.exit(7)")
  mock(r,'agy',"emit({event:'result',result:{conversation_id:sid,status:'SUCCESS',response:'ok'}})")
  r.call('run','initial','-f','first')
  r.call('run','scoped','--model','Gemini Neon High','--vendors','google','--transport','cli','-f','demo')
  assert.equal(state(r).leader.agent.tool,'agy')
  r.call('run','unscoped','--model','Gemini Neon High','--transport','cli','-f','next')
  assert.equal(state(r,'next').leader.agent.tool,'agy')
  for (const model of ['custom-model','gemini-2.5-pro'])
    assert.match(r.fail('run','ambiguous','--model',model).message,/--agent/)
  assert.equal(r.call('list').length,3)
})

test('most recent access failure demotes a previously successful leader',t=>{
  const r=repo(t)
  mock(r,'codex',"emit({type:'thread.started',thread_id:sid})")
  r.call('run','ok','-f','first')
  mock(r,'codex',"emit({type:'turn.failed',error:{code:'quota_exhausted'}})")
  r.fail('run','quota','-f','second')
  mock(r,'claude',"emit({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'ok'})")
  r.call('run','choose','-f','demo')
  assert.equal(state(r).leader.agent.tool,'claude')
})

test('first login rejection retries the unchanged objective once without a phantom session',t=>{
  const r=repo(t)
  r.stub('codex',"console.log(JSON.stringify({type:'turn.failed',error:{code:'login_expired'}}))")
  r.fail('run','original objective','-f','demo')
  const attempt=state(r).leader.runs[0].id
  r.call('wake')
  mock(r,'codex',"if(process.argv.includes('resume')||events()[0].body!=='original objective')process.exit(2);emit({type:'thread.started',thread_id:sid})")
  r.call('resume','leader','--attempt',attempt)
  r.fail('resume','leader','--attempt',attempt)
  assert.equal(state(r).leader.runs.length,2)
})

for(const activity of ['edit','output']) test('first login rejection refuses replay after '+activity,t=>{
  const r=repo(t)
  r.stub('codex',(activity==='edit'?"require('fs').writeFileSync('draft','work');":"console.log('unrecognized output');")+
    "console.log(JSON.stringify({type:'turn.failed',error:{code:'login_expired'}}))")
  r.fail('run','goal','-f','demo')
  r.fail('resume','leader')
  assert.equal(state(r).leader.runs.length,1)
})

for(const failure of ['login_expired','quota_exhausted','stop']) test('crash recovery preserves pause for '+failure,t=>{
  const r=repo(t)
  mock(r,'codex',"emit({type:'thread.started',thread_id:sid})")
  r.call('run','goal','-f','demo')
  const s=state(r),run=s.leader.runs[0]
  s.leader.state='running'
  Object.assign(run,{state:'running',owner:99999999,pid:99999999})
  if(failure==='stop') fs.writeFileSync(run.log+'.stop','')
  else fs.appendFileSync(run.log,JSON.stringify({type:'turn.failed',error:{code:failure}})+'\n')
  fs.writeFileSync(path.join(r.cwd,'.git/fleet-node/demo/state.json'),JSON.stringify(s))
  const result=r.call('recover','leader')
  assert.equal(result.state,'blocked')
  assert.match(result.next,failure==='login_expired'?/Sign in/:failure==='quota_exhausted'?/fleet handoff leader/:/fleet resume leader/)
  assert.deepEqual(state(r).leader.runs.map((x:Run)=>x.id),[run.id])
  r.fail('send','leader','--message','follow up')
  r.call('wake')
  assert.equal(state(r).leader.runs.length,1)
})

test('cross-host native work requires explicit reassignment and a fresh brief',t=>{
  const r=repo(t)
  mock(r,'codex',"emit({type:'thread.started',thread_id:sid});emit({type:'turn.failed',error:{code:'quota_exhausted'}})")
  mock(r,'claude',"emit({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'ok'})")
  r.fail('run','goal','-f','demo','--agent','codex')
  r.init({singleVendorReason:'native host'})
  const old=r.call('claim','api')
  r.call('handoff','leader','--agent','claude')
  r.fail('bind','api','--brief',old.brief.id,'--session','other')
  r.fail('brief','review')
  const target=['--agent','native','--provider','anthropic','--summary','authorize new host']
  r.call('handoff','api',...target)
  r.fail('bind','api','--brief',old.brief.id,'--session','other')
  const fresh=r.call('brief','api')
  assert.notEqual(fresh.id,old.brief.id)
  const receipt=r.call('bind','api','--brief',fresh.id,'--session','other')
  assert.equal(receipt.agent.vendor,'anthropic')
  assert.equal(state(r).tasks[0].worktree,old.worktree)
  r.call('handoff','review',...target)
  assert.ok(r.call('brief','review').id)
})

test('recover keeps a managed fleet quiet until an explicit resume publishes completion',async t=>{
  const r=repo(t)
  mock(r,'codex',[
    "emit({type:'thread.started',thread_id:sid})",
    "fs.appendFileSync(process.env.HOME+'/calls',role+' ')",
    "if(role==='Worker'){",
    "  if(!process.argv.includes('resume') || !process.argv.includes(sid)) process.exit(4)",
    "  fs.appendFileSync('api',' done')",
    "}"
  ].join('\n'))
  r.call('run','implement api','-f','demo')
  r.init({tasks:[{id:'api',goal:'build',paths:['api'],agent:{tool:'codex'}}]})
  const {worktree}=r.call('claim','api')
  const s=state(r),worker=s.tasks[0],log=path.join(r.tmp,'worker.log')
  fs.writeFileSync(log,JSON.stringify({type:'thread.started',thread_id:sid})+'\n'+
    JSON.stringify({type:'turn.completed',usage:{total_tokens:42}}))
  fs.writeFileSync(path.join(worktree,'api'),'draft')
  worker.state='running'
  worker.runs.push({id:'lost',state:'running',agent:worker.agent,log,owner:99999999,pid:99999999})
  fs.writeFileSync(path.join(r.cwd,'.git/fleet-node/demo/state.json'),JSON.stringify(s))
  assert.match(r.fail('resume','api').message,/fleet recover api/)
  r.fail('recover','api','--attempt','wrong')
  const result=r.call('recover','api','--attempt','lost')
  assert.match(result.next,/fleet resume api --attempt lost/)
  assert.equal(result.session,sid)
  assert.equal(r.call('wake').turns,1)
  const after=state(r)
  assert.deepEqual(after.mail,s.mail)
  assert.deepEqual(after.leader,s.leader)
  assert.equal(after.tasks[0].runs.length,1)
  assert.equal(after.tasks[0].runs[0].tokens,42)
  assert.equal(fs.readFileSync(path.join(r.tmp,'calls'),'utf8'),'Leader ')
  assert.equal(r.call('resume','api','--attempt','lost').evidence,'confirmed')
  await until(()=>state(r).leader.runs.length===2 && state(r).leader.state==='idle')
  assert.equal(fs.readFileSync(path.join(r.tmp,'calls'),'utf8'),'Leader Worker Leader ')
  assert.equal(fs.readFileSync(path.join(worktree,'api'),'utf8'),'draft done')
  assert.equal(state(r).mail.filter((m:Message)=>m.kind==='worker_done').length,1)
})

test('manual worker stop leaves no immediate or deferred leader wake',async t=>{
  const r=repo(t)
  mock(r,'codex',`emit({type:'thread.started',thread_id:sid})
    if(role==='Worker'){ fs.writeFileSync('api','draft'); setTimeout(()=>{},30000) }`)
  r.call('run','implement api','-f','demo')
  r.init({tasks:[{id:'api',goal:'build',paths:['api'],agent:{tool:'codex'}}]})
  const {worktree}=r.call('claim','api')
  const child=spawn(process.execPath,[cli,'dispatch','api','--wait'],{cwd:r.cwd,env:r.env})
  const done=new Promise(resolve=>child.once('exit',resolve))
  await until(()=>fs.existsSync(path.join(worktree,'api')))
  r.call('stop','api','--session',sid)
  assert.equal(await done,1)
  assert.equal(r.call('wake').turns,1)
  assert.equal(state(r).tasks[0].state,'interrupted')
  assert.equal(state(r).mail.some((m:Message)=>m.kind==='worker_done'),false)
})

test('restored CLI resumes only the pending wake on the confirmed leader session',async t=>{
  const r=repo(t)
  mock(r,'codex',"emit({type:'thread.started',thread_id:sid})")
  r.call('run','goal','-f','demo')
  fs.unlinkSync(path.join(r.bin,'codex'))
  const event=r.call('send','leader','--message','follow up')
  await until(()=>state(r).leader.state==='blocked')
  assert.equal(r.call('status','leader').tasks[0].resumable,true)
  mock(r,'codex',`if(!process.argv.includes(sid)||events().length!==1||events()[0].id!=='${event.id}')process.exit(2)
    emit({type:'thread.started',thread_id:sid})`)
  assert.equal(r.call('wake').turns,1)
  r.fail('resume','leader','--attempt','stale')
  assert.equal(r.call('resume','leader','--session',sid).turns,2)
  assert.equal(r.call('wake').turns,2)
  r.fail('resume','leader')
})

test('handoff login rejection permits one manual retry of the same unchanged batch',t=>{
  const r=repo(t)
  mock(r,'codex',"emit({type:'thread.started',thread_id:sid});emit({type:'turn.failed',error:{code:'quota_exhausted'}})")
  r.stub('gemini',"console.log(JSON.stringify({type:'result',status:'error',error:{code:'login_expired'}}))")
  r.fail('run','goal','-f','demo','--agent','codex')
  r.fail('handoff','leader','--agent','gemini','--summary','keep draft')
  const rejected=state(r).leader.runs[1]
  assert.equal(rejected.authRejected,true)
  assert.equal(r.call('wake').turns,2)
  fs.writeFileSync(path.join(r.cwd,'change'),'edit')
  r.fail('resume','leader')
  fs.unlinkSync(path.join(r.cwd,'change'))
  mock(r,'gemini',`if(process.argv.includes('--resume')||events()[0].summary!=='keep draft'||events()[0].id!=='${rejected.handoff}')process.exit(2)
    emit({type:'init',session_id:'22345678-1234-1234-1234-123456789abc'})
    emit({type:'result',status:'success'})`)
  assert.equal(r.call('resume','leader','--attempt',rejected.id).turns,3)
  assert.equal(state(r).leader.agent.tool,'gemini')
  assert.equal(state(r).leader.runs[2].resuming,false)
  r.fail('resume','leader')
})

test('a resumed leader session gets a short brief and a new session gets the full one',async t=>{
  const r=repo(t)
  mock(r,'codex',[
    "emit({type:'thread.started',thread_id:sid})",
    "answer((shortBrief?'short ':'full ')+prompt.length)"
  ].join('\n'))
  const first=r.call('run','do work','-f','demo')
  r.call('send','leader','--message','Next step')
  // The send wakes the leader in the background, so wait for that turn instead of starting one.
  const second=await until(()=>{const l=state(r).leader;return l.runs.length===2 && l.runs[1].state==='passed' && l.runs[1]}) as {answer:string}
  const [a,b]=[first.answer,second.answer].map(x=>x.split(' '))
  assert.equal(a[0],'full')
  assert.equal(b[0],'short')
  assert.ok(Number(b[1])<Number(a[1])/2,b[1]+' vs '+a[1])
  const runs=state(r).leader.runs
  assert.equal(runs[0].briefed,true)
  assert.equal(runs[1].briefed,undefined)
  // An agent compacts a long session. Ten turns after the last full brief the rules go out again.
  // The process that ran the last turn may still be writing. Take the same lock, or this change can be lost.
  edit(path.join(r.cwd,'.git/fleet-node/demo'),s=>{
    for (let i=0;i<9;i++) s.leader!.runs.push({...s.leader!.runs[1],id:'filler-'+i,progressed:true})
  })
  r.call('send','leader','--message','Later step')
  const later=await until(()=>{const l=state(r).leader;return l.runs.length===12 && l.runs[11].state==='passed' && l.runs[11]}) as {answer:string,briefed?:boolean}
  assert.equal(later.answer.split(' ')[0],'full')
  assert.equal(later.briefed,true)
})

test('a leader turn that moves the work clears the idle count',async t=>{
  const r=repo(t)
  const plan=r.file({name:'demo',branch:'integration',base:r.base,checks:{unit:['node','--version']},
    tasks:[{id:'api',agent:{tool:'native',provider:'anthropic'},goal:'build',paths:['api']}],reviewer:{tool:'native',provider:'anthropic'}})
  mock(r,'claude',[
    "if(events().some(e=>e.body==='plan now'))call('init',"+JSON.stringify(plan)+")",
    "emit({type:'result',session_id:process.argv[process.argv.indexOf(process.argv.includes('--resume')?'--resume':'--session-id')+1],is_error:false,result:'ack'})"
  ].join('\n'))
  r.call('run','start','--agent','claude','-f','demo')
  const turn=async (i:number,text:string)=>{
    r.call('-f','demo','send','leader','--message',text)
    await until(()=>state(r).leader.runs.length===i && state(r).leader.state!=='running')
  }
  const idle=async (i:number)=>{
    report(r,'report '+i)
    await until(()=>state(r).leader.runs.length===i && state(r).leader.state!=='running')
  }
  for (let i=2;i<=8;i++) await idle(i)
  assert.equal(r.call('-f','demo','status','leader').tasks[0].remaining,1)
  await turn(9,'plan now')
  const l=state(r).leader
  assert.equal(l.runs[8].progressed,true)
  assert.equal(l.state,'idle')
  assert.equal(r.call('-f','demo','status','leader').tasks[0].remaining,8)
  await idle(10)
  assert.equal(state(r).leader.state,'idle')
  assert.equal(r.call('-f','demo','status','leader').tasks[0].remaining,7)
})

test('the leader hears once about checks that died, without anyone running a command',async t=>{
  const r=repo(t)
  const plan=r.file({name:'demo',branch:'integration',base:r.base,checks:{unit:['node','--version']},
    tasks:[{id:'api',agent:{tool:'native',provider:'anthropic'},goal:'build',paths:['api']}],reviewer:{tool:'native',provider:'anthropic'}})
  mock(r,'claude',[
    "if(events().some(e=>e.kind==='objective'))call('init',"+JSON.stringify(plan)+")",
    "fs.appendFileSync('seen',events().map(e=>e.kind+':'+e.from).join()+'\\n')",
    "emit({type:'result',session_id:process.argv[process.argv.indexOf(process.argv.includes('--resume')?'--resume':'--session-id')+1],is_error:false,result:'ack'})"
  ].join('\n'))
  r.call('run','start','--agent','claude','-f','demo')
  const dir=path.join(r.cwd,'.git/fleet-node/demo')
  edit(dir,s=>{s.tasks[0].checking={id:'lost',commit:s.base,owner:99999999,startedAt:new Date().toISOString(),checks:[]}})
  r.call('-f','demo','wake')
  await until(()=>state(r).leader.runs.length===2 && state(r).leader.state!=='running')
  r.call('-f','demo','wake')
  assert.equal(state(r).leader.runs.length,2)
  assert.deepEqual(fs.readFileSync(path.join(r.cwd,'seen'),'utf8').trim().split('\n'),['objective:user','stalled:api'])
})

test('leader worker instructions and a person\'s message both clear the idle count',async t=>{
  const r=repo(t)
  const plan=r.file({name:'demo',branch:'integration',base:r.base,checks:{unit:['node','--version']},
    tasks:[{id:'api',agent:{tool:'native',provider:'anthropic'},goal:'build',paths:['api']}],reviewer:{tool:'native',provider:'anthropic'}})
  mock(r,'claude',[
    "for (const e of events()) {",
    "  if(e.kind==='objective') call('init',"+JSON.stringify(plan)+")",
    "  if(e.kind==='message'&&e.body==='chat only') call('-f','demo','send','user','--message','still thinking')",
    "  if(e.kind==='message'&&e.body==='guide worker') call('-f','demo','send','api','--message','check edge cases')",
    "}",
    "emit({type:'result',session_id:process.argv[process.argv.indexOf(process.argv.includes('--resume')?'--resume':'--session-id')+1],is_error:false,result:'ack'})"
  ].join('\n'))
  r.call('run','start','--agent','claude','-f','demo')
  const turn=async (i:number,text:string)=>{
    r.call('-f','demo','send','leader','--message',text)
    await until(()=>state(r).leader.runs.length===i && state(r).leader.state!=='running')
  }
  report(r,'report')
  await until(()=>state(r).leader.runs.length===2 && state(r).leader.state!=='running')
  assert.equal(r.call('-f','demo','status','leader').tasks[0].remaining,7)
  await turn(3,'chat only')
  assert.deepEqual([state(r).leader.runs[2].progressed,state(r).leader.runs[2].asked],[false,true])
  assert.equal(r.call('-f','demo','status','leader').tasks[0].remaining,8)
  report(r,'report again')
  await until(()=>state(r).leader.runs.length===4 && state(r).leader.state!=='running')
  assert.equal(r.call('-f','demo','status','leader').tasks[0].remaining,7)
  await turn(5,'guide worker')
  assert.equal(state(r).leader.runs[4].progressed,true)
  assert.equal(r.call('-f','demo','status','leader').tasks[0].remaining,8)
})

const completed="console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}));console.log(JSON.stringify({type:'turn.completed'}))"

test('interactive run starts in chat and a new objective drops publication permission',
  {skip:!typesKeys,timeout:40000},async t=>{
  const r=repo(t)
  r.stub('codex',completed)
  const s=openScreen('node "'+cli+'" run one --agent codex -f demo --publish ready',120,24,
    {cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  await s.see('Ask Fleet anything')
  await until(()=>state(r).leader.state==='idle')
  s.type('/new second\r')
  await s.see('❯ second')
  const name=fs.readdirSync(path.join(r.cwd,'.git/fleet-node')).find(n=>n.startsWith('run-'))!
  // Leaving interrupts a turn, so let the new leader finish first.
  await until(()=>state(r,name).leader.state==='idle')
  s.type('/quit\r')
  assert.equal(await s.exited,0)
  assert.equal(state(r).autoPublish,'ready')
  assert.equal(state(r,name).autoPublish,undefined)
})

test('leader attach reserves the session and drains pending mail on return',async t=>{
  const r=repo(t)
  r.stub('codex',"if(process.argv[2]==='resume'){require('fs').writeFileSync('entered','');"+waitForMail+"}else{"+completed+"}")
  r.call('run','review repo','--agent','codex','-f','demo')
  const child=spawn(process.execPath,[cli,'attach'],{cwd:r.cwd,env:r.env,stdio:'ignore'})
  t.after(()=>{if(child.exitCode===null) child.kill()})
  await until(()=>fs.existsSync(path.join(r.cwd,'entered')))
  assert.match(r.fail('attach').message,/already attached/)
  r.call('send','leader','--message','next')
  r.call('wake')
  assert.equal(state(r).leader.runs.length,1)
  fs.writeFileSync(path.join(r.cwd,'sent'),'')
  await until(()=>state(r).leader.runs.length===2 && state(r).leader.state==='idle')
  assert.equal(child.exitCode,0)
  assert.equal(state(r).leader.attachment,undefined)
})

test('worker attach rejects stale routes and missing worktrees and flags interactive edits',t=>{
  const r=repo(t)
  r.stub('codex',"require('fs').writeFileSync('api',process.argv[2]);"+completed)
  r.init({tasks:[task('api',{tool:'codex'})]})
  r.call('dispatch','api','--wait')
  const worker=state(r).tasks[0]
  assert.equal(r.call('attach','api').cwd,worker.worktree)
  assert.equal(r.invoke('attach','api').status,0)
  assert.equal(state(r).tasks[0].state,'inspection_required')
  fs.renameSync(worker.worktree,worker.worktree+'-moved')
  assert.match(r.fail('attach','api').message,/worktree unavailable/)
  fs.renameSync(worker.worktree+'-moved',worker.worktree)
  r.call('handoff','api','--agent','codex','--summary','inspect changes')
  assert.match(r.fail('attach','api').message,/Assignment changed/)
})

test('leader-selected complex development requires an independent design review before dispatch',t=>{
  const r=repo(t)
  r.stub('codex',completed)
  r.call('run','migrate API and UI','-f','demo')
  const tasks=['api','ui'].map(id=>task(id,{tool:'codex'}))
  const plan={tasks,reviewer:{tool:'codex'},complexity:'complex'}
  assert.throws(()=>r.init(plan),/one-line design/)
  assert.deepEqual(r.init({...plan,design:'Migrate API and UI together'}).tasks,['api','ui'])
  assert.match(r.fail('dispatch','api').message,/audit --design/)
  assert.match(r.fail('dispatch','ui','--wait').message,/audit --design/)
  const peer=(session:string)=>r.stub('codex',[
    "const fs=require('fs'), prompt=process.argv.at(-1)",
    "const input=JSON.parse(fs.readFileSync(fs.readdirSync('.').find(n=>n.startsWith('.review-'))))",
    "if(!prompt.includes('proposed design')||input.tasks.length!==2||input.design!=='Migrate API and UI together')process.exit(4)",
    "const emit=e=>console.log(JSON.stringify(e))",
    "emit({type:'thread.started',thread_id:'"+session+"'})",
    "emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({commit:input.base,coverage:'design',verdict:'pass',findings:[],simplicity:{reuse:'existing',dependencies:'none',complexity:'direct'}})}})",
    "emit({type:'turn.completed'})"
  ].join('\n'))
  peer(sid)
  assert.match(r.fail('audit','--design').error,/Leader session/)
  peer('32345678-1234-1234-1234-123456789abc')
  assert.equal(r.call('audit','--design').state,'pass')
  assert.deepEqual(r.call('status').progress.ready,['api','ui'])
  assert.equal(r.call('claim','api').state,'claimed')
})

test('discussion can become delegated work in the same confirmed leader session',async t=>{
  const r=repo(t)
  const plan=r.file({name:'demo',base:r.base,branch:'integration',complexity:'standard',
    checks:{unit:['true']},tasks:[task('api',{tool:'claude'})],reviewer:{tool:'codex'}})
  mock(r,'claude',[
    "fs.writeFileSync('api','implemented')",
    "emit({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'implemented'})"
  ].join('\n'))
  mock(r,'codex',[
    "emit({type:'thread.started',thread_id:sid})",
    "if(events()[0].kind!=='worker_done'&&(!prompt.includes('discussion only')||!prompt.includes('explicit user requests to delegate')))process.exit(4)",
    "if(events()[0].kind==='objective')answer('proposal')",
    "else if(events()[0].body==='Start a team'){",
    "if(!process.argv.includes('resume')||!process.argv.includes(sid))process.exit(5)",
    "call('init',"+JSON.stringify(plan)+");call('dispatch','api');answer('assigned')",
    "}else answer('worker reported')"
  ].join('\n'))
  assert.equal(r.call('run','Discuss only','-f','demo').answer,'proposal')
  assert.equal(state(r).tasks.length,0)
  r.call('send','leader','--message','Start a team')
  await until(()=>state(r).tasks[0]?.state==='passed' && state(r).leader.runs.length===3 && state(r).leader.state==='idle')
  const s=state(r)
  assert.equal(s.leader.runs[1].session,sid)
  assert.equal(s.tasks[0].runs.length,1)
  // The team is the one the leader planned. Fleet adds no tester of its own.
  assert.deepEqual(s.tasks.map((t:{id:string})=>t.id),['api'])
})

test('a blank /new isolates leader and same-name worker sessions and clears the publication grant',
  {skip:!typesKeys,timeout:30000},async t=>{
  const r=repo(t)
  r.stub('claude',`
    const session_id=process.argv[process.argv.indexOf('--session-id')+1]
    const done=()=>console.log(JSON.stringify({type:'result',session_id,is_error:false,result:'finished'}))
    if (process.env.FLEET_ROLE==='leader') require('readline').createInterface({input:process.stdin}).on('line',done)
    else {require('fs').writeFileSync('api','managed');done()}
  `)
  async function dispatch(name:string) {
    await until(()=>state(r,name).leader.state==='idle')
    const agent={tool:'claude'}
    r.init({name,tasks:[task('api',agent)],reviewer:agent})
    r.call('dispatch','api','--wait','-f',name)
    await until(()=>state(r,name).leader.runs.length===2 && state(r,name).leader.state==='idle')
  }
  const s=openScreen('node "'+cli+'" run first --agent claude -f demo --publish ready',120,24,
    {cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  await s.see('Ask Fleet anything')
  await dispatch('demo')
  s.type('/new\r')
  assert.doesNotMatch(await s.see('Ask a question'),/TEAM \(Tab switch/)
  assert.equal(r.call('list').length,1)
  s.type('another question\r')
  await s.see('❯ another question')
  const name=fs.readdirSync(path.join(r.cwd,'.git/fleet-node')).find(n=>n.startsWith('run-'))!
  await dispatch(name)
  const sessions=new Set<string>()
  for (const run of [state(r),state(r,name)]) {
    const [leader,followup]=run.leader.runs
    assert.equal(followup.session,leader.session)
    for (const attempt of [leader,run.tasks[0].runs[0]]) {
      assert.equal(attempt.state,'passed')
      assert.ok(attempt.session && !attempt.resuming)
      sessions.add(attempt.session)
    }
  }
  assert.equal(sessions.size,4)
  assert.equal(state(r,name).autoPublish,undefined)
  assert.equal(state(r).autoPublish,'ready')
  s.type('/quit\r')
  assert.equal(await s.exited,0)
})

test('the same native ID in different Runs has one writer until the first CLI exits',async t=>{
  const r=repo(t)
  r.stub('codex',`
    if(process.argv[2]==='resume') {
      require('fs').appendFileSync('writers','attached\\n')
      ${waitForMail}
    } else {${completed}}
  `)
  for (const name of ['one','two']) r.call('run','work','--agent','codex','-f',name)
  const child=spawn(process.execPath,[cli,'attach','-f','one'],{cwd:r.cwd,env:r.env,stdio:'ignore'})
  t.after(()=>{if(child.exitCode===null) child.kill()})
  const writers=path.join(r.cwd,'writers')
  await until(()=>fs.existsSync(writers))
  assert.match(r.invoke('attach','-f','two').stderr,/already controlled/)
  assert.equal(fs.readFileSync(writers,'utf8'),'attached\n')
  assert.equal(state(r,'two').leader.attachment,undefined)
  fs.writeFileSync(path.join(r.cwd,'sent'),'')
  await until(()=>child.exitCode===0)
  assert.equal(r.invoke('attach','-f','two').status,0)
  assert.equal(fs.readFileSync(writers,'utf8'),'attached\nattached\n')
})

test('external Claude owners and uncertain session lists block worker resume without spending an attempt',async t=>{
  const r=repo(t)
  r.stub('claude',`
    if (process.argv[2]==='agents') return console.log(process.env.SESSIONS)
    if (process.argv[2]==='--resume' && process.env.EXTERNAL) {
      require('fs').writeFileSync('external','ready')
      return setTimeout(()=>process.exit(),15000)
    }
    const resume=process.argv.includes('--resume')
    const session_id=process.argv[process.argv.indexOf(resume?'--resume':'--session-id')+1]
    console.log(JSON.stringify({type:'result',session_id,is_error:!resume,result:'work'}))
    if (resume) require('fs').writeFileSync('api','done')
    else process.exitCode=1
  `)
  r.init({tasks:[task('api',{tool:'claude'})],reviewer:{tool:'claude'}})
  r.fail('dispatch','api','--wait')
  const original=state(r).tasks[0].runs[0]
  fs.mkdirSync(path.join(r.tmp,'.claude','sessions'),{recursive:true})
  r.env.SESSIONS=JSON.stringify([{sessionId:original.session,pid:process.pid,status:'idle'}])
  assert.match(r.invoke('attach','api').stderr,/active outside Fleet/)
  assert.match(r.fail('resume','api').message,/active outside Fleet/)
  r.env.SESSIONS='unavailable'
  assert.match(r.fail('resume','api').message,/Cannot verify active/)
  assert.deepEqual(state(r).tasks[0].runs,[original])
  r.env.SESSIONS='[]'
  const child=spawn(path.join(r.bin,'claude'),['--resume',original.session],{
    cwd:r.cwd,env:{...r.env,EXTERNAL:'yes'},stdio:'ignore'})
  t.after(()=>{if(child.exitCode===null && !child.killed) child.kill()})
  await until(()=>fs.existsSync(path.join(r.cwd,'external')))
  assert.match(r.fail('resume','api').message,/active outside Fleet/)
  child.kill()
  await until(()=>child.signalCode!==null)
  assert.equal(r.call('resume','api').session,original.session)
})

test('Pi external resume blocks a second writer, but an explicit fork does not',async t=>{
  const r=repo(t)
  r.stub('pi',`
    const fs=require('fs')
    if (process.env.EXTERNAL) {
      fs.writeFileSync(process.env.EXTERNAL,'ready')
      return setTimeout(()=>process.exit(),20000)
    }
    if (process.argv[2]==='--session') return
    const id=process.argv[process.argv.indexOf('--session-id')+1]
    console.log(JSON.stringify({type:'session',id}))
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',provider:'minimax',
      model:'test',stopReason:'stop',content:[{type:'text',text:'ready'}]}}))
  `)
  r.call('run','draft','-f','demo','--agent','pi','--provider','minimax','--model','test')
  const id=state(r).leader.runs[0].session
  for (const flag of ['--session','--fork']) {
    const child=spawn(path.join(r.bin,'pi'),[flag,id],{cwd:r.cwd,env:{...r.env,EXTERNAL:flag},stdio:'ignore'})
    try {
      await until(()=>fs.existsSync(path.join(r.cwd,flag)))
      const result=r.invoke('attach')
      if (flag==='--session') assert.match(result.stderr,/active outside Fleet/)
      else assert.equal(result.status,0,result.stderr)
    } finally {child.kill()}
    await until(()=>child.signalCode!==null)
  }
})
