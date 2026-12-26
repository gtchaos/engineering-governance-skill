import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {repo,task,native,cli,sid,until} from './helpers.ts'
import {planTasks} from '../src/store/plan.ts'
import {verify} from '../src/governance/git.ts'

for (const scope of ['../escape','.git/config','/etc','./foo','a//b','*.ts','a\\b','a/..','a/','']) {
  test('reject path '+scope,()=>assert.throws(()=>planTasks([{...task(),paths:[scope]}])))
}
test('dependency and shared-contract validation',()=>{
  const a=task(), b=task('db')
  assert.throws(()=>planTasks([a,a]))
  assert.throws(()=>planTasks([{...a,after:['db']},b]))
  assert.throws(()=>planTasks([a,{...b,paths:['API/x']}]))
  assert.throws(()=>planTasks([a,b].map(t=>({...t,contracts:['schema']}))))
  assert.equal(planTasks([a,{...b,after:['api'],paths:['api/x']}]).length,2)
})
test('atomic competing claims respect capacity',async t=>{
  const r=repo(t)
  r.init({limit:1,tasks:[task(),task('db')]})
  const codes=await Promise.all(['api','db'].map(async k=>{
    const p=spawn(process.execPath,[cli,'claim',k],{cwd:r.cwd,env:r.env,stdio:'ignore'})
    return (await once(p,'exit'))[0]
  }))
  assert.deepEqual(codes.sort(),[0,2])
  assert.equal(r.call('status').slots,0)
})
test('native references, dependencies, stale review, clean worktree retention',t=>{
  const r=repo(t)
  r.init({tasks:[task(),{...task('db'),after:['api']}]})
  r.fail('claim','db')
  const {worktree}=r.call('claim','api')
  r.call('bind','api','--brief',r.call('brief','api').id,'--session','host','--tokens','102','--effort','high','--model','x')
  r.fail('bind','api','--brief',r.call('brief','api').id,'--session','other')
  r.fail('resume','api')
  assert.equal(r.call('status','api').tasks[0].reportedTokens,102)
  fs.writeFileSync(path.join(worktree,'api'),'ok\n')
  r.commit(worktree)
  // Finish brings the accepted commit into the integration branch, so the dependent task is ready at once.
  const done=r.call('finish','api','--session','host')
  assert.equal(done.integrated,true)
  assert.equal(r.git(r.cwd,'rev-parse','integration'),done.commit)
  const head=r.develop('db')
  r.fail('gate')
  for(const bad of [{session:'host'},{commit:r.base},{findings:['bug']},{coverage:''}]) {
    r.fail('audit','--review',r.review(head,bad))
    r.fail('gate')
  }
  r.call('audit','--review',r.review(head,{tokens:0}))
  assert.equal(r.call('status','review').tasks[0].tokens,'0 (partial)')
  assert.equal(r.call('gate').commit,head)
  fs.writeFileSync(path.join(worktree,'new'),'keep')
  r.fail('cleanup','api')
  fs.unlinkSync(path.join(worktree,'new'))
  r.call('cleanup','api')
  assert.ok(!fs.existsSync(worktree))
  r.git(r.cwd,'commit','--allow-empty','-qm','moved')
  assert.equal(r.call('status').audit,'stale')
  r.fail('gate')
})
test('protected change requires approval on the exact integration SHA',t=>{
  const r=repo(t)
  r.init({tasks:[{...task(),paths:['package.json']}]})
  const {worktree}=r.call('claim','api')
  r.call('bind','api','--brief',r.call('brief','api').id,'--session','dev')
  fs.writeFileSync(path.join(worktree,'package.json'),'{}\n')
  r.commit(worktree)
  const head=r.integrate('api','--session','dev')
  r.call('audit','--review',r.review(head))
  assert.equal(r.fail('gate').state,'review_required')
  r.fail('approve','--commit',r.base,'--reason','bad')
  r.call('approve','--commit',head,'--reason','owner approval record')
  r.call('gate')
})
test('base policy, staging reversals, hidden index and whitespace',t=>{
  const r=repo(t)
  const policy=path.join(r.cwd,'.coding-fleet.json')
  fs.writeFileSync(policy,JSON.stringify({version:1,protected_paths:['api/**'],required_checks:['lint']}))
  const base=r.commit(r.cwd)
  assert.match(r.fail('init',r.file({name:'demo',base,branch:'integration',checks:{unit:['true']},tasks:[task()],reviewer:native})).message,/required/)
  fs.writeFileSync(policy,'{}')
  fs.mkdirSync(path.join(r.cwd,'api'))
  fs.writeFileSync(path.join(r.cwd,'api','a'),'a')
  r.git(r.cwd,'add','.')
  fs.writeFileSync(path.join(r.cwd,'README'),'trailing  \n')
  const report=verify(r.cwd,base)
  assert.equal(report.code,3)
  assert.equal(report.tracked_diff_check_passed,false)
  assert.ok(report.protected_paths.includes('api/a'))
  r.git(r.cwd,'update-index','--assume-unchanged','README')
  assert.ok(verify(r.cwd,base).index_visibility_flags.README)
  r.fail('verify','--base','missing','--worktree')
})
test('CLI worker stop, resume, logs, diff, independent agy audit and exact gate',async t=>{
  const r=repo(t)
  const skill=path.join(r.tmp,'.codex/skills/competency-check')
  fs.mkdirSync(skill,{recursive:true})
  fs.writeFileSync(path.join(skill,'SKILL.md'),'private local guidance')
  r.stub('codex',[
    "const fs=require('fs')",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}))",
    "console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:11,output_tokens:4,cached_input_tokens:8}}))",
    "if(!process.argv.at(-1).startsWith('Fleet role: Worker')||!process.argv.at(-1).includes('Justify new dependencies'))process.exit(7)",
    "const prompt=process.argv.at(-1), local=fs.readFileSync(process.env.HOME+'/.codex/skills/competency-check/SKILL.md','utf8')",
    "if(!prompt.includes('competency-check')||prompt.includes(local)||prompt.includes('Messages: []'))process.exit(7)",
    // A worker is told how to reach this CLI. A bare fleet may not be on its PATH.
    "if(!/Use this CLI argv prefix[^\\n]*bin\\/fleet\\.ts/.test(process.argv.at(-1)))process.exit(6)",
    "if(!process.argv.includes('resume')){fs.writeFileSync('api','draft');setTimeout(()=>{},20000)}",
    "else {if(!process.argv.includes('"+sid+"')||fs.readFileSync('api','utf8')!=='draft')process.exit(8);fs.writeFileSync('api','done')}"
  ].join('\n'))
  r.stub('agy',[
    "const commit=require('child_process').execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()",
    "if(!process.argv.at(-1).startsWith('Fleet role: Reviewer')||!process.argv.at(-1).includes('dependency tradeoffs'))process.exit(8)",
    "const response=JSON.stringify({commit,verdict:'pass',simplicity:{reuse:'existing API',dependencies:'none',complexity:'direct'},findings:[],coverage:'checked'})",
    "console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response,conversation_id:'22345678-1234-1234-1234-123456789abc',usage:{total_tokens:90}}}))"
  ].join('\n'))
  r.init({tasks:[{...task('api',{tool:'codex',effort:'high'}),skills:['competency-check']}],reviewer:{tool:'agy',model:'Gemini Neon High',transport:'cli'}})
  const {worktree}=r.call('claim','api')
  const proc=spawn(process.execPath,[cli,'dispatch','api','--wait'],{cwd:r.cwd,env:r.env})
  const done=once(proc,'exit')
  await until(()=>fs.existsSync(path.join(worktree,'api')),'the worker to write its file')
  const row=r.call('status','api').tasks[0]
  assert.equal(row.session,sid)
  r.fail('dispatch','api','--wait')
  r.fail('stop','api','--attempt','old')
  r.fail('recover','api')
  assert.match(r.fail('stop','api','--session','wrong').message,/Session changed/)
  r.call('stop','api','--session',sid,'--attempt',row.attempt)
  assert.match(r.fail('handoff','api','--agent','codex','--effort','high','--summary','retry','--session','wrong').message,/Session changed/)
  assert.equal((await done)[0],1)
  assert.equal(r.call('status').progress.nextAction,'user_stopped')
  Object.assign(r.env,{FLEET_ROLE:'leader',FLEET_NAME:'demo'})
  assert.match(r.fail('resume','api').message,/Stopped by user/)
  assert.match(r.fail('handoff','api','--agent','codex','--effort','high','--summary','retry').message,/Stopped by user/)
  delete r.env.FLEET_ROLE
  assert.match(r.call('logs','api'),/thread.started/)
  assert.match(r.call('diff','api'),/api/)
  r.fail('resume','api','--session','wrong')
  assert.equal(r.call('resume','api').evidence,'confirmed')
  assert.equal(r.call('status','api').tasks[0].reportedTokens,30)
  r.fail('resume','api')
  r.commit(worktree)
  const head=r.integrate()
  r.fail('audit','--review',r.file({commit:head}))
  r.call('audit')
  assert.equal(r.call('gate').commit,head)
  assert.equal(r.call('status','review').tasks[0].reportedTokens,90)
})
test('a later cleanup cannot conceal a modified checkout from the next check',t=>{
  const r=repo(t)
  r.init({checks:{
    prepare:[process.execPath,'-e',"require('fs').writeFileSync('api','temporary')"],
    unit:[process.execPath,'-e',"if(require('fs').readFileSync('api','utf8')!=='temporary') process.exit(1)"],
    cleanup:['git','restore','--','api']
  }})
  const head=r.develop('api','committed')
  const audit=r.fail('audit','--review',r.review(head))
  assert.match(audit.error,/checkout changed after prepare/)
  assert.equal(audit.checks.length,1)
  r.fail('gate')
})
test('failed checks and modified audit checkout cannot pass',t=>{
  const r=repo(t)
  r.init({checks:{unit:[process.execPath,'-e',"require('fs').writeFileSync('api','tamper')"]}})
  const head=r.develop()
  r.fail('audit','--review',r.review(head))
  r.fail('gate')
  assert.equal(fs.readFileSync(path.join(r.cwd,'api'),'utf8'),'change\n')
  r.fail('repair','--plan',r.file({tasks:[task('unrelated')]}),'--commit',head,'--reason','feedback')
})
test('controlled vendor handoff keeps the previous checkout and rejects unexpected edits',t=>{
  const r=repo(t)
  r.stub('codex',"require('fs').writeFileSync('api','draft');process.exit(1)")
  r.stub('claude',"console.log('{}')")
  r.init({tasks:[task('api',{tool:'codex'})],reviewer:{tool:'claude'},alternates:[native]})
  const old=r.call('claim','api').worktree
  r.fail('dispatch','api','--wait')
  r.fail('resume','api')
  r.fail('handoff','api','--agent','gemini','--summary','draft')
  const next=r.call('handoff','api','--agent','native','--provider','openai','--summary','draft')
  assert.equal(fs.readFileSync(path.join(next.worktree,'api'),'utf8'),'draft')
  assert.ok(fs.existsSync(old))
})

test('three failures in a row stop the task, counting the original run and every exact retry',t=>{
  const r=repo(t)
  r.stub('claude',"console.log(JSON.stringify({type:'result',is_error:true,session_id:process.argv[process.argv.indexOf(process.argv.includes('--resume')?'--resume':'--session-id')+1]}));process.exit(1)")
  r.init({tasks:[task('api',{tool:'claude'})],reviewer:{tool:'claude'}})
  r.call('claim','api')
  const first=r.fail('dispatch','api','--wait')
  for(let i=0;i<2;i++) assert.equal(r.fail('resume','api').session,first.session)
  assert.match(r.fail('resume','api').message,/budget/)
  assert.equal(r.call('status','api').tasks[0].attempts,3)
})
test('controller loss keeps worker evidence and never relaunches on recover',t=>{
  const r=repo(t)
  r.stub('codex',"console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}));process.exit(1)")
  r.init({tasks:[task('api',{tool:'codex'})]})
  r.call('claim','api')
  const result=r.fail('dispatch','api','--wait')
  const state=r.call('history')
  const current=state.tasks[0]
  current.state='running'
  Object.assign(current.runs[0],{state:'running',session:null,owner:2147483600,pid:2147483600})
  fs.writeFileSync(path.join(r.cwd,'.git/fleet-node/demo/state.json'),JSON.stringify(state))
  const recovered=r.call('recover','api')
  assert.equal(recovered.session,result.session)
  assert.equal(recovered.state,'interrupted')
  r.fail('recover','api')
  assert.equal(r.call('history').tasks[0].runs.length,1)
})
test('no fresh session on timeout without ID, no unapproved route',t=>{
  const r=repo(t)
  r.stub('codex',"setTimeout(()=>{},30000)")
  r.stub('claude',"process.exit(1)")
  r.init({singleVendorReason:'Claude not authorized',tasks:[task('api',{tool:'codex'})]})
  r.call('claim','api')
  assert.equal(r.fail('dispatch','api','--wait','--timeout','1').state,'timed_out')
  assert.match(r.fail('resume','api').message,/session/)
  r.fail('handoff','api','--agent','claude','--summary','no work')
  r.fail('finish','api')
})
test('external output cannot be replaced before finish',t=>{
  const r=repo(t)
  r.stub('codex',"console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}));require('fs').writeFileSync('api','worker');console.log(JSON.stringify({type:'turn.completed'}))")
  r.init({tasks:[task('api',{tool:'codex'})]})
  const dir=r.call('claim','api').worktree
  r.call('dispatch','api','--wait')
  fs.writeFileSync(path.join(dir,'api'),'other')
  r.commit(dir)
  r.fail('finish','api')
  r.fail('gate')
})
test('same vendor aliases cannot provide cross-vendor evidence',t=>{
  const r=repo(t)
  r.stub('agy','')
  r.stub('gemini','')
  r.stub('codex','')
  assert.throws(()=>r.init({tasks:[task('api',{tool:'gemini'})],reviewer:{tool:'agy',model:'Gemini Flash',transport:'cli'},
    alternates:[{tool:'codex'}]}),/independent/)
})
test('repair keeps scope, audit history and original trust root',t=>{
  const r=repo(t)
  r.init()
  const head=r.develop()
  r.fail('audit','--review',r.review(head,{verdict:'fail',findings:['missing upper bound']}))
  const file=r.file({tasks:[{...task('fix'),paths:['api']}]})
  r.call('repair','--plan',file,'--reason','boundary','--commit',head)
  const {worktree,brief}=r.call('claim','fix')
  assert.match(brief.prompt,/missing upper bound/)
  assert.match(r.call('brief','review').prompt,/missing upper bound/)
  r.call('bind','fix','--brief',r.call('brief','fix').id,'--session','fix-session')
  fs.writeFileSync(path.join(worktree,'api'),'fixed\n')
  r.commit(worktree)
  const next=r.integrate('fix','--session','fix-session')
  r.fail('gate')
  r.call('audit','--review',r.review(next))
  assert.equal(r.call('gate').commit,next)
  assert.equal(r.call('history').audits[0].state,'superseded')
})

for (const file of ['.github/workflows/build.yml','tools/AGENTS.md','src/package.json','skills/demo/SKILL.md','go.mod']) {
  test('untracked protection '+file,t=>{
    const r=repo(t), target=path.join(r.cwd,file)
    fs.mkdirSync(path.dirname(target),{recursive:true})
    fs.writeFileSync(target,'test')
    const check=verify(r.cwd,r.base)
    assert.equal(check.code,3)
    assert.deepEqual(check.protected_paths,[file])
  })
}

test('staged protected edit reversed on disk remains visible',t=>{
  const r=repo(t)
  const file=path.join(r.cwd,'package.json')
  fs.writeFileSync(file,'{}\n')
  const base=r.commit(r.cwd)
  fs.writeFileSync(file,'{}  \n')
  r.git(r.cwd,'add','.')
  fs.writeFileSync(file,'{}\n')
  const v=verify(r.cwd,base)
  assert.equal(v.code,3)
  assert.equal(v.tracked_diff_check_passed,false)
  assert.deepEqual(v.changes_by_scope.staged,['package.json'])
  assert.deepEqual(v.changes_by_scope.unstaged,['package.json'])
  assert.equal(verify(r.cwd,base,'HEAD').code,0)
})
test('untrusted candidate policy does not override base',t=>{
  const r=repo(t)
  fs.writeFileSync(path.join(r.cwd,'.coding-fleet.json'),'invalid')
  const head=r.commit(r.cwd)
  assert.equal(verify(r.cwd,r.base,head).code,3)
  assert.throws(()=>verify(r.cwd,head))
})
test('advisory paths, hidden index and custom policy are distinct',t=>{
  const r=repo(t)
  fs.writeFileSync(path.join(r.cwd,'test.spec.ts'),'test')
  fs.writeFileSync(path.join(r.cwd,'go.sum'),'test')
  assert.deepEqual(verify(r.cwd,r.base).review_paths,['go.sum','test.spec.ts'])
  assert.equal(verify(r.cwd,r.base).code,0)
  assert.equal(verify(r.cwd,r.base,undefined,['*.ts']).code,3)
  r.git(r.cwd,'update-index','--skip-worktree','README')
  assert.equal(verify(r.cwd,r.base).code,3)
  assert.equal(verify(r.cwd,r.base,'HEAD').code,0)
})

test('init creates a missing integration branch at the base and records the startup policy',t=>{
  const r=repo(t)
  const base=r.git(r.cwd,'rev-parse','HEAD')
  r.init({branch:'fresh'},'--permissions','ask','--publish','draft')
  assert.equal(r.git(r.cwd,'rev-parse','refs/heads/fresh'),base)
  const s=r.call('history')
  assert.equal(s.permissions,'ask')
  assert.equal(s.autoPublish,'draft')
  assert.match(r.invoke('init','x','--permissions','always').stderr,/auto or ask/)
})

test('an agent cannot set the startup policy and the default is automatic',t=>{
  const r=repo(t)
  r.env.FLEET_ROLE='leader'
  assert.match(r.invoke('init','x','--publish','ready').stderr,/Only a user/)
  delete r.env.FLEET_ROLE
  r.init()
  const s=r.call('history')
  assert.equal(s.permissions,'auto')
  assert.equal(s.autoPublish,undefined)
})

for (const mode of ['auto','ask']) test('headless Claude and Codex follow the startup permission policy while reviewers stay read-only · '+mode,t=>{
  const r=repo(t)
  r.stub('claude',"console.log(JSON.stringify({type:'result',is_error:false,result:'ok',session_id:process.argv[process.argv.indexOf('--session-id')+1]}))")
  r.stub('codex',"console.log(JSON.stringify({type:'thread.started',thread_id:'12345678-1234-1234-1234-123456789abc'}));console.log(JSON.stringify({type:'turn.completed'}))")
  r.init({tasks:[task('api',{tool:'claude'}),task('web',{tool:'codex'})],reviewer:{tool:'codex'}},'--permissions',mode)
  r.invoke('dispatch','api','--wait','--json')
  r.invoke('dispatch','web','--wait','--json')
  const [api,web]=r.call('history').tasks
  assert.equal(api.runs[0].argv.includes('bypassPermissions'),mode==='auto')
  assert.equal(api.runs[0].argv.includes('--permission-mode'),mode==='auto')
  assert.equal(web.runs[0].argv[web.runs[0].argv.indexOf('--sandbox')+1],mode==='auto'?'danger-full-access':'workspace-write')
})

test('cleanup removes retained worktrees and keeps a dirty one until a user discards it',t=>{
  const r=repo(t)
  r.init()
  r.develop('api')
  const state=path.join(r.cwd,'.git/fleet-node/demo/state.json')
  const s=JSON.parse(fs.readFileSync(state,'utf8'))
  const [clean,dirty]=['old-clean','old-dirty'].map(name=>path.join(r.tmp,name))
  for (const dir of [clean,dirty]) r.git(r.cwd,'worktree','add','-q','--detach',dir,r.base)
  fs.writeFileSync(path.join(dirty,'draft'),'partial')
  s.tasks[0].retained=[clean,dirty,path.join(r.tmp,'gone')]
  fs.writeFileSync(state,JSON.stringify(s))
  const first=r.call('cleanup','api')
  assert.deepEqual(first.removed,[s.tasks[0].worktree,clean])
  assert.deepEqual(first.kept,[dirty])
  assert.match(first.next,/--retained/)
  assert.ok(fs.existsSync(path.join(dirty,'draft')))
  r.env.FLEET_ROLE='leader'
  assert.match(r.invoke('cleanup','api','--retained').stderr,/Only a user/)
  delete r.env.FLEET_ROLE
  assert.deepEqual(r.call('cleanup','api','--retained').removed,[dirty])
  assert.ok(!fs.existsSync(dirty))
  assert.equal(r.call('history').tasks[0].retained,undefined)
  assert.match(r.invoke('cleanup','api').stderr,/Already cleaned/)
})

test('read positions live in one file and repeated status reads reuse an unchanged log',async t=>{
  const r=repo(t)
  r.init()
  const dir=path.join(r.cwd,'.git/fleet-node/demo')
  const {unreadMail,markRead}=await import('../src/tui/thread.ts')
  const mail=[1,2,3].map(n=>({id:'m'+n,from:n<3?'api':'leader',to:'user',kind:'message',body:'x'})) as never
  assert.deepEqual([...unreadMail(dir,mail)],[['api','m2'],['leader','m3']])
  markRead(dir,'api','m2')
  markRead(dir,'leader','m3')
  assert.equal(unreadMail(dir,mail).size,0)
  assert.deepEqual(fs.readdirSync(dir).filter(f=>/seen|read/.test(f)),['read.json'])
  const {observe}=await import('../src/agents/agents.ts')
  const log=path.join(r.tmp,'run.log')
  const line=(n:number)=>JSON.stringify({type:'turn.completed',usage:{input_tokens:n,output_tokens:0}})+'\n'
  fs.writeFileSync(log,JSON.stringify({type:'thread.started',thread_id:sid})+'\n'+line(5))
  const read=()=>{const run={log};observe('codex',run);return run as Record<string,unknown>}
  const first=read()
  assert.equal(first.tokens,5)
  assert.equal(first.session,sid)
  assert.deepEqual(read(),first)
  fs.appendFileSync(log,line(7))
  assert.equal(read().tokens,12)
})

test('status says why a task needs a person, and a Run that may publish does not ask for a grant',async t=>{
  const r=repo(t)
  r.init()
  r.call('gates','create','api','--message','Select shape','--option','array','--option','object')
  const row=r.call('status','api').tasks[0]
  assert.equal(row.attention,'Select shape [array / object]')
  assert.equal(r.call('status','review').tasks[0].attention,undefined)
  const {publicationHint}=await import('../src/store/view.ts')
  const s={leader:{},audits:[{id:'a1',commit:'h',state:'pass'}],gated:'a1'} as never as Parameters<typeof publicationHint>[0]
  assert.equal(publicationHint(s,'h'),'PR ready · fleet pr allow if publishing')
  assert.equal(publicationHint({...s,autoPublish:'draft'},'h'),undefined)
})

test('a plan has a verifier only when it names one, and the developer is told what delivery will run',t=>{
  const r=repo(t)
  // The developer tests its own work. Whatever the complexity, Fleet adds no task of its own.
  assert.deepEqual(r.init({complexity:'standard',setup:{deps:['npm','ci']}}).tasks,['api'])
  const {brief}=r.call('claim','api')
  const assignment=JSON.parse(brief.prompt.split('Assignment data: ')[1].split('\n')[0])
  assert.deepEqual(assignment.setup,{deps:['npm','ci']})
  assert.deepEqual(Object.keys(assignment.checks),['unit'])
  assert.match(brief.prompt,/Fleet role: Worker[\s\S]*tests/)
  const other=repo(t)
  assert.deepEqual(other.init({complexity:'standard',tasks:[task(),{...task('qa'),type:'verify',paths:[],after:['api']}]}).tasks,['api','qa'])
  assert.match(other.fail('claim','qa').message,/Dependencies/)
  assert.equal(JSON.parse(other.call('claim','api').brief.prompt.split('Assignment data: ')[1].split('\n')[0]).setup,undefined)
})

test('pinned commands prepare the audit checkout, run without Fleet identity and leave nothing behind',t=>{
  const r=repo(t)
  fs.appendFileSync(path.join(r.cwd,'.git/info/exclude'),'deps/\n')
  const node=(code:string)=>[process.execPath,'-e',code]
  const plan={
    setup:{deps:node("require('fs').mkdirSync('deps');require('fs').writeFileSync('deps/ready','')")},
    checks:{
      // Passes only in the checkout the setup prepared, and only as the project's own program.
      unit:node("require('fs').readFileSync('deps/ready');process.exit(['FLEET_ROLE','FLEET_TURN','FLEET_NAME'].some(k=>process.env[k])?1:0)")}}
  r.init(plan)
  const head=r.develop()
  const passed=r.call('audit','--review',r.review(head))
  assert.equal(passed.state,'pass')
  assert.deepEqual(passed.setup.map((c:Record<string,unknown>)=>[c.name,c.state]),[['deps','passed']])
  // Installed dependencies are ignored files. They go with the checkout, which was Fleet's own.
  assert.equal(passed.cleaned,true)
  assert.equal(fs.existsSync(passed.worktree),false)
  const broken=repo(t)
  broken.init({setup:{deps:node('process.exit(3)')}})
  const failed=broken.fail('audit','--review',broken.review(broken.develop()))
  assert.match(failed.error,/Failed setup: deps/)
  assert.equal(failed.checks.length,0)
  // Preparing a checkout may not touch the code under test.
  const edited=repo(t)
  edited.init({setup:{deps:node("require('fs').writeFileSync('README','changed')")}})
  assert.match(edited.fail('audit','--review',edited.review(edited.develop())).error,/Audit checkout changed after deps/)
  // What the base policy names stands as written.
  const pinned=repo(t)
  fs.writeFileSync(path.join(pinned.cwd,'.coding-fleet.json'),JSON.stringify({version:1,setup:{deps:['npm','ci']}}))
  const base=pinned.commit(pinned.cwd)
  assert.match(pinned.invoke('init',pinned.file({name:'demo',base,branch:'integration',tasks:[task()],checks:{unit:['true']},reviewer:native,
    setup:{deps:['npm','install']}}),'--json').stdout,/Changed setup command/)
  pinned.init({base})
  assert.deepEqual(pinned.call('history').setup,{deps:['npm','ci']})
})

test('design findings block assignment, revision binds a new brief and code review remains separate',t=>{
  const r=repo(t)
  const plan={design:'Change API shape after checking consumers',complexity:'complex',
    tasks:[task(),{...task('tests'),type:'verify',paths:[],after:['api']}]}
  assert.equal(r.init(plan).next,'fleet audit --design')
  assert.equal(r.call('status').progress.nextAction,'design_review_required')
  assert.deepEqual(r.call('status','--ready').tasks,[])
  assert.match(r.fail('claim','api').message,/audit --design/)
  assert.match(r.fail('audit').message,/audit --design/)
  const rejected=r.fail('audit','--design','--review',r.review(r.base,{verdict:'fail',findings:['Missing rollback']}))
  assert.equal(rejected.state,'fail')
  assert.equal(rejected.checks.length,0)
  assert.match(r.fail('claim','api').message,/audit --design/)
  r.init({...plan,design:'Use a reversible change and check rollback'})
  const fresh=r.review(r.base)
  assert.notEqual(JSON.parse(fs.readFileSync(fresh,'utf8')).brief,rejected.review.brief)
  assert.equal(r.call('audit','--design','--review',fresh).state,'pass')
  assert.match(r.fail('gate').message,/code review/)
  assert.match(r.fail('audit','--design','--review',fresh).message,/No pending design/)
  const head=r.develop()
  const {brief}=r.call('claim','tests')
  assert.match(brief.prompt,/check rollback/)
  r.call('bind','tests','--brief',brief.id,'--session','tester')
  const verified=r.call('finish','tests','--session','tester')
  assert.match(r.fail('gate').message,/code review/)
  // The verifier's checks ran on this very commit, so the audit does not run them again.
  const audited=r.call('audit','--review',r.review(head))
  assert.equal(audited.state,'pass')
  assert.equal(audited.checksFrom,verified.id)
  assert.deepEqual(audited.checks,verified.checks)
  assert.equal(r.call('gate').state,'pass')
})

test('design review stops after two failed attempts and cannot be downgraded',t=>{
  const r=repo(t)
  r.init({design:'Check scope'})
  for(let i=0;i<2;i++) r.fail('audit','--design','--review',r.review(r.base,{verdict:'fail'}))
  assert.match(r.fail('audit','--design','--review',r.review(r.base)).message,/budget exhausted/)
  assert.equal(r.call('status').progress.nextAction,'budget_exhausted')
  assert.throws(()=>r.init(),/Revise the design/)
  assert.match(r.fail('claim','api').message,/audit --design/)
})
