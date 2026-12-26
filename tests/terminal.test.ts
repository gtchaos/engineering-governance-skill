import test from 'node:test'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {repo,cli,task,sid,pty,openTerminal,openScreen,hasTerminal,typesKeys,until} from './helpers.ts'
import {outcome,recap,transcript,unreadMail} from '../src/tui/thread.ts'
import {publicationHint} from '../src/store/view.ts'
import {heading,nextLabel} from '../src/tui/words.ts'
import {commandHelp,runCommand,parseCommand,slashCommands,type CommandHandlers} from '../src/tui/commands.ts'
import {route,invocation,observe,attachArgs,forkArgs} from '../src/agents/agents.ts'

test('real terminal renders, navigates and restores cursor without launching workers',
  {skip:!typesKeys,timeout:12000},async t=>{
  const r=repo(t)
  r.init({tasks:[task(),task('manager')]})
  r.call('gates','create','manager','--message','Select shape','--option','array','--option','object')
  const s=openScreen('node "'+cli+'" --resume demo',120,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>s.child.kill())
  await s.see('Needs You 1')
  s.type('!')
  await s.see('Select shape')
  s.type('garray\r')
  assert.doesNotMatch(await s.see('Decision recorded'),/Needs You/)
  s.type('\r')
  assert.match(await s.see('reportedTokens'),/Implement manager/)
  s.type('q')
  assert.equal(await s.exited,0)
  assert.deepEqual(r.call('gates'),[])
  // Leave the shell as it was: visible cursor, main screen, bracketed paste off.
  for (const mode of ['?25h','?1049l','?2004l']) assert.ok(s.raw().includes('\x1b['+mode),mode)
  assert.equal(r.call('history').tasks[1].runs.length,0)
})

test('the board stays interactive during Git polling and remembers detail scroll per task',
  {skip:!typesKeys,timeout:30000},async t=>{
  const r=repo(t)
  r.init({tasks:[task(),task('web')]})
  const s=openScreen('node "'+cli+'" --resume demo',86,12,{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  await s.see('Enter details')
  // Hold the next revision lookup until we have navigated the board.
  const pending=path.join(r.tmp,'polling')
  const wrapper=path.join(r.bin,'git')
  fs.writeFileSync(wrapper,[
    '#!/bin/sh',
    'case " $* " in *" rev-parse "*) touch "$HOME/polling" ;; esac',
    'while test -f "$HOME/polling"; do sleep 0.05; done',
    'exec /usr/bin/git "$@"'
  ].join('\n'),{mode:0o755})
  try {
    await until(()=>fs.existsSync(pending),'a background revision lookup')
    s.type('\r')
    await s.see('Esc back',3000)
  } finally {
    fs.unlinkSync(wrapper)
    fs.rmSync(pending,{force:true})
  }
  s.type('\x1b[6~')
  await s.see('reportedTokens')
  s.type('\x1b[F')
  await s.see('originalHost')
  s.type('\x1b')
  await s.see('Enter details')
  s.type('j\r')
  await s.see('Implement web')
  await s.see('Esc back')
  s.type('\x1b')
  await s.see('Enter details')
  s.type('k\r')
  await s.see('originalHost')
  s.type('\x1b[H')
  await s.see('Implement api')
  s.type('q')
  assert.equal(await s.exited,0)
})

for (const tool of ['codex','claude','agy','gemini','pi','opencode']) {
  test(tool+' selects exact session and rejects drift',t=>{
    const r=repo(t)
    r.stub(tool,'process.exit(1)')
    const previous=process.env.PATH
    process.env.PATH=r.env.PATH
    t.after(()=>{process.env.PATH=previous})
    const agent=route({tool,model:'Gemini Test',...(tool==='agy'?{transport:'cli'}:{}),...(['pi','opencode'].includes(tool)?{provider:'deepseek'}:{})})
    const session=tool==='opencode'?'ses_123':sid
    const event={
      codex:{type:'thread.started',thread_id:session},claude:{type:'result',session_id:session},
      gemini:{type:'init',session_id:session},agy:{event:'init',conversation_id:session},
      pi:{type:'session',id:session},opencode:{sessionID:session}
    }[tool]
    const run={...invocation(agent,{session,evidence:'observed'}),log:r.file(event)}
    assert.ok(run.argv.includes(session))
    assert.ok(!run.argv.includes('--continue'))
    assert.equal(attachArgs(agent,session).at(-1),session)
    if (tool==='pi') {
      for (const provider of ['deepseek','minimax']) {
        const pi=route({tool,provider,model:'test'})
        assert.deepEqual(forkArgs(pi,session).argv,[pi.binary,'--fork',session])
      }
    } else if (!['codex','claude'].includes(tool)) {
      assert.throws(()=>forkArgs(agent,session),/Native fork unavailable/)
    }
    observe(tool,run)
    assert.equal(run.evidence,'confirmed')
    run.requested='different'
    observe(tool,run)
    assert.equal(run.evidence,'mismatch')
    assert.throws(()=>invocation(agent,run))
    assert.throws(()=>invocation(agent,{}))
  })
}
test('read-only CLI lists fleets, requires explicit selection and escapes terminal controls',t=>{
  const r=repo(t)
  r.init()
  r.init({name:'second',tasks:[task('docs')]})
  assert.deepEqual(r.call('list').map((row:{fleet:string})=>row.fleet).sort(),['demo','second'])
  assert.equal(r.call('status','--run','second').fleet,'second')
  r.fail('status')
  assert.equal(r.call('status','-f','demo').fleet,'demo')
  assert.equal(r.invoke('status','--watch').status,2)
  assert.equal(r.invoke('status','-f','demo').status,0)
  const usage=r.invoke('--help').stdout
  assert.match(usage,/fleet --resume ID/)
  assert.doesNotMatch(usage,/--run NAME/)
  assert.match(r.invoke('--run','demo').stderr,/Use fleet --resume ID/)
  assert.match(r.invoke('-f','demo').stderr,/Use fleet --resume ID/)
  assert.match(r.fail('status','--resume','demo').message,/Unsupported --resume/)
  assert.match(r.invoke('--resume','demo','--resume','second').stderr,/Duplicate --resume/)
})

test('status fits the terminal and keeps tokens visible at 80 columns',
  {skip:!hasTerminal},t=>{
  const r=repo(t)
  r.init()
  for(const width of [80,120,180]){
    const out=execFileSync(...pty('stty rows 24 cols '+width+'; node "'+cli+'" status'),
      {cwd:r.cwd,env:r.env,encoding:'utf8'})
    assert.match(out,/TOKENS +LEFT/)
    assert.match(out,/3\/3/)
    assert.equal(out.includes('MODEL'),width>=120)
    assert.equal(out.includes('SESSION'),width>=180)
    for(const line of out.trim().split(/\r?\n/)) assert.ok(line.length<=width,line)
  }
})

test('worker chat switches drafts, returns to the roster and receives two replies in one attempt',
  {skip:!typesKeys,timeout:45000},async t=>{
  const r=repo(t)
  r.stub('codex',`
    const fs=require('fs'),cp=require('child_process')
    const call=(...args)=>JSON.parse(cp.execFileSync(process.execPath,[${JSON.stringify(cli)},...args,'--json'],{encoding:'utf8'}))
    console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
    let count=0
    const timer=setInterval(()=>{
      for(const m of call('inbox','--take')){
        call('send','user','--message','answer '+m.body)
        call('ack',m.id)
        if(++count===2){
          clearInterval(timer)
          fs.writeFileSync('api','updated')
          console.log(JSON.stringify({type:'turn.completed'}))
        }
      }
    },500)
  `)
  r.init({tasks:[task('api',{tool:'codex'}),task('manager')]})
  r.call('claim','api')
  r.call('dispatch','api','--timeout','35')
  const screen=openScreen('node "'+cli+'" tui',120,20,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>screen.child.kill())
  const steps:[string|RegExp,string][]=[
    ['running','m/sidebar\rfirst\x18a\x1b[B\r'],['manager  🟢','unused\x18a\x1b[B\r'],['Read only','\x1b[1;3C'],
    [/^❯ first\s*$/m,'\r\x1b'],['•','m'],['answer first','\x1b'],['m chat','msecond\r'],
    ['answer second','\x1b'],['m chat','q']
  ]
  for (const [pattern,keys] of steps) {
    await screen.see(pattern)
    screen.type(keys)
  }
  assert.equal(await screen.exited,0)
  const s=r.call('history')
  assert.equal(s.tasks[0].runs.length,1)
  assert.deepEqual(s.mail.filter((m:{from:string})=>m.from==='user').map((m:{body:string})=>m.body),['first','second'])
})

test('browsing agents previews each conversation, and whoever is opened gets what is typed',
  {skip:!typesKeys,timeout:60000},async t=>{
  const r=repo(t)
  r.stub('codex',`
    const fs=require('fs'),cp=require('child_process')
    const call=(...args)=>JSON.parse(cp.execFileSync(process.execPath,[${JSON.stringify(cli)},...args,'--json'],{encoding:'utf8'}))
    console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
    let count=0
    const timer=setInterval(()=>{
      for(const m of call('inbox','--take')){
        call('send','user','--message','answer '+m.body)
        call('ack',m.id)
        if(++count===2){
          clearInterval(timer)
          fs.writeFileSync('api','updated')
          console.log(JSON.stringify({type:'turn.completed'}))
        }
      }
    },300)
  `)
  r.init({tasks:[task('api',{tool:'codex'}),task('manager')]})
  r.call('claim','api')
  r.call('dispatch','api','--timeout','50')
  // Without colour an unread conversation and a working one have different marks.
  const s=openScreen('node "'+cli+'" tui',120,22,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  const caretShown=()=>s.raw().lastIndexOf('\x1b[?25h')>s.raw().lastIndexOf('\x1b[?25l')
  const settled=()=>new Promise(resolve=>setTimeout(resolve,150))
  await s.see('running')
  s.type('m')
  // The prompt says who a message goes to, and the line under it what a busy worker does with one.
  assert.match(await s.see('Message @api…'),/Working · messages wait for its next checkpoint/)
  s.type('草稿一')
  await s.see('❯ 草稿一')
  await settled()
  assert.ok(caretShown())
  // With the list in focus the prompt shows no cursor of either kind, and the terminal's own sits on the highlight.
  const before=s.raw().length
  s.type('\x18a')
  const browsing=await s.see('enter open · esc back')
  await settled()
  assert.match(browsing,/› 草稿一/)
  assert.doesNotMatch(s.raw().slice(before),/\x1b\[7m/)
  assert.equal(caretShown(),false)
  assert.deepEqual(s.cursor(),{row:s.text().split('\n').findIndex(line=>line.includes('› ● api')),col:0})
  // Text typed at the list is not lost in silence.
  s.type('你好')
  assert.doesNotMatch(await s.see('Press Enter to open @api, then type'),/你好/)
  // Moving the highlight shows that conversation. Esc returns to the one that was open, draft and all.
  s.type('\x1b[B')
  assert.doesNotMatch(await s.see('› ○ manager'),/草稿一/)
  s.type('\x1b')
  await s.see('❯ 草稿一')
  await settled()
  assert.ok(caretShown())
  // Enter opens the highlighted conversation with the keyboard in its prompt. Each keeps its own draft.
  s.type('\x18a\x1b[B\r')
  await s.see('Message @manager…')
  s.type('草稿二')
  await s.see('❯ 草稿二')
  s.type('\x18a\x1b[A')
  assert.doesNotMatch(await s.see('› 草稿一'),/草稿二/)
  s.type('\r')
  await s.see('❯ 草稿一')
  // A message typed here goes to this worker without naming it. It waits for the worker's checkpoint, and no second
  // worker starts.
  s.type('\x15补充指令\r')
  await s.see('@api · queued')
  await s.see('answer 补充指令')
  // A reply that arrives while another conversation is open marks its sender unread. Looking is not reading.
  s.type('\x18a\x1b[B\r')
  await s.see('❯ 草稿二')
  r.call('send','api','--message','second')
  await s.see('• api')
  s.type('\x18a\x1b[A')
  assert.match(await s.see('answer second'),/› • api/)
  s.type('\x1b')
  assert.match(await s.see('❯ 草稿二'),/• api/)
  s.type('\x18a\x1b[A\r')
  assert.doesNotMatch(await s.see('Read only'),/• api/)
  s.type('\x1b')
  await s.see('m chat')
  s.type('q')
  assert.equal(await s.exited,0)
  const state=r.call('history')
  assert.equal(state.tasks[0].runs.length,1)
  assert.deepEqual(state.mail.filter((m:{from:string})=>m.from==='user').map((m:{body:string})=>m.body),['补充指令','second'])
})

test('status shows the recorded check, reviewer verdict and findings without another review',t=>{
  const r=repo(t)
  r.init()
  const head=r.develop()
  r.fail('audit','--review',r.review(head,{verdict:'fail',findings:['Preserve validation']}))
  const text=r.invoke('status','review').stdout
  assert.match(text,/unit  passed  exit 0/)
  assert.match(text,/Review · fail/)
  assert.match(text,/Finding · Preserve validation/)
  const history=r.call('history')
  assert.equal(history.audits.length,1)
  const preview=outcome(history,'review','another-head',true)
  assert.match(preview[0],/different HEAD/)
  assert.equal(preview.length,1)
  assert.deepEqual(outcome(history,'review',head,true).slice(1,3),['Review · fail','Finding · Preserve validation'])
  assert.deepEqual(outcome(history,'api',head,true),['Changed · api'])
  history.tasks[0].verification={commit:head,checks:[{name:'unit',state:'passed',code:0},{name:'integration',state:'failed',code:1}]}
  assert.deepEqual(outcome(history,'api',head,true).slice(1,3),['1/2 checks passed','  integration  failed  exit 1'])
  const api=history.tasks[0]
  api.checking={id:'retry'}
  assert.doesNotMatch(outcome(history,'api',head,true).join(' '),/integration/)
  delete api.checking
  api.verification.attempt='previous'
  assert.doesNotMatch(outcome(history,'api',head,true).join(' '),/integration/)
  history.leader={}
  history.audits[0].state='pass'
  history.gated=history.audits[0].id
  assert.match(publicationHint(history,head)!,/pr allow/)
  assert.equal(publicationHint(history,'other'),undefined)
  history.publication={head,audit:history.gated}
  assert.equal(publicationHint(history,head),undefined)
})

for (const width of [50,80,110,120,160,200]) test('terminal theme and roster at '+width+' columns',
  {skip:!typesKeys,timeout:20000},async t=>{
  const r=repo(t)
  r.init({tasks:[task(),task('manager')]})
  r.call('send','manager','--message','manager only')
  const env={...r.env,TERM:'xterm-256color'}
  if (width===50) Object.assign(env,{NO_COLOR:'1'})
  else Reflect.deleteProperty(env,'NO_COLOR')
  const s=openScreen('node "'+cli+'" tui',width,14,{cwd:r.cwd,env})
  t.after(()=>s.child.kill())
  const first=await s.see('q quit'), raw=s.raw()
  s.type('?')
  await s.see('Fold / expand')
  s.type('q')
  assert.equal(await s.exited,0)
  assert.match(first,/0\/2 done/)
  assert.match(first,/TOKENS/)
  assert.equal(first.includes(' │ '),width>=110)
  if (width>=110) {
    const header=first.split('\n').find(line=>line.includes('TOKENS'))!
    const ratio=header.indexOf(' │ ')/width
    assert.ok(ratio>=0.40 && ratio<=0.45,header)
  }
  if (width===80 || width>=180) assert.match(first,/VENDOR/)
  else if (width>=110) assert.match(first,/🟢/)
  assert.doesNotMatch(first,/Needs You/)
  assert.match(first,/Implement api/)
  assert.doesNotMatch(first,/manager only/)
  assert.match(first,/\? help/)
  // Only a plain reset may appear without color.
  if(width===50) assert.doesNotMatch(raw,/\x1b\[(?!0m)[0-9;]+m/)
  else assert.ok(raw.includes('\x1b[7mapi\x1b[27m'))
  assert.doesNotMatch(raw,/\x1b\[(?:38|48);/)
})

test('chat leaves leader questions untouched and restores the reading position',
  {skip:!typesKeys,timeout:45000},async t=>{
  const r=repo(t)
  r.init()
  const {brief}=r.call('claim','api')
  r.call('bind','api','--brief',brief.id,'--session','host-api')
  const dir=path.join(r.cwd,'.git/fleet-node/demo')
  const state=r.call('history')
  state.leader={id:'leader',agent:{tool:'codex',vendor:'openai'},state:'idle',goal:'Coordinate',runs:[]}
  state.mail=Array.from({length:20},(_,i)=>({id:'note'+i,from:'api',to:'user',kind:'message',body:'line '+i}))
  state.mail.push({id:'ask',kind:'question',from:'api',to:'leader',body:'Which schema?',attempt:state.tasks[0].runs.at(-1).id})
  fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify(state))
  assert.ok(unreadMail(dir,state.mail).has('api'))
  const s=openScreen('node "'+cli+'" tui',120,12,{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  await s.see('├─')
  s.type(' ')
  await s.see('▸ ')
  s.type(' ')
  await s.see('├─')
  s.type('jm')
  await s.see('Which schema?')
  s.type('\x1b[5~')
  assert.doesNotMatch(await s.see('line 17'),/Which schema/)
  s.type('\x1b[1;3C')
  await s.see('Read only')
  s.type('\x1b[1;3C')
  await s.see('❯  Ask Fleet anything')
  s.type('\x1b[1;3C')
  assert.doesNotMatch(await s.see('line 17'),/Which schema/)
  s.type('progress?\r')
  await s.see('❯ progress?')
  s.type('\x04')
  assert.equal(await s.exited,0)
  const mail=r.call('history').mail
  assert.equal(mail.at(-1).kind,'message')
  assert.equal(mail.at(-1).body,'progress?')
  assert.equal(mail.at(-2).ack,undefined)
  assert.equal(unreadMail(dir,mail).size,0)
})

test('a blocked leader is flagged under Needs You',{skip:!hasTerminal,timeout:15000},async t=>{
  const r=repo(t)
  r.stub('claude','process.exit(1)')
  r.fail('run','do work','--agent','claude','-f','demo')
  assert.equal(r.call('history').leader.state,'blocked')
  const child=openTerminal('stty rows 24 cols 120; node "'+cli+'" --resume demo',
    {cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>{if(child.exitCode===null) child.kill()})
  let out=''
  await new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('No Needs You: '+out.slice(-400))),10000)
    child.stdout.on('data',chunk=>{
      out+=chunk
      // The run opens on the conversation, which says what stopped the leader.
      if (out.includes('Needs You 1') && out.includes('Leader stopped')) {clearTimeout(timer);resolve()}
    })
  })
  // End the terminal and wait for it, so nothing is written or read after the test.
  child.stdin.on('error',()=>{})
  const exit=once(child,'exit')
  child.kill()
  await exit
})

test('a quota-blocked leader points to fleet handoff leader instead of resume',t=>{
  const r=repo(t)
  r.stub('codex',"console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}));console.log(JSON.stringify({type:'turn.failed',error:{code:'quota_exhausted'}}))")
  r.fail('run','do work','--agent','codex','-f','demo')
  const leader=r.call('status','leader').tasks[0]
  assert.match(leader.attention,/fleet handoff leader/)
  assert.doesNotMatch(leader.attention,/fleet resume leader/)
})

test('fit and measure count terminal columns, not code points',async()=>{
  const {fit,measure}=await import('../src/tui/format.ts')
  const family='\u{1f469}\u200d\u{1f469}\u200d\u{1f467}\u200d\u{1f466}', thumb='\u{1f44d}\u{1f3fd}'
  assert.equal(fit(family+'ab',4),family+'ab')
  assert.equal(fit(thumb+thumb+'x',4),thumb+thumb)
  assert.equal(fit(thumb+thumb,3),thumb+' ')
  assert.equal(fit('\u2601ab',3),'\u2601ab')
  assert.equal(fit('\u2601\ufe0fab',3),'\u2601\ufe0fa')
  assert.equal(fit('e\u0301x',2),'e\u0301x')
  assert.equal(fit('漢字a',4),'漢字')
  assert.equal(fit('ab',4),'ab  ')
  assert.equal(measure('> 你好a'),7)
  assert.equal(measure(family+thumb+'e\u0301'),5)
  assert.equal(fit('a\x1b[31mb',3),'a [')
  assert.equal(fit('a漢b',2),'a ')
})

test('a decision takes the number of an option and a long roster pages without losing its place',
  {skip:!typesKeys,timeout:20000},async t=>{
  const r=repo(t)
  const names=Array.from({length:30},(_,i)=>'t'+String(i+1).padStart(2,'0'))
  r.init({tasks:names.map(name=>task(name))})
  r.call('gates','create','t01','--message','Select shape','--option','array','--option','object')
  const s=openScreen('node "'+cli+'" --resume demo',120,16,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  const steps:[string|RegExp,string][]=[
    [/\b1\/31.*q quit/,'\x1b[F'],[/› .*review[\s\S]*31\/31/,'\x1b[5~'],[/\b2\d\/31\b/,'\x1b[H'],
    [/\b1\/31/,'g'],['[1 array / 2 object]','2\r'],['Decision recorded','q']
  ]
  for (const [pattern,keys] of steps) {
    await s.see(pattern)
    s.type(keys)
  }
  assert.equal(await s.exited,0)
  const answer=r.call('history').mail.find((m:{kind:string})=>m.kind==='decision_resolved')
  assert.equal(answer.body,'object')
})

test('a pending decision is answered in the conversation, by choice or in words',
  {skip:!typesKeys,timeout:30000},async t=>{
  const r=repo(t)
  r.stub('codex',[
    "if(process.argv[2]==='app-server') process.exit(1)",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}))",
    "console.log(JSON.stringify({type:'turn.completed'}))"
  ].join('\n'))
  r.init({tasks:[task('api'),task('web')]})
  r.call('gates','create','api','--message','Select shape','--option','array','--option','object')
  r.call('gates','create','web','--message','Which database?')
  const file=path.join(r.cwd,'.git/fleet-node/demo/state.json')
  const state=JSON.parse(fs.readFileSync(file,'utf8'))
  state.leader={id:'leader',agent:{tool:'codex',vendor:'openai'},state:'idle',goal:'Coordinate',runs:[]}
  fs.writeFileSync(file,JSON.stringify(state))
  const s=openScreen('node "'+cli+'" --resume demo',100,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  // The choices stand where the editor was. Nothing sends the person to another screen.
  const asked=await s.see('api needs your decision')
  assert.match(asked,/Select shape[\s\S]*→ 1\. array[\s\S]*2\. object[\s\S]*Esc later/)
  assert.doesNotMatch(asked,/❯|F2 to view|for shortcuts/)
  // Set aside, the editor is back and the footer says how to return.
  s.type('\x1b')
  assert.match(await s.see('Decision pending · /decide'),/❯[\s\S]*Needs You 2 · F2 to view/)
  s.type('\x1b[12~')
  assert.match(await s.see('enter open · esc back'),/Needs you 2[\s\S]*Select shape[\s\S]*Which database/)
  s.type('\x1b')
  await s.see('Decision pending · /decide')
  await new Promise(resolve=>setTimeout(resolve,200))
  s.type('/decide\r')
  await s.see('→ 1. array')
  s.type('2')
  await s.see('→ 2. object')
  assert.equal(r.call('history').mail.some((m:{kind:string})=>m.kind==='decision_resolved'),false)
  s.type('\x1b[A')
  await s.see('→ 1. array')
  s.type('\x1b[B')
  await s.see('→ 2. object')
  s.type('\r')
  // The next decision lists nothing, so it is answered in words.
  assert.match(await s.see('web needs your decision'),/Which database\?[\s\S]*Type your answer[\s\S]*❯/)
  s.type('sqlite for now\r')
  await s.see('Decision recorded for web')
  s.type('\x04')
  assert.equal(await s.exited,0)
  const answers=r.call('history').mail.filter((m:{kind:string,to:string})=>m.kind==='decision_resolved' && m.to!=='leader')
  assert.deepEqual(answers.map((m:{to:string,body:string})=>[m.to,m.body]),[['api','object'],['web','sqlite for now']])
})

test('what is being typed keeps its destination when a decision arrives or is settled elsewhere',
  {skip:!typesKeys,timeout:40000},async t=>{
  const r=repo(t)
  r.init({tasks:[task('api'),task('web')]})
  const s=openScreen('node "'+cli+'" --resume demo',100,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  const sent=()=>r.call('history').mail.filter((m:{from:string,kind:string})=>m.from==='user' && m.kind!=='decision_gate')
    .map((m:{kind:string,to:string,body:string})=>[m.kind,m.to,m.body])
  await s.see('m chat')
  s.type('m')
  await s.see('❯')
  s.type('draft for worker')
  await s.see('draft for worker')
  // A decision that arrives while a message is being written waits. Enter still sends the message to the worker.
  const first=r.call('gates','create','api','--message','Which database?')
  const waiting=await s.see('api needs your decision · send or clear your message to answer')
  assert.doesNotMatch(waiting,/Type your answer/)
  s.type('\r')
  // With the message gone the decision opens, in a field of its own.
  assert.match(await s.see('Type your answer'),/Which database\?/)
  assert.deepEqual(sent(),[['message','api','draft for worker']])
  // Set aside half answered, it comes back as it was left. The message box in between is empty.
  s.type('postg')
  await s.see('postg')
  s.type('\x1b')
  assert.doesNotMatch(await s.see('Decision pending · /decide'),/postg/)
  await new Promise(resolve=>setTimeout(resolve,200))
  s.type('/decide\r')
  assert.match(await s.see('Type your answer'),/postg/)
  // Settled from another terminal, the half-written answer goes nowhere: not to the decision and not to the worker.
  r.call('gates','resolve',first.id,'--message','sqlite')
  await s.see('This is no longer waiting for an answer')
  s.type('res\r')
  await s.see(/^(?![\s\S]*no longer waiting)[\s\S]*❯/)
  s.type('\x04')
  assert.equal(await s.exited,0)
  assert.deepEqual(sent(),[['message','api','draft for worker'],['decision_resolved','api','sqlite']])
})

test('bare fleet starts fresh even with a saved run and creates nothing until the first message',
  {skip:!typesKeys,timeout:30000},async t=>{
  const r=repo(t)
  r.stub('codex',`
    if(process.argv[2]==='app-server') process.exit(1)
    console.log(JSON.stringify({type:'thread.started',thread_id:require('crypto').randomUUID()}))
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'answer recorded'}}))
    console.log(JSON.stringify({type:'turn.completed'}))
  `)
  r.call('run','original message','--agent','codex','-f','saved','--publish','ready')
  const prior=r.call('history')
  const s=openScreen('node "'+cli+'"',100,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>s.child.kill())
  const blank=await s.see('Ask a question')
  assert.doesNotMatch(blank,/original message|answer recorded|publication enabled/)
  s.type('\x12')
  await s.see('No prompts yet in this chat')
  assert.equal(r.call('list').length,1)
  s.type('new question\r')
  assert.doesNotMatch(await s.see('answer recorded'),/original message/)
  s.type('\x04')
  assert.equal(await s.exited,0)
  assert.doesNotMatch(s.raw().split('\x1b[?1049l').at(-1)!,/● run-|answer recorded/)
  const runs=r.call('list')
  assert.equal(runs.length,2)
  const name=runs.find((run:{fleet:string})=>run.fleet!=='saved').fleet
  assert.match(name,/^run-[a-f0-9]{8}$/)
  const next=r.call('history','-f',name)
  assert.equal(next.leader.runs.length,1)
  assert.notEqual(next.leader.runs[0].session,prior.leader.runs[0].session)
  assert.ok(!next.autoPublish)
  assert.deepEqual(next.mail.filter((m:any)=>m.from==='user').map((m:any)=>m.body),['new question'])
  const restored=openScreen('node "'+cli+'" --resume '+name,100,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>restored.child.kill())
  assert.match(await restored.see('answer recorded'),/new question/)
  restored.type('\x04')
  assert.equal(await restored.exited,0)
  assert.deepEqual(r.call('history','-f',name),next)
  assert.deepEqual(r.call('history','-f','saved'),prior)
})

test('--resume rejects an unknown ID instead of opening the only run or starting a new one',
  {skip:!typesKeys,timeout:15000},async t=>{
  const r=repo(t)
  r.init({name:'run-233d95c3'})
  const s=openScreen('node "'+cli+'" --resume 233d95c4',100,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm'}})
  t.after(()=>s.child.kill())
  await s.see('Unknown Run')
  assert.equal(await s.exited,2)
  assert.deepEqual(r.call('list').map((row:{fleet:string})=>row.fleet),['run-233d95c3'])
})

test('--resume prefers an exact custom name over a generated short ID',
  {skip:!typesKeys,timeout:15000},async t=>{
  const r=repo(t)
  r.init({name:'run-233d95c3',tasks:[task('generated')]})
  r.init({name:'233d95c3',tasks:[task('custom')]})
  for (const [name,worker] of [['233d95c3','custom'],['run-233d95c3','generated']]) {
    const s=openScreen('node "'+cli+'" --resume '+name,120,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm'}})
    t.after(()=>s.child.kill())
    assert.ok((await s.see('q quit')).includes(worker))
    s.type('q')
    assert.equal(await s.exited,0)
  }
})

test('/resume scopes Up and Ctrl+R to the open run and quitting never reprints replies',
  {skip:!typesKeys,timeout:40000},async t=>{
  const r=repo(t)
  r.stub('codex',[
    "if(process.argv[2]==='app-server') process.exit(1)",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}))",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'report for this run'}}))",
    "console.log(JSON.stringify({type:'turn.completed'}))"
  ].join('\n'))
  r.call('run','tidy the parser','--agent','codex','-f','one')
  r.call('run','speed up login','--agent','codex','-f','two')
  const s=openScreen('node "'+cli+'"',100,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  const blank=await s.see('Ask a question')
  assert.doesNotMatch(blank,/speed up login|tidy the parser|report for this run/)
  assert.equal(r.call('list').length,2)
  s.type('/resume\r')
  // Runs are listed by what was asked, not by their generated names.
  assert.match(await s.see('Open a run'),/→ 1\. speed up login\s+.*two[\s\S]*2\. tidy the parser\s+.*one/)
  s.type('tdy prsr')
  await s.see('→ tidy the parser')
  s.type('\r')
  await s.see('❯ tidy the parser')
  assert.doesNotMatch(s.text(),/CODING FLEET|speed up login/)
  // Up recalls what was sent to this leader, also from an earlier session.
  s.type('\x1b[A')
  await s.see(/❯ tidy the parser[^❯]*❯ tidy the parser/)
  // The editor puts the cursor at the start of a recalled message. Ctrl+E moves to its end.
  s.type('\x05 again\r')
  const dir=path.join(r.cwd,'.git/fleet-node/one')
  const leader=()=>JSON.parse(fs.readFileSync(path.join(dir,'state.json'),'utf8')).leader
  while (leader().runs.length<2 || leader().state!=='idle') await new Promise(resolve=>setTimeout(resolve,50))
  s.type('\x04')
  assert.equal(await s.exited,0)
  assert.doesNotMatch(s.raw().split('\x1b[?1049l').at(-1)!,/● one|report for this run|The leader keeps working/)
  const reopened=openScreen('node "'+cli+'" --resume one',100,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>reopened.child.kill())
  assert.match(await reopened.see('report for this run'),/^  report for this run *$/m)
  reopened.type('草稿\x12')
  const history=await reopened.see('Prompt history')
  assert.match(history,/→ tidy the parser again/)
  assert.doesNotMatch(history.split('Prompt history')[1],/report for this run|speed up login/)
  reopened.type('1')
  await reopened.see('No matches')
  reopened.type('\x1b')
  await reopened.see('❯ 草稿')
  reopened.type('\x12tdy prsr')
  await reopened.see('→ tidy the parser again')
  reopened.type('\x12')
  await reopened.see(/→ tidy the parser *$/m)
  reopened.type('\r')
  await reopened.see(/❯ tidy the parser *\n *\n +codex/)
  reopened.type('\x15\x04')
  assert.equal(await reopened.exited,0)
  assert.doesNotMatch(reopened.raw().split('\x1b[?1049l').at(-1)!,/● one|report for this run|The leader keeps working/)
  const sent=r.call('history','-f','one').mail.filter((m:{from:string})=>m.from==='user').map((m:{body:string})=>m.body)
  assert.deepEqual(sent,['tidy the parser','tidy the parser again'])
})

test('liveActivity extracts sanitized progress steps from active logs without leaking output',async t=>{
  const {liveActivity}=await import('../src/orchestration/logs.ts')
  const r=repo(t)
  const log=path.join(r.tmp,'live.log')
  fs.writeFileSync(log,[
    JSON.stringify({type:'item.completed',item:{type:'agent_message',phase:'commentary',text:'Checking lock recovery'}}),
    JSON.stringify({type:'item.started',item:{type:'command_execution',command:"/bin/zsh -lc 'git status'",aggregated_output:'SECRET_OUT'}}),
    JSON.stringify({type:'item.completed',item:{type:'agent_message',phase:'final_answer',text:'Final answer'}})
  ].join('\n'))
  const lines=liveActivity({name:'demo',root:r.cwd,base:r.base,limit:1,tasks:[],routes:[],reviewer:{tool:'native',provider:'openai',vendor:'openai'},checks:{},audits:[],mail:[],
    leader:{id:'leader',agent:{tool:'codex',provider:'openai',vendor:'openai'},runs:[{id:'r1',log}]}} as any,'leader',5)
  assert.deepEqual(lines,['· Checking lock recovery','$ git status'])
  assert.ok(lines.every(l=>!l.includes('SECRET_OUT')))
})

test('a Claude tool call is listed once with what it works on',async t=>{
  const {liveActivity}=await import('../src/orchestration/logs.ts')
  const r=repo(t), log=path.join(r.tmp,'live.log')
  const use=(name:string,input:object)=>JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name,input}]}})
  fs.writeFileSync(log,[
    JSON.stringify({type:'item.started',item:{type:'command_execution',command:'sleep 20'}}),
    use('Bash',{command:'sleep 20',description:'Wait'}),
    use('Read',{file_path:'/work/repo/src/add.js'}),
    use('Grep',{pattern:'TODO'}),
    use('TodoWrite',{todos:[]})
  ].join('\n'))
  const lines=liveActivity({leader:{runs:[{id:'r1',log,agent:{tool:'claude'}}]},tasks:[],audits:[]} as any,'leader',8)
  assert.deepEqual(lines,['$ sleep 20','$ Read src/add.js','$ Grep TODO','$ TodoWrite'])
})

test('the leader thread puts each reply after the message it answers',()=>{
  const mail=(id:string,from:string,at:string,more:object={})=>
    ({id,from,to:from==='user'?'leader':'user',kind:'message',body:id,at,status:'processed',...more}) as any
  const runs=[{id:'r1',startedAt:'2026-01-01T00:00:01.000Z'},{id:'r2',startedAt:'2026-01-01T00:00:09.000Z'}] as any
  const all=[mail('q1','user','2026-01-01T00:00:00.000Z',{turn:'r1'}),
    // Sent while the first turn ran. The second turn starts in the instant the first reply is posted.
    mail('q2','user','2026-01-01T00:00:02.000Z',{turn:'r2'}),
    mail('q3','user','2026-01-01T00:00:03.000Z',{status:'queued'}),
    mail('a1','leader','2026-01-01T00:00:09.000Z'),mail('a2','leader','2026-01-01T00:00:12.000Z'),
    mail('api','leader','2026-01-01T00:00:13.000Z',{to:'api'})]
  const blocks=transcript(all,'leader',runs)
  assert.deepEqual(blocks.map(b=>b.id),['q1','a1','q2','a2','q3'])
  assert.deepEqual(blocks.filter(b=>b.late).map(b=>b.id),['q3'])
  // A worker thread keeps the order of its mail.
  assert.deepEqual(transcript([mail('m2','api','2026-01-01T00:00:05.000Z',{to:'leader'}),mail('m1','leader','2026-01-01T00:00:01.000Z',{to:'api'})],'api').map(b=>b.id),['m2','m1'])
})

test('a finished turn leaves what it did where it began, folded until asked for',async t=>{
  const mail=(id:string,from:string,at:string,more:object={})=>
    ({id,from,to:from==='user'?'leader':'user',kind:'message',body:id,at,status:'processed',...more}) as any
  const runs=[{id:'r1',startedAt:'2026-01-01T00:00:01.000Z'},{id:'r2',startedAt:'2026-01-01T00:00:09.000Z'},
    {id:'r3',startedAt:'2026-01-01T00:00:20.000Z'},{id:'r4',startedAt:'2026-01-01T00:00:30.000Z'}] as any
  const all=[mail('q1','user','2026-01-01T00:00:00.000Z',{turn:'r1'}),mail('q2','user','2026-01-01T00:00:02.000Z',{turn:'r2'}),
    mail('q3','user','2026-01-01T00:00:03.000Z',{status:'queued'}),
    mail('a1','leader','2026-01-01T00:00:09.000Z'),mail('a2','leader','2026-01-01T00:00:12.000Z')]
  // Each record follows the messages its turn read and precedes the reply. A turn nobody wrote to still shows its
  // work, one that did nothing shows nothing, and a message still waiting stays last.
  const blocks=transcript(all,'leader',runs,run=>run.id==='r3'?'':'did '+run.id)
  assert.deepEqual(blocks.map(b=>b.id),['q1','work:r1','a1','q2','work:r2','a2','work:r4','q3'])
  assert.deepEqual(blocks.filter(b=>b.quiet).map(b=>b.body),['did r1','did r2','did r4'])
  // A worker thread keeps the order of its mail, with the record before whatever came after the run began.
  const worker=[mail('m2','api','2026-01-01T00:00:05.000Z',{to:'leader'}),mail('m1','leader','2026-01-01T00:00:01.000Z',{to:'api'})]
  assert.deepEqual(transcript(worker,'api',[{id:'w1',startedAt:'2026-01-01T00:00:03.000Z'}] as any,()=>'did').map(b=>b.id),['work:w1','m2','m1'])
  // A turn that only talked leaves nothing. One step needs no folding. More are counted until they are asked for,
  // and a turn that is over says how long it took.
  const calls=['$ git status','$ npm test']
  assert.equal(recap({calls:[],ms:4000},false),'')
  assert.equal(recap({calls:['$ npm test']},false),'▾ 1 tool call\n└ $ npm test')
  assert.equal(recap({calls,ms:12400},false),'▸ 2 tool calls · 12s · Ctrl+O to expand')
  assert.equal(recap({calls,ms:75000},true),'▾ 2 tool calls · 1m 15s · Ctrl+O to collapse\n├ $ git status\n└ $ npm test')

  // A turn's log is read whole, however long, and what is added to it later is read without starting over.
  const {record,liveActivity}=await import('../src/orchestration/logs.ts')
  const r=repo(t), log=path.join(r.tmp,'turn.log'), run={id:'r1',log,agent:{tool:'codex'},startedAt:new Date(Date.now()-90000).toISOString()} as any
  const started=(command:string)=>JSON.stringify({type:'item.started',item:{type:'command_execution',command}})+'\n'
  const said=JSON.stringify({type:'item.completed',item:{type:'agent_message',phase:'commentary',text:'x'.repeat(2000)}})+'\n'
  fs.writeFileSync(log,started('git status')+said.repeat(100)+started('npm test'))
  assert.deepEqual(record(run),{calls:['$ git status','$ npm test'],ms:undefined})
  fs.appendFileSync(log,started('git diff').slice(0,30))
  assert.deepEqual(record(run).calls,['$ git status','$ npm test'])
  fs.appendFileSync(log,started('git diff').slice(30))
  assert.deepEqual(record(run).calls,['$ git status','$ npm test','$ git diff'])
  assert.deepEqual(liveActivity({leader:{runs:[run]},tasks:[],audits:[]} as any,'leader',2),['$ npm test','$ git diff'])
  // Once the run is over, its log's last write is when its work ended, and the log is not opened again.
  const over={...run,state:'passed'}, {ms}=record(over)
  assert.ok(ms!>=89000 && ms!<120000,String(ms))
  fs.rmSync(log)
  assert.deepEqual(record(over),{calls:['$ git status','$ npm test','$ git diff'],ms})
})

test('what the leader did stays in the conversation after its turn, and Ctrl+O unfolds it',
  {skip:!typesKeys,timeout:30000},async t=>{
  const r=repo(t)
  r.stub('codex',[
    "if(process.argv[2]==='app-server') process.exit(1)",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}))",
    "for(const command of ['git status','npm test']) console.log(JSON.stringify({type:'item.started',item:{type:'command_execution',command}}))",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'all green'}}))",
    "console.log(JSON.stringify({type:'turn.completed'}))"
  ].join('\n'))
  r.call('run','check it','--agent','codex','-f','demo')
  const s=openScreen('node "'+cli+'" --resume demo',80,16,{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  const folded=await s.see('  all green')
  assert.match(folded,/❯ check it\s*\n\s*\n    ▸ 2 tool calls · \d+s · Ctrl\+O to expand\s*\n\s*\n  all green/)
  assert.doesNotMatch(folded,/\$ npm test/)
  s.type('\x0f')
  assert.match(await s.see('$ npm test'),/▾ 2 tool calls · \d+s · Ctrl\+O to collapse\s*\n    ├ \$ git status\s*\n    └ \$ npm test\s*\n\s*\n  all green/)
  s.type('\x0f')
  assert.doesNotMatch(await s.see('Ctrl+O to expand'),/\$ npm test/)
  s.type('\x04')
  assert.equal(await s.exited,0)
})

test('the dashboard names senders and states in plain words',()=>{
  const m=(from:string,to:string,status='queued')=>({from,to,status}) as any
  assert.deepEqual([m('user','leader'),m('user','leader','claimed'),m('user','leader','processed'),m('leader','user')]
    .map(x=>heading(x,'leader')),['You · waiting','','',''])
  // A worker's thread also carries its talk with the leader, where both names matter.
  assert.deepEqual([m('user','api','uncertain'),m('api','user'),m('leader','api'),m('api','leader')]
    .map(x=>heading(x,'api')),['You · may be unread','','leader → api','api → leader'])
  assert.deepEqual(['planning_required','input_required','gate_required'].map(nextLabel),
    ['no plan yet','waiting for your answer','gate required'])
})

test('the side column shows what a worker is doing while another chat is open',
  {skip:!typesKeys,timeout:25000},async t=>{
  const r=repo(t)
  r.stub('codex',`
    console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
    console.log(JSON.stringify({type:'item.started',item:{type:'command_execution',command:"/bin/sh -c 'npm test'"}}))
    setTimeout(()=>{},20000)`)
  r.init({tasks:[task('api',{tool:'codex'}),task('manager')]})
  r.call('claim','api')
  r.call('dispatch','api','--timeout','20')
  const s=openScreen('node "'+cli+'" tui',120,20,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>s.child.kill())
  await s.see('running')
  // Open the other participant's chat. The worker's step appears under its name on the left.
  s.type('jm')
  const shown=await s.see(/^.{0,26}\$ npm test/m)
  assert.match(shown,/api\s+│/)
  assert.match(shown,/Working 1[\s\S]*Ready 1[\s\S]*Inactive 1/)
  assert.match(shown,/Command Center[\s\S]*Implement api/)
  s.type('\x1b[D')
  const focused=await s.see('enter open · esc back')
  assert.match(focused,/› ○ manager/)
  assert.doesNotMatch(focused,/Switch agent/)
  s.type('\x1b[A\r')
  await s.see('api  🟢')
  assert.match(await s.see('Message @api…'),/Implement api/)
  s.type('\x04')
  assert.equal(await s.exited,0)
  // The stub ends by itself if the test fails before this line.
  r.invoke('stop','api')
})

test('split chat keeps the selected participant visible across both ends of a long team',
  {skip:!typesKeys,timeout:25000},async t=>{
  const r=repo(t)
  r.init({tasks:Array.from({length:30},(_,i)=>task('t'+(i+1)))})
  const child=openTerminal('stty rows 16 cols 120; node "'+cli+'" tui',
    {cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>{if(child.exitCode===null) child.kill()})
  let out='',i=0
  const expected=[/q quit/,/›[^\r\n│]*review\s+│/,/›[^\r\n│]*t1\s+│/,/›[^\r\n│]*review\s+│/]
  const keys=['m\x1b[1;3D','\x1b[1;3C','\x1b[1;3D','\x04']
  await new Promise<void>((resolve,reject)=>{
    child.stdout.on('data',c=>{
      out+=c
      if(expected[i]?.test(out)) {child.stdin.write(keys[i++]);out=''}
    })
    child.on('exit',code=>code===0?resolve():reject(Error(out)))
  })
  assert.equal(i,keys.length)
})

test('a multi-line paste is one message and an agent report keeps its Markdown',
  {skip:!typesKeys,timeout:45000},async t=>{
  const r=repo(t)
  const report='## Plan\n\nUse **one** parser.\n\n- keep tests\n- 中文\n\n```sh\necho $HOME\n\tindented\n```'
  r.stub('codex',`
    console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(report)}}}))
    console.log(JSON.stringify({type:'turn.completed'}))
  `)
  const s=openScreen('node "'+cli+'"',120,30,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>s.child.kill())
  await s.see('Ask a question')
  s.type('\x1b[200~第一行\rsecond line\r/quit\x1b[201~')
  await s.see('second line')
  assert.equal(r.call('list').length,0)
  s.type('你')
  // The input method follows the real cursor: the prompt occupies two columns, followed by "/quit你".
  await s.see('/quit你')
  assert.equal(s.cursor().col,9)
  s.type('\x7f\r')
  // The live activity shows the raw report on one line first. Wait for the rendered reply.
  const shown=await s.see('Use one parser.',25000)
  assert.match(shown,/- keep tests/)
  // A message of several lines stays clear of its mark.
  assert.match(shown,/^❯ 第一行 *\n  second line *$/m)
  assert.match(shown,/- 中文/)
  assert.match(shown,/echo \$HOME/)
  s.type('/qu')
  assert.doesNotMatch(await s.see('Leave the dashboard'),/› \/quit/)
  s.type('\r\x1b[B')
  await s.see('› /quit')
  s.type('\r')
  assert.equal(await s.exited,0)
  const {mail}=r.call('history')
  assert.deepEqual(mail.map((m:{body:string})=>m.body),['第一行\nsecond line\n/quit',report])
})

test('attaching hands the terminal to the native CLI and takes it back with the draft intact',
  {skip:!typesKeys,timeout:30000},async t=>{
  const r=repo(t)
  r.stub('codex',`
    if(process.argv[2]==='resume') {
      process.stdin.setRawMode(true)
      console.log('native session')
      process.stdin.once('data',key=>{console.log('native got '+key);process.exit(0)})
      return
    }
    if(process.argv[2]==='app-server') process.exit(1)
    console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
    console.log(JSON.stringify({type:'turn.completed'}))
  `)
  r.call('run','start','--agent','codex','-f','demo')
  const s=openScreen('node "'+cli+'" --resume demo',120,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>s.child.kill())
  await s.see('❯ start')
  s.type('unsent')
  await s.see('unsent')
  // The team view attaches, so the draft is never typed over.
  s.type('\x14')
  assert.doesNotMatch(await s.see('Transcript · PgUp'),/unsent/)
  s.type('\x1b')
  await s.see('❯ unsent')
  s.type('\x18at')
  await s.see('q quit')
  s.type('a')
  assert.doesNotMatch(await s.see('native session'),/CODING FLEET/)
  s.type('x')
  await s.see('Returned from codex')
  assert.match(s.raw(),/native got x/)
  s.type('\x1b')
  await s.see('unsent')
  s.type(' draft')
  await s.see('unsent draft')
  // Ctrl+C backs out a step at a time: first the draft, then the dashboard on a second press.
  s.type('\x03')
  assert.doesNotMatch(await s.see('Ask Fleet anything'),/unsent draft/)
  s.type('\x03')
  await s.see('Press Ctrl+C again to quit')
  s.type('\x03')
  assert.equal(await s.exited,0)
  assert.equal(r.call('history').leader.attachment,undefined)
})

for (const width of [60,120]) test('solo chat fits '+width+' columns and keeps the IME cursor after the prompt',
  {skip:!typesKeys,timeout:25000},async t=>{
  const r=repo(t)
  r.stub('codex',[
    "if(process.argv[2]==='app-server') process.exit(1)",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}))",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'**检查完成**'}}))",
    "console.log(JSON.stringify({type:'turn.completed'}))"
  ].join('\n'))
  const s=openScreen('node "'+cli+'"',width,16,{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  const start=await s.see('Ask a question')
  assert.match(start,/❯ +Ask Fleet anything/)
  assert.doesNotMatch(start,/^─+$/m)
  assert.match(start,/codex · integration/)
  assert.doesNotMatch(start,/agents ·|shortcuts|\/help|F2/)
  // The formation belongs to the blank welcome screen, never to the transcript.
  assert.equal(start.match(/▄█████████▄/g)?.length,3)
  assert.match(start,/Coding Fleet v[\d.]+/)
  assert.match(start,/Your agents\. One terminal\./)
  assert.doesNotMatch(start,/Ctrl\+O|no plan yet/)
  assert.doesNotMatch(start,/Command Center|F2/)
  s.type('你好')
  await s.see('❯ 你好')
  assert.equal(s.cursor().col,6)
  if (width===120) {
    s.type('\x1bOQ\x02')
    await new Promise(resolve=>setTimeout(resolve,120))
    assert.doesNotMatch(s.text(),/Command Center/)
    assert.equal(s.cursor().col,4)
  }
  s.type('\r')
  const done=await s.see(/^  检查完成/m)
  assert.match(done,/❯ 你好/)
  assert.match(done,/← agents · \? shortcuts/)
  assert.doesNotMatch(done,/not confirmed|You ✓|no plan yet|▄█████████▄|Coding Fleet v/)
  s.type('/quit\r')
  assert.equal(await s.exited,0)
  assert.doesNotMatch(s.raw().split('\x1b[?1049l').at(-1)!,/● run-|检查完成/)
})

for (const width of [60,120]) test('active tools toggle with the draft intact at '+width+' columns', {skip:!typesKeys,timeout:30000},async t=>{
  const r=repo(t)
  r.stub('codex',[
    "console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}))",
    "console.log(JSON.stringify({method:'thread/tokenUsage/updated',params:{tokenUsage:{last:{inputTokens:1000,cachedInputTokens:500,outputTokens:234},total:{inputTokens:3200,cachedInputTokens:2000,outputTokens:456},modelContextWindow:10000}}}))",
    "for(const command of ['git status','npm test']) console.log(JSON.stringify({type:'item.started',item:{type:'command_execution',command}}))",
    "setTimeout(()=>{},20000)"
  ].join('\n'))
  r.init({tasks:[task('api',{tool:'codex'})]})
  r.call('dispatch','api','--timeout','25')
  // The worker's output shows before its attempt is recorded. A thread opened in between would be for no attempt yet.
  while (!r.call('status','api').tasks[0].attempt) await new Promise(resolve=>setTimeout(resolve,50))
  const s=openScreen('node "'+cli+'" tui',width,20,{cwd:r.cwd,env:{...r.env,TERM:'xterm'}})
  t.after(()=>{s.child.kill();r.invoke('stop','api')})
  await s.see('running')
  s.type('m草稿')
  const hint=width===60?'Ctrl+O +1':'└ Tip: Press Ctrl+O to expand tool details.'
  const folded=await s.see(hint)
  if (width===60) assert.doesNotMatch(folded,/Tip:/)
  else assert.match(folded,/Working.*\n +└ Tip: .*\n *\n *\n❯ 草稿/)
  assert.doesNotMatch(folded,/Command Center/)
  assert.match(folded,/❯ 草稿\s+[^\n]*↑1\.2k ↓456 R2\.0k CH50\.0% 12\.3%\/10k/)
  assert.doesNotMatch(folded,/Working.*(tokens|↑)|esc to interrupt|Working \(0s\b/)
  assert.doesNotMatch(folded,/for agents|for shortcuts|Tab to queue/)
  const activity=folded.split('\n').find(line=>line.includes('1 active · F2 to view'))!
  assert.equal(activity.trimEnd().length,width)
  s.type('\x1bOQ')
  const preview=await s.see('enter open · esc back')
  assert.match(preview,/Working 1[\s\S]*› . api[\s\S]*\$ npm test/)
  assert.doesNotMatch(preview,/F2 to view/)
  s.type('\x1b')
  await s.see('❯ 草稿')
  assert.match(folded,/\$ npm test/)
  assert.doesNotMatch(folded,/\$ git status/)
  s.type('\x1bOS')
  assert.match(await s.see('$ git status'),/❯ 草稿/)
  s.type('\x0f')
  assert.doesNotMatch(await s.see(hint),/\$ git status/)
  // Ctrl+D leaves only an empty draft alone.
  s.type('\x04')
  await s.see('❯ 草稿')
  s.type('\x15\x04')
  assert.equal(await s.exited,0)
})

test('your own message stands on a shade of the terminal background, once the terminal says what that is',
  {skip:!typesKeys,timeout:30000},async t=>{
  const r=repo(t)
  r.stub('codex',[
    "if(process.argv[2]==='app-server') process.exit(1)",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}))",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'done'}}))",
    "console.log(JSON.stringify({type:'turn.completed'}))"
  ].join('\n'))
  r.call('run','start','--agent','codex','-f','demo')
  const s=openScreen('node "'+cli+'" --resume demo',80,16,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color',COLORTERM:'truecolor'}})
  t.after(()=>s.child.kill())
  // A terminal answers every request for its attributes, and that answer ends its report of colours.
  let answered=0
  const report=(foreground:string,background:string)=>{
    s.type('\x1b]10;rgb:'+foreground+'\x1b\\\x1b]11;rgb:'+background+'\x1b\\')
    for (const asked=s.raw().split('\x1b[c').length-1;answered<asked;answered++) s.type('\x1b[?62;c')
  }
  const shaded=async(shade:string)=>{
    for (const end=Date.now()+10000;!s.raw().includes('\x1b[48;2;'+shade+'m\x1b[1m❯\x1b[22m start');) {
      assert.ok(Date.now()<end,'No shade '+shade)
      await new Promise(resolve=>setTimeout(resolve,20))
    }
  }
  await s.see('❯ start')
  await s.see('  done')
  // Until the terminal has said, nothing is drawn in a colour of Fleet's own choosing.
  assert.doesNotMatch(s.raw(),/\x1b\[(?:38|48);/)
  // The shade is a step from the background toward the text, on a dark theme and on a light one.
  report('d4d4/d4d4/d4d4','1e1e/1e1e/1e1e')
  await shaded('52;52;52')
  // The terminal says when its theme changes, and is asked again.
  s.type('\x1b[?997;2n')
  while (s.raw().split('\x1b]11;?').length<3) await new Promise(resolve=>setTimeout(resolve,20))
  report('0000/0000/0000','ffff/ffff/ffff')
  await shaded('224;224;224')
  // Both the prompt and the message have a surface. Agent replies remain unshaded.
  assert.match(s.raw(),/\x1b\[48;2;224;224;224m[^\n]*Ask Fleet anything/)
  assert.doesNotMatch(s.raw(),/\x1b\[48;[\d;]+m  done/)
  s.type('\x04')
  assert.equal(await s.exited,0)
})

test('Claude keeps parallel calls in order, including across an unfinished log line',async t=>{
  const {record}=await import('../src/orchestration/logs.ts')
  const log=path.join(repo(t).tmp,'parallel.log'), run={log} as any
  const content=['a','b'].map(id=>({type:'tool_use',id,name:'Read',input:{file_path:'src/'+id}}))
  fs.writeFileSync(log,JSON.stringify({type:'assistant',message:{content}}))
  assert.deepEqual(record(run).calls,['$ Read src/a','$ Read src/b'])
  fs.appendFileSync(log,'\n'+JSON.stringify({type:'assistant',message:{content}})+'\n')
  assert.deepEqual(record(run).calls,['$ Read src/a','$ Read src/b'])
})

test('identical commands count per invocation, even when the live call is replayed',async t=>{
  const {record}=await import('../src/orchestration/logs.ts')
  const log=path.join(repo(t).tmp,'repeat.log'), run={log} as any
  const start=(id?:string)=>({type:'item.started',item:{type:'command_execution',command:'npm test',id}})
  const content=['a','b'].map(id=>({type:'tool_use',id,name:'Bash',input:{command:'npm test'}}))
  fs.writeFileSync(log,[start('a'),start('b'),{type:'assistant',message:{content}},start(),start()].map(e=>JSON.stringify(e)).join('\n'))
  assert.deepEqual(record(run).calls,Array(4).fill('$ npm test'))
})

test('tool results follow their IDs out of order and never echo arbitrary output',async t=>{
  const {record}=await import('../src/orchestration/logs.ts')
  const log=path.join(repo(t).tmp,'results.log'), run={log} as any
  const content=['a','b'].map(id=>({type:'tool_use',id,name:'Bash',input:{command:'npm test'}}))
  const events=[
    {type:'assistant',message:{content}},
    {type:'user',message:{content:[
      {type:'tool_result',tool_use_id:'b',is_error:true,content:[{type:'text',text:'Permission denied SECRET'}]},
      {type:'tool_result',tool_use_id:'a',content:'SECRET'}
    ]}},
    {type:'item.started',item:{type:'command_execution',id:'c',command:'build'}},
    {type:'item.started',item:{type:'command_execution',id:'d',command:'unknown'}},
    {type:'item.completed',item:{type:'command_execution',id:'d'}},
    {method:'item/completed',params:{item:{type:'commandExecution',id:'c',exitCode:127,aggregatedOutput:'SECRET command not found'}}}
  ]
  fs.writeFileSync(log,events.map(e=>JSON.stringify(e)).join('\n'))
  const expected=['$ npm test  · ok','$ npm test  · failed · Permission denied','$ build  · exit 127 · command not found','$ unknown']
  assert.deepEqual(record(run).calls,expected)
  fs.appendFileSync(log,'\n')
  assert.deepEqual(record(run).calls,expected)
})

test('live token snapshots include Claude cache reads and replace cumulative deltas',async t=>{
  const {activity}=await import('../src/orchestration/logs.ts')
  const {tokenLabel}=await import('../src/tui/format.ts')
  const log=path.join(repo(t).tmp,'usage.log'), run={log} as any
  const append=(event:object)=>fs.appendFileSync(log,JSON.stringify({type:'stream_event',event})+'\n')
  assert.equal(activity(run).tokens,undefined)
  append({type:'message_start',message:{usage:{input_tokens:10,cache_read_input_tokens:7,output_tokens:1}}})
  assert.equal(activity(run).tokens,18)
  append({type:'message_delta',usage:{output_tokens:4}})
  append({type:'message_delta',usage:{output_tokens:7}})
  assert.equal(activity(run).tokens,24)
  assert.equal(tokenLabel(activity(run).stats!,80),'last ↑10 ↓7 R7 CH41.2%')
  fs.appendFileSync(log,JSON.stringify({type:'result',usage:{input_tokens:30,cache_read_input_tokens:14,cache_creation_input_tokens:9,output_tokens:12}})+'\n')
  assert.equal(tokenLabel(activity(run).stats!,80),'turn ↑30 ↓12 R14 W9 CH41.2%')
  fs.appendFileSync(log,JSON.stringify({method:'thread/tokenUsage/updated',params:{tokenUsage:{last:{totalTokens:33},total:{totalTokens:300}}}}))
  assert.equal(activity(run).tokens,33)
  assert.equal(tokenLabel(activity(run).stats!,80),'300 tokens')
})

test('Pi message usage accumulates once and Codex session snapshots replace previous totals',async t=>{
  const {recordedUsage}=await import('../src/orchestration/logs.ts')
  const {tokenLabel}=await import('../src/tui/format.ts')
  const log=path.join(repo(t).tmp,'usage.log'), run={log,state:'running'} as any
  const label=(width=80)=>tokenLabel(recordedUsage(run)!,width)
  const message={role:'assistant',usage:{input:300,output:50,cacheRead:700,cacheWrite:0}}
  for (let i=0;i<2;i++) {
    for (const type of ['message_start','message_end']) fs.appendFileSync(log,JSON.stringify({type,message})+'\n')
  }
  assert.equal(label(),'turn ↑600 ↓100 R1.4k CH70.0%')
  assert.equal(label(16),'turn ↑600 ↓100')
  const event={method:'thread/tokenUsage/updated',params:{tokenUsage:{
    last:{inputTokens:2000,cachedInputTokens:1500,outputTokens:500},modelContextWindow:10000,
    total:{inputTokens:1200000,cachedInputTokens:200000,outputTokens:12000,reasoningOutputTokens:8000}}}}
  fs.appendFileSync(log,(JSON.stringify(event)+'\n').repeat(2))
  assert.equal(label(),'↑1.0M ↓12k R200k CH75.0% 25.0%/10k')
  run.state='passed'
  assert.equal(label(11),'↑1.0M ↓12k')
})

test('typing and status updates leave unchanged streaming Markdown cached',async t=>{
  const {Markdown}=await import('@earendil-works/pi-tui')
  const {conversation,panel}=await import('../src/tui/chat.ts')
  const empty=panel(()=>[])
  const talk=conversation({requestRender(){}} as any,'.',{side:empty,hint:empty,sideWidth:0,splitAt:111,editable:()=>true,submit(){}})
  t.after(()=>talk.setLive())
  const update=t.mock.method(Markdown.prototype,'setText')
  talk.setLive('Streaming',[],{text:'first'})
  for (const char of 'next message') {
    talk.editor.handleInput(char)
    talk.setLive('Streaming',['1s'],{text:'first'})
  }
  assert.equal(update.mock.callCount(),1)
  talk.setLive('Streaming',['2s'],{text:'first and second'})
  assert.equal(update.mock.callCount(),2)
  assert.equal(talk.editor.getText(),'next message')
})

test('Ctrl+O targets the newest turn, a scrolled recap or live work independently',async ()=>{
  const {conversation,panel}=await import('../src/tui/chat.ts')
  const empty=panel(()=>[])
  const talk=conversation({requestRender(){}} as any,'.',{side:empty,hint:empty,sideWidth:0,splitAt:111,editable:()=>true,submit(){}})
  talk.sync(['a','b','c'].map(id=>({id:'work:'+id,foldableRun:id,head:'',quiet:true,body:recap({calls:['one','two']},false)})))
  talk.scroll.updateLayout(6,4,()=>{})
  talk.toggleSteps(80)
  assert.deepEqual([...talk.expanded],['c'])
  talk.scroll.scrollToStart()
  talk.toggleSteps(80,'live')
  assert.deepEqual([...talk.expanded],['c','a'])
  talk.toggleSteps(80)
  talk.scroll.scrollToEnd()
  talk.toggleSteps(80,'live')
  assert.deepEqual([...talk.expanded],['c','live'])
})

test('local shell streams into chat, recalls commands and never sends them to the leader',
  {skip:!typesKeys,timeout:35000},async t=>{
  const r=repo(t)
  r.stub('codex',[
    "if(process.argv[2]==='app-server') process.exit(1)",
    "require('fs').writeFileSync('received',process.argv.at(-1))",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}))",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ordinary reply'}}))",
    "console.log(JSON.stringify({type:'turn.completed'}))"
  ].join('\n'))
  fs.writeFileSync(path.join(r.cwd,'local.txt'),'LOCAL_OUTPUT_只在本地\n')
  const s=openScreen('node "'+cli+'" --agent codex',110,28,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color',SHELL:'/bin/sh'}})
  t.after(()=>s.child.kill())
  await s.see('Ask Fleet anything')
  s.type('!')
  assert.match(await s.see('Shell · Enter run locally'),/\$ !/)
  assert.match(s.raw(),/\x1b\[33m\x1b\[1m\$ /)
  s.type('cat local.txt\r')
  const result=await s.see('Local · exit 0')
  assert.match(result,/!cat local.txt[\s\S]*LOCAL_OUTPUT_只在本地/)
  assert.doesNotMatch(result,/Working \(|Shell · Enter/)
  assert.deepEqual(r.call('list'),[])
  s.type('\x1b[A')
  await s.see('$ !cat local.txt')
  s.type('\x03!\x12')
  await s.see('Shell history')
  s.type('catl')
  await s.see('→ !cat local.txt')
  s.type('\r')
  await s.see('$ !cat local.txt')
  assert.equal(s.text().match(/LOCAL_OUTPUT_只在本地/g)?.length,1)
  s.type('\x03normal request\r')
  // The live activity preview can contain the same words before the reply is committed.
  const done=await s.see(/^\s*ordinary reply\s*$/m)
  assert.match(done,/LOCAL_OUTPUT_只在本地[\s\S]*❯ normal request/)
  assert.doesNotMatch(fs.readFileSync(path.join(r.cwd,'received'),'utf8'),/local\.txt|LOCAL_OUTPUT/)
  s.type('!printf failure >&2; exit 7\r')
  assert.match(await s.see('Local · exit 7'),/ordinary reply[\s\S]*\n +failure/)
  s.type('\x12')
  assert.match(await s.see('Prompt history'),/→ !printf failure[\s\S]*normal request[\s\S]*!cat local.txt/)
  s.type('\x1b')
  await s.see('Ask Fleet anything')
  s.type('\x04')
  assert.equal(await s.exited,0)
  const state=r.call('history')
  assert.equal(state.leader.runs.length,1)
  assert.doesNotMatch(JSON.stringify(state),/local\.txt|LOCAL_OUTPUT|!printf failure/)
})

test('local shell interrupts a running pipeline and strips terminal controls without starting a Run',
  {skip:!typesKeys,timeout:25000},async t=>{
  const r=repo(t)
  r.stub('codex','process.exit(1)')
  const s=openScreen('node "'+cli+'" --agent codex',92,22,{cwd:r.cwd,env:{...r.env,TERM:'xterm',SHELL:'/bin/sh',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  await s.see('Ask Fleet anything')
  s.type('!printf "\\033]52;c;YmFk\\007STREAM_%s\\n" OK; sleep 15 | cat\r')
  assert.match(await s.see('STREAM_OK'),/Ctrl\+C interrupt/)
  assert.doesNotMatch(s.raw(),/\x1b\]52;c;YmFk/)
  s.type('草稿\x03')
  assert.match(await s.see('Local · Interrupted',3000),/❯ 草稿/)
  s.type('\x03!printf "%s\\n" @literal\r')
  assert.match(await s.see('Local · exit 0'),/\n +@literal/)
  // The first Enter reveals what Pi hid behind a multi-line paste marker.
  s.type('\x1b[200~!touch pasted-file\n'+'echo line\n'.repeat(14)+'\x1b[201~\r')
  await s.see('Shell · Enter run locally')
  assert.equal(fs.existsSync(path.join(r.cwd,'pasted-file')),false)
  s.type('\x03')
  s.type('/new\r')
  assert.doesNotMatch(await s.see('Ask a question'),/STREAM_OK|@literal/)
  s.type('\x12')
  await s.see('No prompts yet in this chat')
  s.type('\x04')
  assert.equal(await s.exited,0)
  assert.deepEqual(r.call('list'),[])
})

test('slash preselects a command and Left focuses Command Center only at an empty prompt',{skip:!typesKeys,timeout:35000},async t=>{
  const r=repo(t)
  for (const tool of ['codex','claude']) r.stub(tool,'process.exit(1)')
  const s=openScreen('node "'+cli+'" --agent codex',120,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  await s.see('Ask Fleet anything')
  assert.doesNotMatch(s.text(),/Command Center|F2|for agents|for shortcuts/)
  s.type('/sidebar\r')
  await s.see('Command Center')
  s.type('/sidebar\r')
  await s.see(/^❯ +Ask Fleet anything/m)
  assert.doesNotMatch(s.text(),/Command Center/)
  s.type('?')
  assert.match(await s.see('Ctrl+D quit · ? close'),/Ctrl\+R search prompts/)
  s.type('?')
  await s.see(/^(?![\s\S]*Ctrl\+D quit)[\s\S]*Ask Fleet anything/)
  const before=s.cursor()
  s.type('/')
  const popup=await s.see('› /agents')
  assert.match(popup,/❯ \/[\s\S]*› \/agents +Switch agent[\s\S]*\/notify +Show or choose/)
  assert.equal(s.cursor().row,before.row)
  assert.equal(s.cursor().col,before.col+1)
  assert.doesNotMatch(popup,/Enter run|for shortcuts/)
  s.type('\x1b[6~')
  await s.see('› /help')
  s.type('\x1b[5~')
  await s.see('› /agents')
  assert.equal(s.cursor().row,before.row)
  s.type('\x1b[B')
  await s.see('› /new')
  assert.equal(s.cursor().row,before.row)
  s.type('\x1b[A')
  await s.see('› /agents')
  s.type('\r')
  await s.see('Switch agent')
  await s.see('New chat · anthropic')
  s.type('cl9\x1b[Dd')
  await s.see('No matches')
  s.type('\r\x1b[C\x7f')
  await s.see('→ claude')
  s.type('\r')
  await s.see('claude · ')
  s.type('ab\x1b[DX')
  await s.see('❯ aXb')
  s.type('\x03')
  await s.see('Ask Fleet anything')
  s.type('\x1b[D')
  const focused=await s.see('enter open · esc back')
  assert.match(focused,/Command Center/)
  assert.doesNotMatch(focused,/Switch agent/)
  s.type('\x1b')
  assert.doesNotMatch(await s.see(/^❯ +Ask Fleet anything/m),/Command Center/)
  s.type('/rs')
  await s.see('› /resume')
  s.type('\t')
  await s.see('❯ /resume')
  s.type('\x03\x04')
  assert.equal(await s.exited,0)
  assert.equal(r.call('list').length,0)
})

test('Command Center owns navigation until Enter or Esc and preserves the chat draft',
  {skip:!typesKeys,timeout:25000},async t=>{
  const r=repo(t)
  r.init({tasks:[task('api'),task('manager')]})
  const s=openScreen('node "'+cli+'" tui',130,21,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color',COLORTERM:'truecolor'}})
  t.after(()=>s.child.kill())
  await s.see('q quit')
  s.type('m')
  await s.see('Command Center')
  s.type('/sidebar\r草稿')
  const start=await s.see('❯ 草稿')
  assert.doesNotMatch(start,/Command Center|F2/)
  const lines=start.split('\n')
  assert.match(lines[0],/^Task/)
  assert.doesNotMatch(start,/CODING FLEET/)
  const draft=lines.findIndex(line=>line.includes('❯ 草稿'))
  assert.match(lines[draft+2],/native · .*integration · api/)
  assert.doesNotMatch(lines[draft+3],/← for agents|for shortcuts/)
  const cursor=s.cursor()
  s.type('\x18')
  await s.see('A focus Command Center')
  s.type('a')
  await s.see('enter open · esc back')
  assert.match(s.raw(),/\x1b\[48;2;114;169;242m/)
  // The highlight previews that participant's conversation. The draft stays with its own thread.
  s.type('\x1b[B')
  assert.doesNotMatch(await s.see(/Paths · manager[\s\S]*› ○ manager/),/草稿/)
  s.type('\x1b[A')
  await s.see('› 草稿')
  s.type('\x1b[B\x1b[C')
  await s.see('Nothing needs you')
  s.type('\x1b[D\x07')
  await s.see('› ○ Implement api')
  s.type('?')
  await s.see('Home / End jump')
  s.type('?\x1b')
  assert.doesNotMatch(await s.see(/^❯ 草稿/m),/Command Center/)
  await new Promise(resolve=>setTimeout(resolve,80))
  assert.deepEqual(s.cursor(),cursor)
  s.type('\x18a\x1b[B\r')
  await s.see('manager  🟢')
  assert.doesNotMatch(s.text(),/草稿/)
  s.type('\x1b[1;3D')
  await s.see('❯ 草稿')
  s.type('\x15\x04')
  assert.equal(await s.exited,0)
})

test('sidebar counts filtered groups, keeps focus across updates and opens the original task',async ()=>{
  const {Sidebar,sideWidth}=await import('../src/tui/sidebar.ts')
  const {visibleWidth}=await import('@earendil-works/pi-tui')
  const side=new Sidebar()
  const rows=['done','running','ready','checking','done','dispatching','failed','queued','done','idle'].map((state,i)=>({
    task:'task'+i,goal:'检查连接池 '+i,tool:i===2?'claude':'codex',state,attention:i===1 || i===6
  }))
  let opened=-1
  const press=(...keys:string[])=>keys.forEach(k=>{side.key(k,rows,i=>{opened=i})})
  const draw=(height=40)=>{
    const lines=side.render(rows,2,height,'demo','~/repo',new Map(),()=>undefined)
    assert.equal(lines.length,height)
    assert.ok(lines.every(line=>visibleWidth(line)===sideWidth))
    return lines.join('\n').replace(/\x1b\[[0-9;]*m/g,'')
  }
  side.focus(rows[1])
  assert.match(draw(),/All 10.*Needs you 2[\s\S]*Working 4[\s\S]*Ready 2[\s\S]*Inactive 4/)
  assert.equal(draw().match(/Show more \(1\)/g)?.length,2)
  press('down','down','down','enter')
  assert.match(draw(),/› . task7[\s\S]*Show less[\s\S]*Show more \(1\)/)
  assert.equal(opened,-1)
  press('down','enter')
  assert.equal(draw().match(/Show more \(1\)/g)?.length,2)
  press('right')
  assert.match(draw(),/Working 1[\s\S]*Inactive 1/)
  assert.doesNotMatch(draw(),/Ready|Show more/)
  press('left','ctrl+g')
  assert.match(draw(),/codex 9[\s\S]*› . 检查连接池 1[\s\S]*Show more \(6\)[\s\S]*claude 1/)
  rows[1].state='done'
  assert.match(draw(),/› . 检查连接池 1.*\n +Done · task1/)
  press('ctrl+g')
  assert.match(draw(),/Inactive 5[\s\S]*› . task1/)
  assert.match(draw(8),/› . task1/)
  press('enter')
  assert.equal(opened,1)
  // A direct switch beyond the preview makes the task visible with its group count.
  side.focus(rows[8])
  assert.match(draw(8),/Inactive 5 ↑[\s\S]*› . task8/)
  side.reset()
  assert.equal(draw().match(/Show more \(2\)/g)?.length,1)
})

test('Command Center expands a group in place and switches to the revealed task',
  {skip:!typesKeys,timeout:25000},async t=>{
  const r=repo(t)
  r.init({tasks:Array.from({length:6},(_,i)=>task('t'+(i+1)))})
  const s=openScreen('node "'+cli+'" tui',130,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>s.child.kill())
  await s.see('q quit')
  s.type('m')
  assert.match(await s.see('Show more (3)'),/Ready 6/)
  s.type('\x1b[D'+'\x1b[B'.repeat(3)+'\r')
  assert.match(await s.see('› ○ t4'),/Show less/)
  s.type('\x07')
  assert.match(await s.see('› ○ Implement t4'),/native 7/)
  s.type('\r')
  await s.see('t4  🟢')
  s.type('\x04')
  assert.equal(await s.exited,0)
})

test('sidebar separates stable identity, unread state and keyboard focus across themes',async t=>{
  const {Sidebar,sideWidth}=await import('../src/tui/sidebar.ts')
  const {adopt,identityTitle,statusMark}=await import('../src/tui/theme.ts')
  const {mark}=await import('../src/tui/words.ts')
  const {visibleWidth}=await import('@earendil-works/pi-tui')
  const old=process.env.NO_COLOR
  t.after(()=>{adopt({});if (old===undefined) delete process.env.NO_COLOR;else process.env.NO_COLOR=old})
  delete process.env.NO_COLOR
  const side=new Sidebar(), unread=new Map([['api','id']])
  const rows=[{task:'leader',state:'idle'},{task:'api',state:'running',goal:'检查接口'},{task:'manager',state:'failed'}]
  const draw=()=>side.render(rows,0,16,'demo','~/repo',unread,()=>undefined)
  const row=()=>draw().find(line=>line.includes('api'))!
  const title=()=>identityTitle('demo','api','api')
  const gray=(n:number)=>({r:n,g:n,b:n})
  adopt({foreground:gray(230),background:gray(30)})
  const dark=title()
  assert.notEqual(dark,identityTitle('demo','manager','api'))
  assert.ok(row().includes(dark) && row().includes(statusMark('unread',false)))
  assert.equal(row().match(/●/g)?.length,1)
  assert.equal(visibleWidth(row()),sideWidth)
  side.focus(rows[0])
  side.key('up',rows,()=>assert.fail())
  assert.ok(row().includes(statusMark('unread',true)) && !row().includes(dark))
  assert.equal(visibleWidth(row()),sideWidth)
  assert.ok(unread.has('api'))
  side.blur()
  unread.clear()
  assert.ok(row().includes(statusMark('working',false)))
  rows[1].state='done'
  rows.push(rows.splice(1,1)[0])
  assert.ok(row().includes(dark) && row().includes(statusMark('idle',false)))
  assert.equal(mark('failed',true,false),'error')
  assert.equal(mark('running',true,false),'attention')
  assert.equal(mark('running',true,true),'unread')
  adopt({foreground:gray(20),background:gray(250)})
  assert.notEqual(title(),dark)
  process.env.NO_COLOR='1'
  assert.doesNotMatch(draw().join(''),/\x1b/)
  assert.deepEqual([statusMark('unread',true),statusMark('attention',false),statusMark('error',false),
    statusMark('working',false),statusMark('idle',false)],['•','◆','!','●','○'])
})

test('leading @ routes only to the chosen task and dispatches an eligible assignment once',
  {skip:!typesKeys,timeout:45000},async t=>{
  const r=repo(t)
  r.stub('codex',`
    const fs=require('fs')
    if (process.argv[2]==='resume') {
      console.log('Worker session '+process.argv[3])
      process.stdin.setRawMode(true)
      process.stdin.once('data',()=>process.exit())
      return setTimeout(()=>process.exit(),20000).unref()
    }
    fs.writeFileSync('api',process.argv.at(-1))
    console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
    console.log(JSON.stringify({type:'turn.completed'}))
  `)
  r.init({tasks:[task('web'),task('api',{tool:'codex'}),{...task('blocked',{tool:'codex'}),after:['web']}]})
  const s=openScreen('node "'+cli+'" tui',85,22,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>s.child.kill())
  await s.see('q quit')
  s.type('m')
  await s.see('Message @web…')
  s.type('@')
  await s.see('› @web')
  s.type('ap\t')
  await s.see('❯ @api')
  s.type('检查连接池\r')
  await s.see('@api · dispatching')
  s.type('@missing secret\r')
  assert.match(await s.see('Unknown agent @missing'),/❯ @missing secret/)
  s.type('\x15@blocked wait\r')
  assert.match(await s.see('Dependencies not integrated'),/❯ @blocked wait/)
  s.type('\x15@review approve\r')
  assert.match(await s.see('read only'),/❯ @review approve/)
  s.type('\x15@web email a@b.com\r')
  await s.see('@web · queued')
  s.type('draft\x18a')
  await s.see('Command Center')
  s.type('\x1b')
  await s.see('❯ draft')
  s.type('\x15\x1b[D')
  const focused=await s.see('enter open · esc back')
  assert.doesNotMatch(focused,/Switch agent|Ask Fleet anything|Message @/)
  // The dispatched worker moves from Working to Inactive when the stub exits.
  await s.see('Inactive 3')
  s.type('\x1b[B')
  await s.see(/› . api/)
  s.type('\r')
  await s.see('Implement api')
  await s.see('检查连接池')
  await s.see('Read only')
  s.type('\x18j')
  await s.see('Worker session '+sid)
  assert.match(r.fail('attach','api').message,/already attached/)
  s.type('\x04')
  await s.see('native terminal closed')
  s.type('\x04')
  assert.equal(await s.exited,0)
  const state=r.call('history')
  assert.deepEqual(state.mail.filter((m:any)=>m.from==='user').map((m:any)=>[m.to,m.body]),
    [['api','检查连接池'],['web','email a@b.com']])
  assert.equal(state.tasks[1].runs.length,1)
  assert.match(fs.readFileSync(path.join(state.tasks[1].worktree,'api'),'utf8'),/检查连接池/)
  assert.equal(state.tasks[2].runs.length,0)
})

function dispatchedClaudeWorker(t:Parameters<typeof repo>[0]) {
  const r=repo(t)
  r.stub('claude',String.raw`
    const fs=require('fs')
    const sid=process.argv[process.argv.indexOf('--session-id')+1]
    if (process.argv[2]!=='--resume') {
      fs.writeFileSync('api','managed')
      console.log(JSON.stringify({type:'result',subtype:'success',session_id:sid,result:'finished'}))
      return
    }
    setTimeout(()=>process.exit(),45000).unref()
    process.stdin.setRawMode(true)
    const out=s=>process.stdout.write(s)
    if (process.argv.includes('--fork-session')) {
      if (process.argv.length!==5 || process.env.FLEET_NAME || process.env.FLEET_TURN) process.exit(1)
      fs.writeFileSync('fork-only',process.argv[3])
      out('Independent '+process.pid+'\r\n')
    } else out('\x1b[2J\x1b[H\x1b[?2004h\x1b[32mClaude 中文\x1b[0m '+process.pid+' '+process.argv[3]+'\r\n')
    out('\x1b]52;c;Zm9yYmlkZGVu\x07')
    process.stdin.on('data',b=>{
      const data=b.toString()
      if(data==='\x04'){fs.writeFileSync('api','edited interactively');process.exit(0)}
      if(data==='\x03')return out('native interrupt')
      if(data==='\x1b[D')return out('native left')
      out(data.replace('\x1b[200~','<paste>').replace('\x1b[201~','</paste>'))
    })
  `)
  const host={tool:'native',provider:'anthropic'}
  r.init({tasks:[task('web',host),task('api',{tool:'claude'})],reviewer:host})
  r.call('dispatch','api','--wait')
  return r
}

test('a Claude worker keeps its exclusive PTY across quit, reconnect and abrupt dashboard loss',
  {skip:!typesKeys,timeout:50000},async t=>{
  const r=dispatchedClaudeWorker(t)
  const attempt=r.call('history').tasks[1].runs[0]
  const s=openScreen('node "'+cli+'" tui',132,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>s.child.kill())
  await s.see('q quit')
  s.type('m主场草稿\x18a\x1b[B\r')
  const active=await s.see('Claude 中文')
  const pid=active.match(/Claude 中文 (\d+)/)?.[1]
  assert.ok(pid)
  assert.match(active,/Command Center/)
  assert.ok(active.includes(attempt.session))
  assert.doesNotMatch(s.raw(),/Zm9yYmlkZGVu/)
  assert.match(r.fail('attach','api').message,/already attached/)
  assert.match(r.fail('finish','api').message,/already attached/)
  assert.match(r.fail('send','api','--message','another instruction').message,/already attached/)
  s.type('你好\x1b[200~粘贴中文\x1b[201~')
  await s.see('你好<paste>粘贴中文</paste>')
  s.type('\x18j')
  await s.see('Ctrl+X J terminal')
  s.type('\x18j')
  await s.see('Claude 中文 '+pid)
  s.type('\x18a\x1b[A\r')
  await s.see('❯ 主场草稿')
  s.type('\x15@api\r')
  assert.match(await s.see('Claude 中文 '+pid),/你好<paste>/)
  s.type('\x03')
  await s.see('native interrupt')
  s.type('\x1b[D')
  await s.see('native left')
  s.type('\x18f')
  await s.see('q quit')
  s.type('q')
  assert.equal(await s.exited,0)
  const owner=r.call('history').tasks[1].attachment
  assert.ok(owner?.pid)
  assert.match(r.fail('dispatch','api').message,/already attached/)
  assert.match(r.fail('finish','api').message,/already attached/)
  assert.match(r.fail('attach','api').message,/already attached/)

  const reopen=async()=>{
    const window=openScreen('echo $$ > dashboard-pid; exec node "'+cli+'" --resume demo',120,26,
      {cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
    t.after(()=>window.child.kill())
    await window.see('q quit')
    window.type('m')
    await window.see('Message @web…')
    return window
  }
  const second=await reopen()
  second.type('/ps\r')
  await second.see('Worker terminal · reconnect')
  second.type('\r')
  const rejoined=await second.see('Claude 中文 '+pid)
  assert.match(rejoined,/你好<paste>粘贴中文<\/paste>/)
  assert.ok(rejoined.includes(attempt.session))
  const secondPid=Number(fs.readFileSync(path.join(r.cwd,'dashboard-pid'),'utf8'))
  const third=await reopen()
  third.type('@api\r')
  await third.see('open in another Fleet window')
  second.type('still attached')
  await second.see('still attached')
  process.kill(secondPid,'SIGKILL')
  await second.exited
  assert.deepEqual(r.call('history').tasks[1].attachment,owner)
  assert.match(r.fail('send','api','--message','another instruction').message,/already attached/)
  third.type('\x18j')
  assert.ok((await third.see('still attached')).includes('Claude 中文 '+pid))
  third.type('\x04')
  await third.see('native terminal closed')
  const worker=r.call('history').tasks[1]
  assert.equal(worker.attachment,undefined)
  assert.equal(worker.state,'inspection_required')
  assert.equal(worker.runs.length,1)
  third.type('\x04')
  assert.equal(await third.exited,0)
})

test('a detached worker belongs to its Run and releases unchanged on /stop',
  {skip:!typesKeys,timeout:35000},async t=>{
  const r=dispatchedClaudeWorker(t)
  const before=r.call('history').tasks[1]
  const start=()=>openScreen('node "'+cli+'" --resume demo',120,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm'}})
  const first=start()
  t.after(()=>first.child.kill())
  await first.see('q quit')
  first.type('m@api\r')
  const label=(await first.see(/Claude 中文 \d+/)).match(/Claude 中文 \d+/)![0]
  first.type('\x18f')
  await first.see('q quit')
  first.type('q')
  await first.exited
  const s=openScreen('node "'+cli+'" attach api -f demo',120,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm'}})
  t.after(()=>s.child.kill())
  await s.see(label)
  s.type('\x18f')
  await s.see('q quit')
  s.type('a')
  await s.see(label)
  s.type('\x18a\x1b[A\r')
  await s.see('Message @web…')
  s.type('/new\r')
  await s.see('Ask a question')
  s.type('/ps\r')
  await s.see('No background terminals')
  assert.ok(r.call('history').tasks[1].attachment)
  s.type('/resume\r')
  await s.see('Open a run')
  s.type('\r')
  await s.see('Command Center')
  s.type('/stop\r')
  await s.see('Worker terminal · reconnect')
  s.type('\x1b[B\r')
  await s.see('@api · native terminal closed')
  const after=r.call('history').tasks[1]
  assert.equal(after.attachment,undefined)
  assert.equal(after.state,before.state)
  assert.deepEqual(after.runs,before.runs)
  s.type('\x04')
  assert.equal(await s.exited,0)
})

test('the worker viewport scrolls, clips colors and wide text, and resizes the native PTY',
  {skip:!hasTerminal,timeout:10000},async t=>{
  const {terminalScreen}=await import('../src/terminal/screen.ts')
  const {CURSOR_MARKER,visibleWidth}=await import('@earendil-works/pi-tui')
  const pty=(await import('@lydell/node-pty')).default
  const child=pty.spawn(process.execPath,['-e',String.raw`
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdout.on('resize',()=>process.stdout.write('\r\nresized '+process.stdout.columns+'x'+process.stdout.rows))
    for(let i=1;i<=16;i++) process.stdout.write('row '+i+'\r\n')
    process.stdout.write('\x1b[38;2;50;128;255m中文\x1b[0m')
  `],{cols:60,rows:8})
  let ready:()=>void
  const screen=terminalScreen(child,()=>ready?.())
  t.after(()=>screen.stop())
  async function frame(cols:number,rows:number,match:string) {
    for (;;) {
      const lines=screen.render(cols,rows,true)
      if (lines.some(line=>line.includes(match))) return lines
      await new Promise<void>(resolve=>{ready=resolve})
    }
  }
  const lines=await frame(60,8,'中文')
  assert.match(lines.at(-1)!,/\x1b\[38;2;50;128;255m中文/)
  assert.ok(lines.at(-1)!.includes(CURSOR_MARKER))
  assert.ok(!screen.render(60,8,false).join('').includes(CURSOR_MARKER))
  screen.input('\x1b[5~')
  assert.ok(!screen.render(60,8,true).join('').includes('中文'))
  screen.input('\x1b[6~')
  assert.ok(screen.render(60,8,true).join('').includes('中文'))
  const resized=await frame(42,10,'resized 42x10')
  assert.equal(resized.length,10)
  assert.ok(resized.every(line=>visibleWidth(line)<=42))
})

test('standalone panes survive quit and terminal loss with one writer, the original screen and no Run',
  {skip:!typesKeys,timeout:40000},async t=>{
  const r=repo(t)
  r.stub('codex',String.raw`
    const fs=require('node:fs')
    process.stdin.setRawMode(true)
    fs.appendFileSync('starts',String(process.pid)+'\n')
    process.stdout.write('pane-pid '+process.pid+'\r\n')
    process.stdin.on('data',b=>process.stdout.write(b))
    const timer=setInterval(()=>{
      if (!fs.existsSync('go')) return
      clearInterval(timer)
      process.stdout.write('\r\nbackground result\r\n')
      fs.writeFileSync('done','')
    },20)
    setTimeout(()=>process.exit(),35000).unref()
  `)
  async function start(cols=124) {
    const s=openScreen('echo $$ > fleet-pid; exec node "'+cli+'" --agent codex',cols,24,
      {cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
    t.after(()=>s.child.kill())
    const fresh=await s.see('Ask Fleet anything')
    assert.doesNotMatch(fresh,/pane-pid|private draft/)
    return s
  }
  const first=await start()
  first.type('@codex\r')
  const pid=(await first.see(/pane-pid \d+/)).match(/pane-pid (\d+)/)![1]
  first.type('private draft')
  await first.see('private draft')
  const second=await start()
  second.type('@codex\r')
  await second.see('open in another Fleet window')
  first.type('-still here')
  await first.see('private draft-still here')
  first.type('\x18f')
  await first.see('Ask Fleet anything')
  first.type('/quit\r')
  assert.equal(await first.exited,0)
  fs.writeFileSync(path.join(r.cwd,'go'),'')
  await until(()=>fs.existsSync(path.join(r.cwd,'done')),'the local command to finish')
  second.type('/ps\r')
  await second.see('Native CLI · reconnect')
  second.type('\r')
  const resumed=await second.see('background result')
  assert.ok(resumed.includes('pane-pid '+pid))
  assert.match(resumed,/private draft-still here/)
  second.type('second draft')
  await second.see('second draft')
  // Kill only the dashboard, without a chance to run its exit handlers.
  process.kill(Number(fs.readFileSync(path.join(r.cwd,'fleet-pid'),'utf8')),'SIGKILL')
  await second.exited
  const third=await start(88)
  third.type('@codex\r')
  assert.ok((await third.see('second draft')).includes('pane-pid '+pid))
  third.type('\x18f')
  await third.see('Ask Fleet anything')
  third.type('\x04')
  assert.equal(await third.exited,0)
  const fourth=await start()
  fourth.type('\x1b[D')
  await fourth.see('Interactive · Reconnect')
  fourth.type('\x1b[B\r')
  await fourth.see('second draft')
  fourth.type('\x18f')
  await fourth.see('Ask Fleet anything')
  fourth.type('\x04')
  assert.equal(await fourth.exited,0)
  const last=await start()
  last.type('/stop\r')
  await last.see('Native CLI · reconnect')
  last.type('\x1b[B\r')
  await last.see('@codex · native terminal closed')
  last.type('/ps\r')
  await last.see('No background terminals')
  last.type('\x04')
  assert.equal(await last.exited,0)
  assert.equal(fs.readFileSync(path.join(r.cwd,'starts'),'utf8'),pid+'\n')
  assert.deepEqual(r.call('list'),[])
})

test('installed @tools open native panes without a Run and reuse their original process',
  {skip:!typesKeys,timeout:25000},async t=>{
  const r=repo(t)
  for (const tool of ['codex','claude','pi']) r.stub(tool,`
    if (process.argv.length!==2 || !process.stdin.isTTY) process.exit(42)
    process.stdin.setRawMode(true)
    process.stdout.write('earlier output\\r\\n'+'line\\r\\n'.repeat(30))
    process.stdout.write('${tool} native '+process.pid+'\\r\\n')
    process.stdin.on('data',b=>{
      if (b[0]===4) process.exit(0)
      process.stdout.write(b)
    })`)
  const s=openScreen('node "'+cli+'" --agent codex',130,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>s.child.kill())
  await s.see('Ask a question')
  s.type('@')
  const menu=await s.see('@codex')
  assert.match(menu,/@claude/)
  assert.match(menu,/@pi/)
  s.type('codex\r')
  const screen=await s.see('codex native')
  const pid=screen.match(/codex native (\d+)/)?.[1]
  assert.ok(pid)
  assert.match(screen,/Command Center/)
  assert.match(screen,/Ready 2[\s\S]*@codex[\s\S]*Interactive · Native CLI/)
  assert.doesNotMatch(screen,/earlier output/)
  s.type('\x1b[<64;55;5M'.repeat(15))
  await s.see('earlier output')
  s.type('\x1b[<65;55;5M'.repeat(15))
  await s.see('codex native '+pid)
  s.type('\x18a\x07')
  const grouped=await s.see('codex 2')
  assert.match(grouped,/○ leader[\s\S]*› ○ @codex[\s\S]*Interactive · Native CLI/)
  assert.doesNotMatch(grouped,/Enter a message to start|Interactive · @codex/)
  s.type('\x07\x1b')
  await s.see('focus Command Center')
  s.type('中文草稿\x18f')
  await s.see('Ask Fleet anything')
  s.type('@claude\r')
  await s.see('claude native')
  s.type('\x18a\x1b[A\r')
  assert.match(await s.see('codex native '+pid),/中文草稿/)
  s.type('\x18f')
  await s.see('2 background terminals running · /ps to view · /stop to close')
  s.type('@codex\r')
  await s.see('codex native '+pid)
  s.type('\x18f')
  await s.see('2 background terminals running')
  s.type('/stop\r')
  await s.see('Keep all terminals running')
  s.type('\r')
  await s.see('2 background terminals running')
  s.type('/stop\r')
  await s.see('Close a background terminal')
  s.type('\x1b[B\x1b[B\r')
  await s.see('@claude · native terminal closed')
  s.type('/ps\r')
  assert.doesNotMatch(await s.see('Background terminals'),/@claude/)
  s.type('\r')
  assert.match(await s.see('codex native '+pid),/中文草稿/)
  s.type('\x04')
  await s.see('@codex · native terminal closed')
  s.type('/ps\r')
  await s.see('No background terminals')
  s.type('\x04')
  assert.equal(await s.exited,0)
  assert.deepEqual(r.call('list'),[])
})

test('@tool with a message uses the named managed leader once and continues the same Run',
  {skip:!typesKeys,timeout:35000},async t=>{
  const r=repo(t)
  r.stub('claude','process.exit(1)')
  r.stub('codex',`
    if(process.argv[2]!=='exec') process.exit(1)
    console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:process.argv.includes('resume')?'continued':'first result'}}))
    console.log(JSON.stringify({type:'turn.completed'}))
  `)
  const s=openScreen('node "'+cli+'" --agent claude',100,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>s.child.kill())
  await s.see('Ask a question')
  s.type('@cod\t')
  await s.see('❯ @codex')
  s.type('检查代码\r')
  await s.see('first result')
  s.type('@codex 再检查\r')
  await s.see('continued')
  s.type('\x04')
  assert.equal(await s.exited,0)
  const state=r.call('history')
  assert.equal(state.leader.agent.tool,'codex')
  assert.equal(state.leader.runs.length,2)
  assert.deepEqual(state.mail.filter((m:any)=>m.from==='user').map((m:any)=>m.body),['检查代码','再检查'])
})

test('a team ID takes precedence over an installed CLI and vendor restrictions apply to local panes',
  {skip:!typesKeys,timeout:20000},async t=>{
  const r=repo(t)
  for (const tool of ['claude','codex']) r.stub(tool,"require('fs').writeFileSync('unexpected','launched')")
  r.init({tasks:[task('web'),task('codex')]},'--vendors','openai')
  const s=openScreen('node "'+cli+'" tui',120,23,{cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>s.child.kill())
  await s.see('q quit')
  s.type('m@claude\r')
  await s.see('@claude is outside the allowed vendors')
  s.type('\x15@codex check this\r')
  await s.see('@codex · queued')
  s.type('@codex\r')
  await s.see('❯ check this')
  s.type('\x04')
  assert.equal(await s.exited,0)
  assert.equal(fs.existsSync(path.join(r.cwd,'unexpected')),false)
  assert.equal(r.call('history').mail.at(-1).to,'codex')
})

test('fork a Claude worker at committed HEAD and rejoin only from the original Run',
  {skip:!typesKeys,timeout:35000},async t=>{
  const r=dispatchedClaudeWorker(t)
  const before=r.call('history'), worker=before.tasks[1]
  const open=(args:string)=>openScreen('node "'+cli+'" '+args,120,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm'}})
  const s=open('fork api -f demo')
  t.after(()=>s.child.kill())
  const pid=(await s.see(/Independent \d+/)).match(/Independent \d+/)![0]
  const parent=path.join(before.workspace,'.forks'), dest=path.join(parent,fs.readdirSync(parent)[0])
  assert.equal(fs.readFileSync(path.join(dest,'fork-only'),'utf8'),worker.runs.at(-1).session)
  assert.match(r.git(dest,'branch','--show-current'),/^fleet-fork\/demo\/api-/)
  assert.equal(r.git(dest,'rev-parse','HEAD'),r.git(worker.worktree,'rev-parse','HEAD'))
  assert.equal(fs.existsSync(path.join(dest,'api')),false)
  assert.equal(fs.readFileSync(path.join(worker.worktree,'api'),'utf8'),'managed')
  s.type('\x18f')
  await s.see('Message @web…')
  s.type('/new\r')
  await s.see('Ask a question')
  s.type('/ps\r')
  await s.see('No background terminals')
  s.type('\x04')
  await s.exited
  const back=open('--resume demo')
  t.after(()=>back.child.kill())
  await back.see('q quit')
  back.type('m/ps\r')
  await back.see('Isolated fork · reconnect')
  back.type('\r')
  await back.see(pid)
  back.type('\x04')
  await back.see('native terminal closed')
  assert.equal(fs.readFileSync(path.join(dest,'api'),'utf8'),'edited interactively')
  assert.deepEqual(r.call('history'),before)
})

test('/fork uses Codex native worktree mode and never resumes the source on failure',
  {skip:!typesKeys,timeout:28000},async t=>{
  const r=repo(t)
  r.stub('codex',`
    if (process.argv[2]==='app-server') process.exit(1)
    if (process.argv[2]==='exec') {
      console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
      console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Original result'}}))
      console.log(JSON.stringify({type:'turn.completed'}))
      return
    }
    require('fs').appendFileSync('observed',process.argv.slice(2).join(' ')+'\\n')
    process.exit(1)
  `)
  const s=openScreen('node "'+cli+'" --agent codex',120,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm'}})
  t.after(()=>s.child.kill())
  await s.see('Ask a question')
  s.type('/fork\r')
  await s.see('Open a saved conversation')
  s.type('\x15hello\r')
  await s.see('Original result')
  const before=r.call('history')
  s.type('/fork\r')
  await s.see('native terminal closed · exit 1')
  assert.equal(fs.readFileSync(path.join(r.cwd,'observed'),'utf8'),'fork '+sid+' --worktree\n')
  assert.deepEqual(r.call('history'),before)
  s.type('\x04')
  await s.exited
})

test('/rename edits only the saved title, supports cancellation and finds the same run after /new',
  {skip:!typesKeys,timeout:40000},async t=>{
  const r=repo(t)
  r.stub('codex',[
    "if(process.argv[2]==='app-server') process.exit(1)",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}))",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ready to code'}}))",
    "console.log(JSON.stringify({type:'turn.completed'}))"
  ].join('\n'))
  r.call('run','fix login','--agent','codex','-f','one')
  const before=r.call('history')
  const open=(args:string)=>openScreen('node "'+cli+'" '+args,120,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  const s=open('--resume one')
  t.after(()=>s.child.kill())
  await s.see('ready to code')
  s.type('/ren')
  await s.see('› /rename')
  s.type('\r')
  assert.match(await s.see('Rename thread'),/❯ +fix login/)
  s.type(' discarded')
  await s.see('discarded')
  s.type('\x1b')
  await s.see('Ask Fleet anything')
  assert.doesNotMatch(s.text(),/discarded|no longer waiting/)
  assert.equal(r.call('history').title,undefined)
  s.type('/rename 登录修复\r')
  await s.see('Renamed thread to 登录修复')
  s.type('/rename\r')
  await s.see(/❯ +登录修复/)
  s.type(' v2\r')
  await s.see('Renamed thread to 登录修复 v2')
  const after=r.call('history')
  assert.equal(after.title,'登录修复 v2')
  assert.equal(after.name,before.name)
  assert.deepEqual(after.leader,before.leader)
  assert.deepEqual(after.mail,before.mail)
  assert.equal(r.call('list')[0].objective,'fix login')
  assert.match(r.invoke('list').stdout,/登录修复 v2/)
  s.type('/new\r')
  assert.doesNotMatch(await s.see('Ask a question'),/登录修复/)
  s.type('/rename unused\r')
  await s.see('Start or resume a thread')
  assert.equal(r.call('list').length,1)
  s.type('\x03')
  await s.see('Ask Fleet anything')
  for(const query of ['fix login','登录']) {
    s.type('/resume\r')
    await s.see('Open a run')
    s.type(query)
    await s.see('→ 登录修复 v2')
    if(query==='fix login'){s.type('\x1b');await s.see('Ask Fleet anything')}
  }
  s.type('\r')
  assert.match(await s.see('ready to code'),/登录修复 v2/)
  s.type('\x04')
  assert.equal(await s.exited,0)
  const again=open('--resume one')
  t.after(()=>again.child.kill())
  assert.match(await again.see('登录修复 v2'),/ready to code/)
  again.type('\x04')
  assert.equal(await again.exited,0)
})

test('the rename tip disappears after naming a busy thread without interrupting it',
  {skip:!typesKeys,timeout:25000},async t=>{
  const r=repo(t)
  r.init()
  const file=path.join(r.cwd,'.git/fleet-node/demo/state.json')
  const state=r.call('history')
  const agent={tool:'codex',vendor:'openai'}
  state.leader={id:'leader',agent,state:'running',goal:'fix retries',runs:[
    {id:'first',state:'passed',agent},
    {id:'second',state:'running',owner:process.pid,agent,startedAt:new Date(Date.now()-12000).toISOString()}
  ]}
  fs.writeFileSync(file,JSON.stringify(state))
  const s=openScreen('node "'+cli+'" --resume demo',130,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  await s.see('Tip: Use /rename <name>')
  s.type('/rename retry policy\r')
  const screen=await s.see('Renamed thread to retry policy')
  assert.match(screen,/Working/)
  assert.doesNotMatch(screen,/Tip: Use \/rename/)
  assert.deepEqual(r.call('history').leader,state.leader)
  s.type('\x04')
  assert.equal(await s.exited,0)
})

test('native account controls redact status, confirm logout and keep Pi provider selection local',
  {skip:!typesKeys,timeout:35000},async t=>{
  const r=repo(t)
  const track=`
    const fs=require('fs'), args=process.argv.slice(2).join(' ')
    fs.appendFileSync(process.env.HOME+'/calls',args+'\\n')
  `
  r.stub('codex',track+`
    if (args==='login status') console.error('Logged in using an API key - redaction-probe')
    else if (args!=='logout') process.exit(1)
  `)
  r.stub('claude',track+`console.log(JSON.stringify({loggedIn:false,email:'redaction-probe'}));process.exit(1)`)
  r.stub('pi',track+`
    if (args==='--help') console.log('  pi auth <command>')
    else if (args==='--list-models') console.log('Provider Model\\nopenai-codex sample-id')
    else if (args==='auth check --provider openai-codex --no-refresh --json') console.log('{"status":"ready"}')
    else if (args!=='auth login openai-codex'||!process.stdin.isTTY) process.exit(1)
  `)
  const calls=()=>fs.readFileSync(r.env.HOME+'/calls','utf8')
  const s=openScreen('node "'+cli+'" --agent codex',120,26,{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  await s.see('Ask Fleet anything')
  s.type('/login\r')
  await s.see('Signed in')
  await s.see('Signed out')
  s.type('pi\r')
  await s.see('openai-codex')
  s.type('\r')
  await s.see('pi · Ready')
  s.type('/logout codex\r')
  await s.see('Sign out of codex?')
  s.type('\r')
  await s.see('Ask Fleet anything')
  assert.doesNotMatch(calls(),/^logout$/m)
  s.type('/logout codex\r')
  await s.see('Sign out of codex?')
  s.type('\x1b[B\r')
  await s.see('codex · Signed in')
  assert.match(calls(),/^logout$/m)
  s.type('/doctor\r')
  await s.see('Installed · Signed in')
  s.type('\x1b')
  await s.see('Ask Fleet anything')
  s.type('/usage\r')
  await s.see('Reported tokens')
  s.type('\x1b')
  await s.see('Ask Fleet anything')
  s.type('/model\r')
  await s.see('Leader for a new chat')
  s.type('pi\r')
  await s.see('sample-id')
  s.type('\r')
  await s.see('Reasoning effort')
  s.type('4')
  await s.see('~sample-id ~high')
  assert.doesNotMatch(s.raw(),/redaction-probe/)
  assert.doesNotMatch(calls(),/--credentials|--print|app-server/)
  s.type('\x04')
  assert.equal(await s.exited,0)
  assert.deepEqual(r.call('list'),[])
})

for (const owner of ['leader','api']) test('expired login offers only an explicit resume of the pinned '+owner+' session',
  {skip:!typesKeys,timeout:30000},async t=>{
  const r=repo(t)
  r.stub('codex',`
    const fs=require('fs'), marker=process.env.HOME+'/signed-in'
    if (process.argv[2]==='login') {
      if (process.argv[3]==='status') {
        if (!fs.existsSync(marker)) {console.error('Not logged in');process.exit(1)}
        console.error('Logged in using ChatGPT')
      } else fs.writeFileSync(marker,'yes')
    } else if (process.argv[2]!=='app-server') {
      const emit=data=>console.log(JSON.stringify(data))
      emit({type:'thread.started',thread_id:'${sid}'})
      if (!fs.existsSync(marker)) emit({type:'turn.failed',error:{code:'login_expired'}})
      else if (process.argv.includes('resume') && process.argv.includes('${sid}')) {
        emit({type:'item.completed',item:{type:'agent_message',text:'confirmed resume'}})
        emit({type:'turn.completed'})
      }
    }
  `)
  if (owner==='leader') r.fail('run','hello','-f','demo','--agent','codex')
  else {
    r.init({tasks:[task('api',{tool:'codex'}),task('docs')]})
    r.call('claim','api')
    assert.equal(r.fail('dispatch','api','--wait').failure,'login_required')
  }
  const s=openScreen('node "'+cli+'" --resume demo',110,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  if (owner==='api') {
    await s.see('Needs You 1')
    s.type('m')
  }
  await s.see('/login codex')
  s.type('/login codex\r')
  await s.see('Resume '+owner)
  assert.equal(r.call('status',owner).tasks[0].attempts,1)
  s.type('2')
  await s.see('confirmed resume')
  if (owner==='api') assert.equal(r.call('history').tasks[1].runs.length,0)
  assert.equal(r.call('status',owner).tasks[0].attempts,2)
  s.type('\x04')
  assert.equal(await s.exited,0)
})

test('a Pi-only installation can configure a model without sending auth commands to an older Pi',
  {skip:!typesKeys,timeout:20000},async t=>{
  const r=repo(t)
  r.stub('pi',`
    if (process.argv[2]==='--help') console.log('pi [prompt]')
    else if (process.argv[2]==='--list-models') console.log('provider model\\ndeepseek test-model')
    else require('fs').writeFileSync(process.env.HOME+'/unexpected','prompt')
  `)
  const s=openScreen('node "'+cli+'"',100,24,{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  await s.see('Check installed agents')
  s.type('/login pi\r')
  await s.see('deepseek')
  s.type('\r')
  await s.see('Native auth unavailable')
  s.type('/agents\r')
  await s.see('Per provider')
  s.type('pi\r')
  await s.see('test-model')
  s.type('\r')
  await s.see('Reasoning effort')
  s.type('\r')
  await s.see('~test-model')
  s.type('\x04')
  assert.equal(await s.exited,0)
  assert.ok(!fs.existsSync(r.env.HOME+'/unexpected'))
  assert.deepEqual(r.call('list'),[])
})

test('agy reuses local sign-in without opening OAuth and checks status again after native login and logout',
  {skip:!typesKeys,timeout:25000},async t=>{
  const r=repo(t)
  r.stub('agy',`
    const fs=require('fs'), args=process.argv.slice(2).join(' '), home=process.env.HOME
    fs.appendFileSync(home+'/calls',args+'\\n')
    if (args==='help login') console.error('  --status  Check current authentication status')
    else if (args==='login --status') {
      console.log('private-account-probe')
      if (fs.existsSync(home+'/logged-out')) process.exit(1)
    } else if (!process.stdin.isTTY) process.exit(2)
    else if (args==='logout') fs.writeFileSync(home+'/logged-out','')
    else if (args==='login') fs.unlinkSync(home+'/logged-out')
    else process.exit(2)
  `)
  const s=openScreen('node "'+cli+'" --agent agy --model "Gemini High"',110,24,
    {cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>s.child.kill())
  const actions=()=>fs.readFileSync(r.env.HOME+'/calls','utf8').split('\n').filter(line=>!['help login','login --status',''].includes(line))
  await s.see('Ask Fleet anything')
  s.type('/agents\r')
  await s.see('Current chat · Signed in')
  s.type('\x1b')
  await s.see('Ask Fleet anything')
  s.type('/login agy\r')
  await s.see('agy · Signed in')
  assert.deepEqual(actions(),[])
  s.type('/logout agy\r')
  await s.see('Sign out of agy?')
  s.type('2')
  await s.see('agy · Signed out')
  s.type('/login\r')
  await s.see('Signed out')
  s.type('\r')
  await s.see('agy · Signed in')
  assert.deepEqual(actions(),['logout','login'])
  assert.doesNotMatch(s.raw(),/private-account-probe/)
  s.type('\x04')
  assert.equal(await s.exited,0)
  assert.deepEqual(r.call('list'),[])
})

test('a line that names a chat command runs it, and any other line is a message',()=>{
  const ran:string[]=[]
  const handlers=Object.fromEntries(slashCommands.map(c=>[c.name,(arg:string)=>{ran.push(c.name+':'+arg)}])) as CommandHandlers
  for (const line of ['/rename  Checkout retries ','/Q','/exit','/new fix /tmp\nthen stop']) assert.equal(runCommand(line,handlers),true,line)
  assert.deepEqual(ran,['rename:Checkout retries','quit:','quit:','new:fix /tmp\nthen stop'])
  for (const line of ['/tmp is full','/home/me/notes','say /quit',' /quit','/','/quit2']) assert.equal(runCommand(line,handlers),false,line)
  // A command that takes no argument says so. Sending the line to an agent instead would hide the mistake.
  assert.throws(()=>runCommand('/team now',handlers),/^Error: Use \/team without arguments$/)
  assert.throws(()=>runCommand('/q now',handlers),/^Error: Use \/quit without arguments$/)
  assert.equal(ran.length,4)
  assert.deepEqual(slashCommands.filter(c=>parseCommand('/'+c.name)!.command.unrecalled).map(c=>c.name),['rename','login','logout'])
  // Help and the guide list what completion offers.
  const guide=fs.readFileSync(new URL('../docs/guide.md',import.meta.url),'utf8')
  for (const [i,c] of slashCommands.entries()) {
    assert.ok(commandHelp()[i].startsWith('/'+c.name+' '),c.name)
    assert.match(guide,RegExp('\\| `/'+c.name+'[ `]|, `/'+c.name+'[ `]'),'The guide omits /'+c.name)
  }
})
