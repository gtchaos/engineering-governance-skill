import {attachImages,type DraftImage} from '../store/images.ts'
/** One short-lived native turn per batch of durable events. No timer invokes a model. */
import type {Run,Launched,Fields,Message,Fleet,Tool,Route} from '../types.ts'
import {instructions,cliPrefix} from '../governance/brief.ts'
import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {spawn} from 'node:child_process'
import {commit,need,text,git} from '../governance/git.ts'
import {agentMessages,autoReceipt,validateKey,actor,post,confirm,duplicate,inbox,openGate,ack,report,reserve,settle,permission,waiting,noteStalled} from './protocol.ts'
import {optionalRun,requestIndex,receipt,locked,id,location,read,edit,save,task} from '../store/store.ts'
import {workspaceHead,requireProject} from '../store/workspace.ts'
import {progress} from '../store/view.ts'
import {turnLimit,idleTurns,asked,mayTurn} from '../store/rules.ts'
import {adapters} from '../agents/adapters.ts'
import {checkStart,nativeModels} from '../agents/doctor.ts'
import {attached,exited,identified,resumable,recovery,capabilities,discover,route,invocation,execute,observe,cleanEnv,vendorList} from '../agents/agents.ts'

import {claimSession,SessionBusy} from './session.ts'
import {cli,references} from '../paths.ts'
const workflow=fileURLToPath(new URL('fleet.md',references))

export function choose(repo:string,a:Fields):Route
export function choose(repo:string,a:Fields,draft:true):Route|undefined
export function choose(repo:string,a:Fields,draft=false) {
  const {runDir,list}=location(repo)
  const found=discover()
  const tool=a.agent
  if (!tool || tool==='auto') {
    // Prior turns can inform the ranking, never the executable path.
    const allowed=vendorList(a.vendors)
    const candidates=capabilities(found).filter(c=>c.installed &&
      (!a.transport || c.transports.includes(a.transport)) && (!a.effort || c.effort) &&
      (c.vendor==='backend'?a.provider && a.model:!a.provider || a.provider===c.vendor) &&
      (!allowed.length || allowed.includes(c.vendor==='backend'?vendorList(a.provider)[0]:c.vendor)))
    const prior=list.flatMap(n=>{
      const s=optionalRun(runDir(n))
      if (!s?.leader) return []
      const runs:Run[]=s.leader.runs
      return runs.flatMap(r=>r?.agent && (r.state==='passed'||r.failure)
        ? [{agent:r.agent,state:r.state,failure:r.failure,at:typeof r.startedAt==='string'?r.startedAt:s.updated}] : [])
    }).sort((a,b)=>b.at.localeCompare(a.at))
    const hints=Object.entries(adapters).filter(([,adapter])=>a.model && adapter.modelHint?.test(a.model))
    const routes=candidates.flatMap(c=>{
      const pattern=adapters[c.tool as Tool].modelPattern
      if (a.model && pattern && !pattern.test(a.model)) return []
      if (hints.length && c.vendor!=='backend' && !hints.some(([tool])=>tool===c.tool)) return []
      const history=prior.filter(r=>r.agent.tool===c.tool &&
        (c.vendor!=='backend'||r.agent.provider===a.provider))
      const success=history.find(r=>r.state==='passed')
      const model=a.model??(c.requiresModel?success?.agent.model:undefined)
      if (c.requiresModel && !model) return []
      return [{agent:route({...a,tool:c.tool,model}),failed:!!history[0]?.failure,
        rank:success?prior.indexOf(success):Infinity}]
    })
    need(!a.model || routes.length<=1,'Ambiguous model. Specify --agent TOOL')
    const best=routes.sort((a,b)=>Number(a.failed)-Number(b.failed)||a.rank-b.rank)[0]
    if (!best && candidates.length===1 && !a.model && allowed.includes(candidates[0].vendor)) {
      const only=candidates[0].tool as Tool
      const models=nativeModels(repo,only,found[only])
      if (models.length===1) return route({...a,tool:only,model:models[0].model})
    }
    // A blank dashboard can offer /login and /model before a provider is configured.
    if (!best && draft && !a.provider && !a.model && !a.effort && !a.transport) return
    need(capabilities(found).some(c=>c.installed),
      'No coding agent found. Install Claude Code, Codex or another supported CLI and sign in. fleet doctor shows what Fleet can see.')
    need(best,'No eligible leader. Use fleet discover --models and specify --agent, --model or --provider as required.')
    return best.agent
  }
  need(tool && Object.hasOwn(found,tool),'No direct leader. Check fleet discover or specify --agent and its model.')
  return route({tool,provider:a.provider,model:a.model,effort:a.effort,transport:a.transport})
}

// A retry reads the original receipt even if its CLI disappeared or HEAD advanced.
export function start(repo:string,a:Fields,goal:string) {
  if (a.key===undefined) return {dir:bootstrap(repo,a,goal),duplicate:false}
  validateKey(a.key)
  const {root,home}=location(repo)
  const request=JSON.stringify([root,goal,a.fleet,a.agent??'auto',a.provider,a.model,a.effort,
    a.transport,vendorList(a.vendors).sort(),a.timeout,a.permissions??'auto',a.publish])
  fs.mkdirSync(home,{recursive:true,mode:0o700})
  function lookup() {
    const file=receipt(requestIndex(home),a.key)
    if (!fs.existsSync(file)) return
    const dir=path.join(home,id(fs.readFileSync(file,'utf8')))
    const prior=optionalRun(dir)?.startRequest
    need(prior?.key===a.key,'Launch receipt unavailable. Inspect the original run before retrying')
    need(prior.request===request,'Start key already used for a different request')
    return {dir,duplicate:true}
  }
  const prior=locked(home,lookup,'.starting')
  if (prior) return prior
  const agent=choose(repo,a)
  checkStart(root,agent,a.permissions!=='ask')
  return locked(home,()=>lookup()??{dir:bootstrap(repo,a,goal,agent,{key:a.key,request}),duplicate:false},'.starting')
}

export function bootstrap(repo:string,a:Fields,goal:string,agent=choose(repo,a),startRequest?:{key:string,request:string},images?:DraftImage[]) {
  need(!process.env.FLEET_ROLE,'Agents cannot recursively start leaders')
  const name=id(a.fleet??'run-'+randomUUID().slice(0,8))
  const ws=location(repo,name)
  if (a.publish) requireProject(ws)
  const {root,dir,home}=ws
  need(!dir || path.dirname(dir)===home,'Run already exists in folder history. Choose a new name.')
  need(dir,"Missing fleet directory")
  const vendors=vendorList(a.vendors)
  need(!vendors.length || vendors.includes(agent.vendor),'Leader outside authorized vendors')
  if (!startRequest) checkStart(root,agent,a.permissions!=='ask')
  const leader={id:'leader',agent,goal,runs:[],state:'queued',timeout:a.timeout}
  const state:Fields={name,root,startRequest,vendors,base:workspaceHead(ws),tasks:[],limit:0,audits:[],leader,
    permissions:a.permissions??'auto',autoPublish:a.publish}
  const first=post(state as Fleet,'user','leader',goal,undefined,'objective',{},!!a.multiline)
  fs.mkdirSync(home,{recursive:true,mode:0o700})
  if (!startRequest && !location(repo).list.length) requestIndex(home)
  fs.mkdirSync(dir,{mode:0o700})
  attachImages(dir,first,images)
  if (startRequest) fs.writeFileSync(receipt(requestIndex(home),startRequest.key),name,{flag:'wx',mode:0o600,flush:true})
  save(dir,state)
  return dir
}

export function background(dir:string,cmd:string,...args:string[]) {
  const s=read(dir)
  const child=spawn(process.execPath,[cli,'--repo',s.root,'-f',s.name,cmd,...args],
    {detached:true,stdio:'ignore',env:cleanEnv(),cwd:s.root})
  child.unref()
  return child.pid
}

function latestIdentifiedRun(c:Fields):Run|undefined {
  for (let i=c.runs.length-1; i>=0; i--) {
    const r=c.runs[i]
    if (r.agent && (r.agent.tool!==c.agent.tool || r.agent.vendor!==c.agent.vendor)) break
    if (identified(r)) return r
    if (r.handoff) break
  }
}

/** Returns why a paused/blocked leader cannot be resumed directly by typing in TUI Chat, if any. */
export function leaderBlockReason(row:Fields):string|undefined {
  if (row.task!=='leader') return
  const phase=row.phase??row.state
  if (phase!=='blocked' && row.state!=='stale') return
  if (row.failure==='login_required') return 'Sign in locally · then resume'
  if (row.failure==='quota_exhausted') return 'Quota exhausted · fleet handoff leader'
  if (row.evidence==='mismatch' || row.unexpectedModel) return 'Session conflict · inspect history'
  if (row.gate) return 'Decision pending'
}

export const chatReadOnly=(row:Fields)=>row.interactive || (row.task==='leader' ? !!leaderBlockReason(row) :
  row.task==='review' || row.state==='stale' ||
  ['done','passed','superseded','host_change_required','checking','verification_failed',
    'inspection_required','modified','mismatch','rejected'].includes(row.phase??row.state))

/** Human-only TUI Chat send: settles a stale attempt or unblocks a paused leader unless hard-blocked. */
export function chatSendLeader(dir:string,body:string,{transferId,images}:Fields={}) {
  return edit(dir,s=>{
    need(!process.env.FLEET_ROLE,'Only a user can continue a paused leader')
    const c=s.leader
    need(c,'No managed leader. Use the original host.')
    need(!attached(c),'Session already attached')
    if (transferId!==undefined) need(transferId===(c.runs.findLast((r:Run)=>r.handoff)?.id??null),
      'Leader changed. Reopen the conversation.')
    const last=c.runs.at(-1)
    if (c.state==='running' && last?.owner && exited(last)) {
      observe(c.agent.tool,last)
      last.state='interrupted'
      settle(s,last)
      c.state='blocked'
    }
    if (c.state==='blocked') {
      need(last?.failure!=='login_required','Sign in locally first, then run fleet resume leader.')
      need(last?.failure!=='quota_exhausted','Quota exhausted. Use fleet handoff leader.')
      need(last?.evidence!=='mismatch' && !last?.unexpectedModel,'Session conflict. Inspect fleet history before continuing.')
      need(!c.gate,'Resolve the pending decision first.')
      delete c.userStopped
      delete c.error
      delete c.preflight
      c.state='idle'
    }
    return attachImages(dir,post(s,'user','leader',body,undefined,'message',{},true),images)
  })
}

export function send(dir:string,to:string,body:string,{asking,expected,transferId,replyId,key,required=false,multiline=false,images}:Fields={}) {
  return edit(dir,s=>{
    const from=actor(s)
    const kind=asking?'question':replyId?'reply':'message'
    const target=s.tasks.find(t=>[from,to].includes(t.id))?.id
    if (required) need(['leader','user'].includes(from) && target===to && kind==='message','Require ACK only for worker instructions')
    const prior=duplicate(s,from,key,to,kind,body,target)
    if (prior) {
      need(!!prior.required===required,'Changed acknowledgement requirement')
      need(!asking || prior.attempt===process.env.FLEET_TURN,'Question belongs to an earlier attempt')
      return prior
    }
    if (replyId) {
      const answer=s.mail.find(m=>m.reply===replyId)
      if (answer) {
        need(answer.from===from && answer.body===body,'Question already answered')
        return {...answer,duplicate:true}
      }
      confirm(s.mail.find(m=>m.id===replyId)!,from)
    }
    need(from!==to && (from==='user'||from==='leader'||['user','leader'].includes(to)),'Invalid recipient')
    let attempt=asking?process.env.FLEET_TURN:undefined
    if (to==='leader') {
      need(s.leader,'No managed leader. Use the original host.')
      if (transferId!==undefined) need(transferId===(s.leader.runs.findLast((r:Run)=>r.handoff)?.id??null),
        'Leader changed. Reopen the conversation.')
      need(s.leader.state!=='blocked' && mayTurn(s.leader,[{from,kind}]),'Leader paused or turn budget exhausted. Inspect fleet history.')
    }
    else if (to!=='user') {
      const t=task(s,to)
      need(!attached(t),'Session already attached')
      need(!t.checking && ['running','native','claimed','pending','failed','timed_out','interrupted','no_output','dispatch_failed','dispatching'].includes(t.state),
        'Task has no active inbox')
      attempt=['claimed','dispatching','dispatch_failed'].includes(t.state)?undefined:t.runs.at(-1)?.id
      need(expected===undefined || expected===(attempt??null),'Task attempt changed')
    }
    if (asking) need(!['user','leader'].includes(from),'Only workers can ask')
    return attachImages(dir,post(s,from,to,body,attempt,kind,{key,reply:replyId,required},multiline),images)
  })
}

// The asking command waits for a reply, without keeping a model turn open in Fleet.
export async function ask(dir:string,body:string,{timeout:seconds,human,key,option,approval}:Fields) {
  need(process.env.FLEET_ROLE && process.env.FLEET_ROLE!=='leader','Only workers can ask')
  const question=human?openGate(dir,process.env.FLEET_ROLE,body,{key,option,approval}):send(dir,'leader',body,{asking:true,key})
  const watcher=fs.watch(dir)
  let timer
  try {
    if (!human && !question.duplicate) background(dir,'wake')
    return await new Promise((resolve,reject)=>{
      const check=()=>{
        try {
          const messages=inbox(dir)
          const reply=messages.find(m=>m.reply===question.id)
          if (reply && question.approval && reply.body==='reject') {
            if (!reply.ack) ack(dir,reply.id)
            return reject(Error('Human approval rejected. Stop work.'))
          }
          if (reply) resolve(reply.ack?reply:ack(dir,reply.id))
        } catch(e) {if (!(e instanceof Error)) throw e;reject(e)}
      }
      watcher.on('change',check)
      watcher.on('error',reject)
      timer=setTimeout(()=>reject(Error('Question timed out. Inspect fleet inbox.')),seconds*1000)
      check()
    })
  } finally {clearTimeout(timer);watcher.close()}
}

export function reply(dir:string,question:string,body:string) {
  const s=read(dir)
  const q=s.mail?.find(m=>m.id===question && m.kind==='question')
  need(q,'Unknown question')
  return send(dir,q.from,body,{expected:q.attempt,replyId:question})
}

// Like Orca's short guide: a session that already holds the full brief gets only what changed.
export function leaderPrompt(s:Fleet,batch:Message[],rules:string,briefed=false) {
  const live=!!s.leader.runs.at(-1)?.live
  const events=agentMessages(batch,live || s.base==='')
  if (s.base==='') {
    return [
      'Folder mode. Answer directly. Respect scope and approvals. Use your native tools and local skills.',
      'Fleet teams, worktrees, forks and delivery require a Git repository with a commit and a new Run.',
      'Fleet confirms ordinary user messages on success.',
      events.some(m=>m.action!=='auto')?cliPrefix(s)+' Reply to questions and ack required messages.':'',
      'Incoming events: '+JSON.stringify(events)
    ].filter(Boolean).join('\n')
  }
  const lines=[
    briefed?'Turn one holds the full rules.':rules,
    cliPrefix(s),
    'If a fleet command fails, follow its next step or stop. Never bypass it.',
    live?'Fleet automatically confirms user events without required=true on success. Give one direct answer without a preamble.':'',
    events.some(m=>m.action==='ack')?'After handling, ack ID.':'',
    events.some(m=>m.action==='reply')?'Answer questions with reply ID --message TEXT.':'',
    events.some(m=>m.redelivered)?'Check prior effects before replay.':'',
    !s.ref?'For chat or discussion only, reply directly. Honor authorized explicit user requests to delegate.':''
  ]
  if (!briefed) {
    lines.push(
      'Consult '+workflow+' as needed.',
      'Installed local agents: '+(Object.keys(discover()).join(', ')||'none')+'. Do not run fleet doctor or fleet discover unless needed.',
      'Authorized vendors: '+(s.vendors?.length?s.vendors.join(', '):s.leader.agent.vendor+' (ask before sharing with others)')+'. Prefer independent vendors or record singleVendorReason.',
      !s.ref?'For code, fleet init FILE with name '+s.name+', base '+s.base+' and a dedicated branch. Choose small, standard or complex. Complex requires a design and audit --design before dispatch.':'',
      'Run dispatch TASK for ready CLI work. Forward fleet brief TASK or fleet brief review for native work and verify receipts. Wait for finish TASK, then audit and gate.',
      'Run Fleet commands separately. Never poll, self-approve, merge, or bypass Fleet via Git or gh.',
      s.autoPublish==='merge'?'After gate, pr create on the default base. Fleet owns merge. Leave reviews and discussions to reviewers.':
        s.autoPublish?'After gate, pr create'+(s.autoPublish==='draft'?' --draft only.':'.'):
        'Require a human pr allow grant before pr create. Match draft mode.'
    )
  }
  if (events.some(m=>'failure' in m && m.failure==='quota_exhausted')) lines.push('Preserve work. Hand off only to a pinned alternative.')
  if (s.ref) {
    const summary=progress(s)
    const active=Object.fromEntries(Object.entries(summary).filter(([,value])=>Array.isArray(value) && value.length))
    lines.push('Progress: '+JSON.stringify({nextAction:summary.nextAction,...active}))
    if (summary.login.length) lines.push('Wait for sign-in and user resume. Never request credentials.')
    if (summary.stopped.length || summary.exhausted.length) lines.push('Wait for the user. Never grant --once.')
  }
  return [...lines,'Incoming events: '+JSON.stringify(events)].filter(Boolean).join('\n')
}

// Apply the budget to the current queue while holding the state lock.
export function checkTurnBudget(leader:Fields,pending:Message[]) {
  if (mayTurn(leader,pending)) return true
  leader.state='blocked'
  leader.error='Turn budget exhausted'
  return false
}

// Both transports enter and leave a turn under the store lock. Session startup,
// handoff and process recovery stay with the transport that owns the process.
export function beginLeaderTurn(s:Fleet,run:Run,batch:Message[],rules:string) {
  const leader=s.leader, previous=leader.runs.at(-1)
  reserve(batch,run.id)
  run.asked=asked(batch) || undefined
  leader.state='running'
  delete leader.preflight
  delete leader.error
  delete leader.gate
  // Refresh the full brief after ten turns or a break in session continuity.
  const continued=run.live?previous?.state==='passed' && previous.session===run.session:run.resuming
  const taken=leader.runs.findLastIndex((r:Run)=>r.briefed && r.state==='passed' && r.session===run.session)
  const briefed=!!continued && taken>=0 && leader.runs.length-taken<=10
  run.briefed=!briefed || undefined
  run.mark=leader.actions??0
  leader.runs.push(run)
  return leaderPrompt(s,batch,rules,briefed)
}

export function finishLeaderTurn(s:Fleet,run:Run) {
  const leader=s.leader, stored=leader?.runs.at(-1)
  if (stored?.id!==run.id) {
    if (run.live) return
    throw Error('Leader changed')
  }
  if (run.live && leader.userStopped) {
    run.state='interrupted'
    run.success=false
    run.error='user_stopped'
  }
  if ((run.live || s.base==='') && run.state==='passed') {
    for (const m of s.mail??[]) if (m.turn===run.id && !m.ack && autoReceipt(m)) confirm(m,'leader')
  }
  // Successful work commands count even if the agent later fails in the same turn.
  run.progressed=(leader.actions??0)>(run.mark??0)
  Object.assign(stored,run)
  delete stored.mark
  delete stored.live
  settle(s,stored)
  leader.state=run.state==='passed' && !leader.userStopped?'idle':'blocked'
  leader.error=run.error
  if (run.state==='passed') checkTurnBudget(leader,waiting(s))
  if (run.answer && run.evidence!=='mismatch')
    post(s,'leader','user',report(run.answer).trim().slice(0,4000)||'(empty)',undefined,'message',{},true)
}

// No inferred replay after any observed work. Store a digest, never file contents.
function cleanStart(root:string) {
  if (git(root,'status','--porcelain','--untracked-files=all')) return
  return createHash('sha256').update(commit(root,'HEAD')).update(git(root,'branch','--show-current'))
    .update(git(root,'for-each-ref','--format=%(refname) %(objectname)')).digest('hex')
}

export async function wake(dir:string,resume?:Fields,transfer=false) {
  if (resume) {
    const s=read(dir)
    need(!process.env.FLEET_ROLE && s.leader && !resume['verify-only'],'Only a user can resume a managed leader')
    resume={...resume,attempt:resume.attempt??s.leader.runs.at(-1)?.id}
    if (!transfer) checkStart(s.root,s.leader.agent,s.permissions!=='ask')
  }
  const result=()=>{
    const s=read(dir), c=s.leader
    const summary=progress(s)
    return {fleet:s.name,state:c.state==='idle' && summary.nextAction.endsWith('_required')?summary.nextAction:c.state,progress:summary,error:c.error,turns:c.runs.length,remaining:Math.max(0,turnLimit(c)-idleTurns(c)),lastTurn:c.runs.at(-1)?.state,answer:c.runs.at(-1)?.answer}
  }
  let replacement=transfer && resume?route({...resume,tool:resume.agent}):undefined
  if (replacement) {
    const s=read(dir)
    need(!s.vendors?.length || s.vendors.includes(replacement.vendor),'Leader outside authorized vendors')
    checkStart(s.root,replacement,s.permissions!=='ask')
  }
  const rules=instructions('Leader')
  for (;;) {
    const turn=edit(dir,s=>{
      const c=s.leader
      need(c,'No managed leader')
      if (attached(c)) {
        need(!resume,'Session already attached')
        return
      }
      const last=c.runs.at(-1)
      let retryStart=false
      let retryHandoff:Message[]|undefined
      const retryWake=resume && !replacement && c.preflight===last?.id && last?.state==='passed'
      if (resume) {
        const policy=recovery(last??{},c.userStopped)
        const exhausted=idleTurns(c)>=turnLimit(c)
        need(last && ['blocked','idle'].includes(c.state) &&
          (!resume.session || last.session===resume.session) && (!resume.attempt || last.id===resume.attempt),
          'No matching interrupted leader session')
        need(exhausted===!!resume.once,exhausted?'Turn budget exhausted. Authorize --once':'Leader still has turns')
        if (replacement) {
          need(c.state==='blocked' && last.failure!=='login_required','Sign in and resume, or wait for a blocked leader')
          need(replacement.vendor!==c.agent.vendor || !policy.canResume,'Resume the existing session or select another vendor')
          need(policy.pause==='quota_exhausted'||text(resume.reason),'Resume first or supply --reason for a human override')
        } else {
          retryStart=!!(policy.rejectedBeforeStart && c.runs.length===1 &&
            last.startDigest && last.startDigest===cleanStart(s.root) &&
            !s.ref && !s.tasks.length && s.mail.length===1 && s.mail[0].kind==='objective' &&
            !s.mail[0].ack && s.mail[0].turn===last.id)
          // Only the first, rejected launch of this handoff may repeat its own context.
          if (policy.rejectedBeforeStart && last.handoff && last.startDigest &&
              last.startDigest===cleanStart(s.root)) {
            const claimed=s.mail.filter(m=>m.turn===last.id)
            const event=claimed.find(m=>m.id===last.handoff && m.kind==='handoff')
            if (event && !claimed.some(m=>m.ack) && !s.mail.slice(s.mail.indexOf(event)).some(m=>m.from==='leader'))
              retryHandoff=[event,...claimed.filter(m=>m!==event)]
          }
          need(retryWake || retryHandoff || retryStart || ((['failed','interrupted','timed_out'].includes(last.state??'')||exhausted && last.state==='passed') &&
            policy.canResume),'No matching interrupted leader session. Inspect history before retrying.')
        }
        if (exhausted) c.turnLimit=idleTurns(c)+1
      } else if (c.state==='running'||c.state==='blocked') return
      noteStalled(s)
      const pending=waiting(s)
      if (retryWake) need(pending.length,'No pending events to resume')
      if (!resume && !pending.length) return
      if (!checkTurnBudget(c,pending)) return
      try {
        const prior=replacement||retryStart||retryHandoff?undefined:
          resume || !last || resumable(last) || last.evidence==='mismatch' || last.unexpectedModel ? last : latestIdentifiedRun(c)
        const run:Launched={...invocation(replacement??c.agent,prior,false,s.permissions!=='ask',s.base===''),id:randomUUID(),owner:process.pid,startedAt:new Date().toISOString(),
          state:'running',log:path.join(dir,randomUUID()+'.log')}
        if (s.base && (!last || replacement)) run.startDigest=cleanStart(s.root)
        const writer=claimSession(dir,'leader',run.agent!,run.session,{fresh:!run.resuming})
        delete c.userStopped
        const batch=retryHandoff??pending.slice(0,resume && !retryWake?7:8)
        if (retryHandoff) {
          for (const m of batch) (m.previousTurns??=[]).push(last.id)
        } else if (retryStart) {
          batch.unshift(post(s,'user','leader',c.goal,last.id,'objective',{},true))
        } else if (resume && replacement) {
          batch.unshift(post(s,'user','leader','Continue the existing objective. Inspect status, history, gates and diffs. Preserve worker sessions and reconcile uncertain effects before acting.',
            last.id,'handoff',{goal:c.goal,fromVendor:c.agent.vendor,toVendor:replacement.vendor,reason:resume.reason??last.failure,summary:resume.summary}))
          run.handoff=batch[0].id
          c.agent=replacement
          delete s.publication
        } else if (resume && !retryWake) batch.unshift(post(s,'user','leader',
          'Continue the interrupted plan. Inspect history and the actual diff before acting. Never repeat uncertain effects.',last.id,'resume'))
        return {run,c,s,writer,input:beginLeaderTurn(s,run,batch,rules)}
      } catch(e) {
        if (resume || !(e instanceof Error)) throw e
        // The warm host will consume the pending mail through its normal pump.
        if (e instanceof SessionBusy && e.local) return
        c.state='blocked'
        c.error=e.message
        if (last?.state==='passed' && c.runs.at(-1)===last && identified(last)) {
          c.preflight=last.id
          c.error+='. Restore the original CLI and run fleet resume leader.'
        }
      }
    })
    if (!turn) return result()
    const {s,c,run,input}=turn
    try {
      Object.assign(run,await execute([...run.argv,input],s.root,run.log,c.timeout,
        (pid,guard)=>{turn.writer?.track(pid);edit(dir,state=>{Object.assign(state.leader.runs.at(-1),{pid,guard})})},
        {...cleanEnv(),FLEET_ROLE:'leader',FLEET_TURN:run.id,FLEET_NAME:s.name},run.acp,
        (request,signal,pause)=>permission(dir,'leader',run.id,request,signal,pause)))
      const answer=observe(c.agent.tool,run)
      const {pause}=recovery(run)
      need(pause!=='login_required','Sign in locally, then run fleet resume leader if the session or initial rejection is confirmed')
      need(pause!=='quota_exhausted','Quota exhausted. Hand off the leader to another authorized vendor.')
      need(run.state==='passed' && run.success!==false && identified(run),run.error || (run.state==='timed_out'?'Leader turn timed out':'Leader failed or session identity unconfirmed'))
      if (typeof answer==='string') run.answer=answer.slice(-8000)
    } catch(e) {if (!(e instanceof Error)) throw e
      if (!['timed_out','interrupted'].includes(run.state??'')) run.state='failed'
      run.error=e.message
    }
    finally {turn.writer?.release()}
    edit(dir,state=>finishLeaderTurn(state,run))
    replacement=undefined
    resume=undefined
  }
}
