import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {repo,cli,task,native,sid,waitForMail,until} from './helpers.ts'

const emit="process.on('beforeExit',()=>console.log(JSON.stringify({type:'turn.completed'})));console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}));"
const codex={tool:'codex'}
test('idle leader exposes missing plan, enforces vendor scope and cannot pass its own review',t=>{
  const r=repo(t)
  r.stub('codex',emit)
  r.stub('gemini','')
  const first=r.call('run','build','-f','demo','--vendors','openai,anthropic')
  assert.equal(first.state,'planning_required')
  assert.throws(()=>r.init({reviewer:{tool:'gemini'}}),/authorized vendors/)
  assert.throws(()=>r.init(),/singleVendorReason/)
  r.init({singleVendorReason:'quota'})
  const progress=r.call('status').progress
  assert.equal(progress.singleVendorReason,'quota')
  assert.equal(progress.nextAction,'dispatch_required')
  const head=r.develop()
  assert.match(r.fail('audit','--review',r.review(head,{session:sid})).error,/Leader session/)
  r.fail('gate')
  assert.match(r.fail('audit','--review',r.review(head,{simplicity:{}})).error,/complexity/)
  r.call('audit','--review',r.review(head))
  r.call('gate')
})

test('a reverted write to a sibling task cannot pass finish',t=>{
  const r=repo(t)
  r.init({tasks:[task(),task('ui')]})
  const {worktree,brief}=r.call('claim','api')
  r.call('bind','api','--session','dev','--brief',brief.id)
  fs.writeFileSync(path.join(worktree,'ui'),'private')
  r.commit(worktree)
  fs.unlinkSync(path.join(worktree,'ui'))
  fs.writeFileSync(path.join(worktree,'api'),'done')
  r.commit(worktree)
  assert.match(r.fail('finish','api','--session','dev').message,/history/)
  r.fail('gate')
})

test('claimed mandatory mail survives resume with its ID and cannot be ignored',t=>{
  const r=repo(t)
  r.stub('codex',emit+[
    "const fs=require('fs')",
    "if(!process.argv.includes('resume'))fs.writeFileSync('api','done')",
    "else {const m=JSON.parse(process.argv.at(-1).split('Messages: ')[1].split('\\n')[0])[0]",
    "if(m.action!=='ack'||!m.redelivered||!m.required||m.previousTurns||m.key)process.exit(7)",
    "require('child_process').execFileSync(process.execPath,["+JSON.stringify(cli)+",'ack',m.id])}"
  ].join('\n'))
  r.init({tasks:[task('api',codex)]})
  const {worktree}=r.call('claim','api')
  const args=['send','api','--key','check','--message','confirm scope']
  const msg=r.call(...args,'--require-ack')
  r.fail(...args)
  assert.equal(r.call(...args,'--require-ack').id,msg.id)
  assert.match(r.fail('dispatch','api','--wait').error,/Unacknowledged/)
  r.fail('finish','api')
  r.call('resume','api','--verify-only')
  const m=r.call('history').mail.find((x:Record<string,unknown>)=>x.id===msg.id)
  assert.equal(m.ack.by,'api')
  assert.equal(m.previousTurns.length,1)
  r.commit(worktree)
  r.integrate()
})

test('a message sent to a working turn is delivered even when the turn ends without reading it',async t=>{
  const r=repo(t)
  const started=path.join(r.tmp,'started'), sent=path.join(r.tmp,'sent')
  // The first turn never looks at its inbox. The resumed one must be handed the message, once and as plain mail.
  r.stub('codex',emit+[
    "const fs=require('fs')",
    "if(process.argv.includes('resume')){",
    "  const m=JSON.parse(process.argv.at(-1).split('Messages: ')[1].split('\\n')[0])",
    "  if(m.length!==1||m[0].body!=='also update the docs'||m[0].required||m[0].redelivered)process.exit(7)",
    "  fs.writeFileSync('api','done, with docs')",
    "} else {",
    "  fs.writeFileSync('api','done');fs.writeFileSync("+JSON.stringify(started)+",'')",
    "  const timer=setInterval(()=>{if(fs.existsSync("+JSON.stringify(sent)+"))clearInterval(timer)},50);setTimeout(()=>process.exit(3),15000).unref()",
    "}"
  ].join('\n'))
  r.init({tasks:[task('api',codex)]})
  r.call('claim','api')
  const proc=spawn(process.execPath,[cli,'dispatch','api','--wait'],{cwd:r.cwd,env:r.env})
  const done=new Promise(resolve=>proc.once('exit',resolve))
  await until(()=>fs.existsSync(started),'the worker turn to start')
  const msg=r.call('send','api','--message','also update the docs')
  fs.writeFileSync(sent,'')
  assert.notEqual(await done,0)
  const missed=r.call('history')
  assert.equal(missed.tasks[0].state,'failed')
  assert.match(missed.tasks[0].runs[0].error,/never read/)
  assert.equal(missed.mail.find((m:Record<string,unknown>)=>m.id===msg.id).status,'queued')
  assert.match(r.fail('finish','api').message,/successful CLI attempt/)
  r.call('resume','api')
  const s=r.call('history')
  assert.equal(s.tasks[0].state,'passed')
  assert.equal(s.mail.find((m:Record<string,unknown>)=>m.id===msg.id).turn,s.tasks[0].runs[1].id)
})

test('handoff forwards queued guidance, human decision and explicit native ACK',t=>{
  const r=repo(t)
  r.stub('codex',emit+'process.exit(1)')
  r.init({tasks:[task('api',codex)]})
  r.call('claim','api')
  r.fail('dispatch','api','--wait')
  const msg=r.call('send','api','--message','reuse parser','--require-ack')
  const gate=r.call('gates','create','api','--message','format?')
  r.call('gates','resolve',gate.id,'--message','array')
  const {brief,worktree}=r.call('handoff','api','--agent','native','--provider','openai','--summary','tests','--reason','quota')
  assert.match(brief.prompt,/reuse parser/)
  assert.match(brief.prompt,/array/)
  const bind=['bind','api','--session','new','--brief',brief.id]
  r.call(...bind)
  fs.writeFileSync(path.join(worktree,'api'),'done')
  r.commit(worktree)
  assert.match(r.fail('finish','api','--session','new').message,/Unacknowledged/)
  r.fail(...bind,'--ack',gate.id)
  r.call(...bind,'--ack',msg.id)
  r.integrate('api','--session','new')
})

test('verification-only worker needs executable evidence without a new commit',t=>{
  const r=repo(t)
  r.stub('codex',emit)
  r.init({tasks:[task(),{id:'verify',type:'verify',goal:'test API',agent:codex,after:['api']}]})
  const head=r.develop()
  r.call('claim','verify')
  r.call('dispatch','verify','--wait')
  const proof=r.call('finish','verify')
  assert.equal(proof.commit,head)
  assert.equal(proof.checks[0].code,0)
  r.call('audit','--review',r.review(head))
  r.call('gate')
})

test('native verification cannot claim passing checks or alter the checkout',t=>{
  const r=repo(t)
  r.init({tasks:[{id:'check',type:'verify',goal:'verify',agent:native}],checks:{bad:['node','-e','process.exit(1)']}})
  const {worktree,brief}=r.call('claim','check')
  r.call('bind','check','--brief',brief.id,'--session','test')
  const file=path.join(worktree,'unexpected')
  fs.writeFileSync(file,'bad')
  r.fail('finish','check','--session','test')
  fs.unlinkSync(file)
  assert.match(r.fail('finish','check','--session','test').message,/Failed check/)
  r.fail('gate')
})

test('resume drains new messages once without replaying an uncertain objective',async t=>{
  const r=repo(t)
  r.stub('codex',emit+[
    "if(!process.argv.includes('resume')) process.exit(1)",
    "const events=JSON.parse(process.argv.at(-1).split('Incoming events: ').at(-1))",
    "if(events[0].kind==='resume'){require('fs').writeFileSync('signal','1');"+waitForMail+"}",
    "else if(events.length!==1 || events[0].body!=='follow up')process.exit(2)"
  ].join('\n'))
  r.fail('run','original','-f','demo')
  const proc=spawn(process.execPath,[cli,'resume','leader'],{cwd:r.cwd,env:r.env})
  const done=new Promise(resolve=>proc.once('exit',resolve))
  await until(()=>fs.existsSync(path.join(r.cwd,'signal')),'the leader turn to start')
  r.call('send','leader','--message','follow up')
  fs.writeFileSync(path.join(r.cwd,'sent'),'1')
  assert.equal(await done,0)
  const s=r.call('history')
  assert.equal(s.leader.runs.length,3)
  assert.equal(s.mail[0].status,'uncertain')
  assert.equal(s.mail.find((m:Record<string,unknown>)=>m.body==='follow up').turn,s.leader.runs[2].id)
})

test('generic throttling and model prose do not waive Resume First',t=>{
  const r=repo(t)
  r.stub('agy',"console.log(JSON.stringify({event:'result',result:{status:'ERROR',conversation_id:'"+sid+"',error:'429 temporary rate limit',response:'quota exhausted'}}));process.exit(1)")
  r.stub('pi','')
  r.stub('codex','')
  r.init({tasks:[task('api',{tool:'agy',model:'Gemini High',transport:'cli'})],reviewer:codex,alternates:[{tool:'pi',provider:'deepseek',model:'chat'}]})
  r.call('claim','api')
  r.fail('dispatch','api','--wait')
  assert.match(r.fail('handoff','api','--agent','pi','--provider','deepseek','--model','chat','--summary','test').message,/resume/)
})

for (const mode of ['resume','handoff']) test('expired login preserves draft for '+mode,t=>{
  const r=repo(t)
  r.stub('agy',[
    "const fs=require('fs'),again=process.argv.includes('--conversation')",
    "if(!again)fs.writeFileSync('api','draft')",
    "else {if(fs.readFileSync('api','utf8')!=='draft')process.exit(2);fs.appendFileSync('api',' done')}",
    "console.log(JSON.stringify({event:'result',result:{conversation_id:'"+sid+"',status:again?'SUCCESS':'ERROR',error:again?'':'session expired PRIVATE_DETAIL'}}))",
    "process.exit(again?0:1)"
  ].join('\n'))
  r.stub('codex','')
  r.stub('claude','')
  r.init({tasks:[task('api',{tool:'agy',model:'Gemini High',transport:'cli'})],reviewer:codex,alternates:[native,{tool:'claude'}]})
  const {worktree}=r.call('claim','api')
  assert.equal(r.fail('dispatch','api','--wait').failure,'login_required')
  assert.ok(!JSON.stringify(r.call('inbox')).includes('PRIVATE_DETAIL'))
  assert.deepEqual(r.call('status').progress.login,['api'])
  const args=['handoff','api','--agent','native','--provider','openai','--summary','finish tests']
  r.fail(...args,'--reviewer','claude')
  Object.assign(r.env,{FLEET_ROLE:'leader',FLEET_NAME:'demo'})
  assert.match(r.fail('resume','api').message,/sign in/)
  assert.match(r.fail(...args,'--reviewer','claude','--reason','switch').message,/human/)
  delete r.env.FLEET_ROLE
  assert.equal(r.call('history').tasks[0].runs.length,1)
  if(mode==='resume'){
    assert.equal(r.call('resume','api').evidence,'confirmed')
    assert.equal(fs.readFileSync(path.join(worktree,'api'),'utf8'),'draft done')
  }else{
    args.push('--reason','manual transfer')
    assert.match(r.fail(...args).message,/vendor diversity/)
    const next=r.call(...args,'--reviewer','claude')
    assert.equal(fs.readFileSync(path.join(next.worktree,'api'),'utf8'),'draft')
    assert.ok(next.brief.prompt.includes('login_required'))
    assert.ok(!next.brief.prompt.includes('PRIVATE_DETAIL')&&!next.brief.prompt.includes(sid))
  }
})

test('leader pauses after expired login until the user resumes the same session',t=>{
  const r=repo(t)
  r.stub('codex',emit+"if(!process.argv.includes('resume'))console.log(JSON.stringify({type:'turn.failed',error:{message:'session expired'}}));else if(!process.argv.includes('"+sid+"'))process.exit(2)")
  assert.match(r.fail('run','build','-f','demo').error,/sign in/i)
  assert.deepEqual(r.call('status').progress.login,['leader'])
  assert.equal(r.call('wake').turns,1)
  r.call('resume','leader')
  assert.deepEqual(r.call('status').progress.login,[])
  assert.equal(r.call('history').leader.runs[1].evidence,'confirmed')
})

test('expired reviewer waits for a human audit rather than rotating or retrying',t=>{
  const r=repo(t)
  r.stub('codex',emit+"console.log(JSON.stringify({type:'turn.failed',error:{message:'token expired'}}))")
  r.stub('claude','')
  r.init({reviewer:{tool:'claude'},alternates:[codex]})
  r.develop()
  r.stub('claude',"console.log(JSON.stringify({type:'result',is_error:true,error:'authentication_error'}))")
  assert.match(r.fail('audit').error,/sign in/i)
  assert.deepEqual(r.call('status').progress.login,['review'])
  Object.assign(r.env,{FLEET_ROLE:'leader',FLEET_NAME:'demo'})
  assert.match(r.fail('audit').message,/sign in/)
  assert.match(r.fail('handoff','review','--agent','codex','--summary','change').message,/sign-in/)
})

test('reviewer quota pauses the route and handoff shares the per-commit review budget',t=>{
  const r=repo(t)
  r.stub('claude',"console.log(JSON.stringify({type:'result',is_error:true,error:'quota_exhausted'}))")
  r.stub('gemini',"process.exit(2)")
  r.init({reviewer:{tool:'claude'},alternates:[{tool:'gemini'}]})
  r.develop()
  Object.assign(r.env,{FLEET_ROLE:'leader',FLEET_NAME:'demo'})
  assert.equal(r.fail('audit').run.failure,'quota_exhausted')
  assert.match(r.fail('audit').message,/quota exhausted/)
  r.call('handoff','review','--agent','gemini','--summary','quota exhausted')
  assert.equal(r.fail('audit').run.agent.tool,'gemini')
  assert.match(r.fail('audit').message,/budget/)
  assert.match(r.fail('audit','--once').message,/Only a user/)
  delete r.env.FLEET_ROLE
  assert.equal(r.fail('audit','--once').run.agent.tool,'gemini')
  assert.match(r.fail('audit').message,/budget/)
  assert.equal(r.call('history').audits.length,3)
  r.git(r.cwd,'commit','--allow-empty','-qm','new head')
  assert.equal(r.fail('audit').run.agent.tool,'gemini')
})
