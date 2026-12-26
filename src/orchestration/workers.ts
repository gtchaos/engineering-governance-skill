import {requirePlan} from '../store/workspace.ts'
import type {Fields,Route,Phase,Run,Launched,Task,Fleet} from '../types.ts'
import {claimSession} from './session.ts'
import {instructions,nativeBrief,cliPrefix} from '../governance/brief.ts'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {runChecks} from '../governance/audit.ts'
import {git,gitResult,commit,ancestor,need,text,snapshot,claimed,safeWorkspace,historyProtected,integrate} from '../governance/git.ts'
import {needsDesign,independent,runLimit,strikes,turnLimit,idleTurns,slots,blockers} from '../store/rules.ts'
import {task,edit,read} from '../store/store.ts'
import {agentMessages,report as tidy,post,reserve,settle,owedMail,failedDispatch,transferMail,guidance,confirm,permission} from './protocol.ts'
import {attached,alive,exited,supervised,identified,originalHost,recovery,invocation,execute,observe,route} from '../agents/agents.ts'

export function ready(s:Fleet,name:string) {
  need(!needsDesign(s),'Design review required. Run fleet audit --design')
  const t=task(s,name)
  need(!attached(t),'Session already attached')
  need(!t.checking,'Checks in progress')
  need(!t.rejected,'Human approval rejected')
  need(!t.gate,'Human input required. Check fleet gates')
  return t
}

function checkout(s:Fleet,t:Task,base:string,suffix='') {
  safeWorkspace(s)
  const name=t.id+suffix
  const branch='fleet/'+s.name+'/'+name, worktree=path.join(s.workspace,name)
  need(!fs.lstatSync(worktree,{throwIfNoEntry:false}),'Worktree collision')
  git(s.root,'worktree','add','-b',branch,worktree,base)
  return Object.assign(t,{base,branch,worktree})
}
export function available(s:Fleet) {
  requirePlan(s)
  need(s.audits.at(-1)?.state!=='running','Audit in progress')
}
// Runs inside the caller's transaction, after the caller's own checks, so a refused command reserves nothing.
export function reserveWorktree(s:Fleet,t:Task) {
  const head=commit(s.root,s.ref)
  need(t.state==='pending' && slots(s)>0,'Already claimed or concurrency limit reached')
  need(ancestor(s.root,s.base,head) && !blockers(s,t,head).length,'Dependencies not integrated')
  need(!originalHost(s,t.agent),'Confirm a native handoff before claiming')
  checkout(s,t,head,t.failedChecks?'-'+randomUUID().slice(0,8):'')
  t.state='claimed'
}
export function claim(dir:string,name:string) {
  return edit(dir,s=>{
    available(s)
    const t=ready(s,name)
    reserveWorktree(s,t)
    const rules=t.agent.tool==='native' && instructions('Worker')
    return rules?{...t,brief:nativeBrief(s,t,rules)}:t
  })
}

function nativeSettings(run:Run,a:Fields) {
  if (a.tokens!==undefined) {
    const n=Number(a.tokens)
    need(/^\d+$/.test(a.tokens) && Number.isSafeInteger(n),'Invalid token count')
    run.tokens=n
  }
  for (const [k,v] of [['actual',a.model],['actualEffort',a.effort]] as const) {
    if (v!==undefined) {need(text(v),'Invalid host settings');run[k]=v}
  }
}
export function bind(dir:string,name:string,a:Fields) {
  return edit(dir,s=>{
    const t=ready(s,name)
    need(t.agent.tool==='native' && ['claimed','native','verification_failed'].includes(t.state) && text(a.session),'Bind an assigned native reference')
    need(a.brief===nativeBrief(s,t).id,'Require the native worker receipt from fleet brief TASK')
    if (t.state==='claimed') {
      need(strikes(t)<runLimit(t),'Task budget exhausted')
      t.runs.push({id:randomUUID(),session:a.session,evidence:'host',agent:t.agent})
    }
    const run=t.runs.at(-1)!
    need(run.session===a.session,'Native reference changed')
    for (const id of a.ack??[]) {
      const m=s.mail?.find(m=>m.id===id && m.to===name && m.kind==='message')
      need(m && (!m.turn || m.turn===run.id),'Message outside this assignment')
      m.turn=run.id
      confirm(m,name)
    }
    run.brief=a.brief
    nativeSettings(run,a)
    if (t.state!=='verification_failed') t.state='native'
    return run
  })
}

function selected(t:Task,a:Fields) {
  const run=t.runs.at(-1)
  need(run && (!a.attempt || a.attempt===run.id),'Attempt changed. Refresh first')
  if (a.session) {
    const current={...run}
    if (t.state==='running' && current.log) observe(t.agent.tool,current)
    need(current.evidence!=='mismatch' && a.session===current.session,'Session changed. Refresh first')
  }
  return run
}
function collect(t:Task,run:Run,state:Phase,s:Fleet) {
  const answer=observe(t.agent.tool,run)
  if (t.userStopped) {state='interrupted';run.userStopped=true}
  else if (run.evidence==='mismatch') state='mismatch'
  else if (state==='passed' && run.incomplete) {
    state=identified(run)?'interrupted':'inspection_required'
    run.error='Missing completion event. Inspect the diff and resume.'
  }
  else if (state==='passed' && (run.failure || run.success===false)) state='failed'
  if (state==='passed' && !identified(run)) {
    state='inspection_required'
    run.error='Worker session identity unconfirmed. Inspect the diff before handoff.'
  }
  try {
    const {tree,head,dirty,report}=snapshot(t)
    Object.assign(run,{tree,head,dirty})
    if (run.failure) run.changed=report.changed_paths.slice(0,32)
    if (t.type==='verify') {
      if (dirty || head!==t.base || tree!==run.before) state='modified'
    } else if (run.verifyOnly && tree!==run.before) state='modified'
    else if (state==='passed' && (!report.changed_paths.length || (!run.verifyOnly && tree===run.before))) state='no_output'
  } catch(e) {if (!(e instanceof Error)) throw e;state=run.verifyOnly?'modified':'inspection_required';run.error=e.message}
  const owed=state==='passed'?owedMail(s,t.id,run.id):undefined
  if (owed) {
    state='failed'
    run.error=owed
  }
  t.state=run.state=state
  const policy=recovery(run,t.userStopped)
  if (run.failure==='login_required') run.error=(policy.canResume || policy.rejectedBeforeStart) && ['failed','interrupted','timed_out'].includes(state)?'Sign in locally, then run fleet resume '+t.id:'Sign in locally and inspect the retained checkout and session evidence.'
  if (run.failure==='quota_exhausted') run.error='Quota exhausted. Hand off the saved work to an authorized route.'
  const report=!run.unexpectedModel && !run.failure && typeof answer==='string'?tidy(answer).slice(-2000):''
  settle(s,run)
  return report
}

function recovered(t:Fields,run:Run) {
  const name=t.id, leader=name==='leader'
  const {canResume}=recovery(run,t.userStopped)
  const once=(leader?idleTurns(t)>=turnLimit(t):strikes(t)>=runLimit(t))?' --once':''
  const check=leader?'fleet status leader':'fleet diff '+name
  const next=t.gate || t.rejected?'Inspect fleet gates before continuing.':
    run.failure==='quota_exhausted'?'Inspect '+check+' and use fleet handoff '+name+' --help to choose an authorized route.':
    canResume && run.state==='interrupted'?'Inspect '+check+', then run fleet resume '+name+' --attempt '+run.id+once:
    'Inspect '+check+' and fleet history. Automatic resume is unsafe.'
  return {task:name,state:t.state,attempt:run.id,session:run.session,failure:run.failure,
    next:(run.failure==='login_required'?'Sign in locally first. ':'')+next}
}

export function control(dir:string,name:string,a:Fields,command:string) {
  return edit(dir,s=>{
    if (name==='leader') {
      const c=s.leader
      need(c?.state==='running','No active leader. Inspect fleet status leader before fleet resume leader.')
      const run=selected(c,a)
      if (command==='stop' && supervised(run)) {
        fs.writeFileSync(run.log+'.stop','',{flag:'wx',mode:0o600})
        c.userStopped=true
        return 'Leader stop requested. Workers are independent.'
      }
      // Nothing is left to signal, so a stop settles the attempt itself. It stays a user stop.
      if (command==='stop') c.userStopped=true
      need(exited(run),'Leader or process group still active')
      observe(c.agent.tool,run)
      run.state='interrupted'
      settle(s,run)
      if (fs.existsSync(run.log+'.stop')) c.userStopped=true
      const policy=recovery(run,c.userStopped)
      c.state='blocked'
      c.error=policy.pause??(policy.canResume?'Interrupted. Resume leader manually.':'Interrupted without confirmed session')
      return recovered(c,run)
    }
    if (name==='review' && command==='recover') {
      const audit=s.audits.at(-1)
      need(!a.attempt || a.attempt===(audit?.run?.id??audit?.id),'Attempt changed. Refresh first')
      need(audit?.state==='running' && exited(audit),'Review still active or already finished')
      audit.state='fail'
      audit.error='Audit interrupted. Inspect retained worktrees before retrying.'
      return {state:audit.state,error:audit.error,next:'Inspect fleet history and retained worktrees before fleet audit.'}
    }
    const t=task(s,name)
    if (command==='recover' && t.checking) {
      if (a.attempt) selected(t,a)
      need(exited(t.checking),'Checks still active')
      delete t.checking
      return {state:t.state,next:(t.checkCount??0)>=4?'Check budget exhausted. Inspect fleet history.':
        'Inspect fleet status '+name+' and the evidence before retrying fleet finish '+name+'.'}
    }
    if (command==='recover' && t.dispatch) {
      need(!a.attempt || a.attempt===t.dispatch.id,'Attempt changed. Refresh first')
      need(!alive(t.dispatch.pid,t.dispatch.startedAt),'Dispatch still active')
      return {...failedDispatch(t,'Dispatcher exited before startup'),
        next:strikes(t)>=runLimit(t)?'Task budget exhausted. Inspect fleet history.':
          'Inspect fleet status '+name+' and the CLI before fleet dispatch '+name+'.'}
    }
    const run=selected(t,a)
    need(t.state==='running' && run.log,'No running CLI. Inspect fleet status '+name+' or use the original native host.')
    if (command==='stop' && supervised(run)) {
      fs.writeFileSync(run.log+'.stop','',{flag:'wx',mode:0o600})
      t.userStopped=true
      return 'Stop requested for '+name
    }
    if (command==='stop') t.userStopped=true
    need(exited(run),'Confirm the controller and worker group have exited')
    collect(t,run,'interrupted',s)
    return recovered(t,run)
  })
}

function authorizeAttempt(t:Task,a:Fields) {
  if (t.userStopped) need(!process.env.FLEET_ROLE,'Stopped by user. Wait for a manual resume or handoff')
  if (strikes(t)>=runLimit(t)) {
    need(a.once && !process.env.FLEET_ROLE,'Task budget exhausted. A user may authorize --once')
    t.runLimit=strikes(t)+1
  }
  delete t.userStopped
}

export async function launch(dir:string,name:string,a:Fields,command:string) {
  const {run,t,prompt,fleet,writer}=edit(dir,s=>{
    available(s)
    const t=ready(s,name)
    if (a.dispatch) need(t.dispatch && t.dispatch.id===a.dispatch && t.dispatch.pid===process.pid,'Stale dispatcher')
    need(t.agent.tool!=='native','Use the original native host')
    authorizeAttempt(t,a)
    const resume=command==='resume'
    const last=resume?selected(t,a):undefined
    let retryStart=false
    if (last) {
      const policy=recovery(last)
      need(policy.pause!=='quota_exhausted','Quota exhausted. Hand off the saved work')
      need(last.failure!=='login_required' || !process.env.FLEET_ROLE,'User must sign in locally and resume this task')
      need(['failed','timed_out','interrupted','no_output'].includes(t.state),'Task is not resumable')
      retryStart=policy.rejectedBeforeStart && t.runs.length===1 && last.before===last.tree &&
        last.head===t.base && !last.dirty && !s.mail.some(m=>m.turn===last.id || m.from===t.id && m.kind!=='worker_done')
      need(policy.canResume || retryStart,'Missing or mismatched session evidence')
    } else {
      if (!a.dispatch && t.state==='pending') {
        need(t.type==='verify' || !a['verify-only'],'Verification requires a recorded attempt')
        reserveWorktree(s,t)
      }
      need(a.dispatch?t.state==='dispatching':['claimed','dispatch_failed'].includes(t.state),'Claim a new assignment first')
    }
    const {tree,head,dirty}=snapshot(t)
    if (last) need(tree===last.tree && head===last.head,'Interrupted work changed. Inspect before handoff')
    else if (t.transfer) need(tree===t.transfer.tree && head===t.base,'Handoff snapshot changed')
    else need(!dirty && head===t.base,'Unexpected changes before launch')
    const verifyOnly=!!(t.type==='verify' || a['verify-only'] || last?.verifyOnly)
    need(t.type==='verify' || !verifyOnly || resume || (t.transfer && tree!==git(s.root,'rev-parse',t.base+'^{tree}').trim()),'Verification requires a recorded attempt')
    const run:Launched={...invocation(t.agent,retryStart?undefined:last,false,s.permissions!=='ask'),agent:t.agent,id:a.dispatch??randomUUID(),owner:process.pid,startedAt:new Date().toISOString(),
      log:path.join(dir,randomUUID()+'.log'),state:'running',before:tree,verifyOnly}
    if (resume) transferMail(s,t)
    const messages=(s.mail??[]).filter(m=>m.to===t.id && (!m.attempt || m.attempt===last?.id) && !m.turn && !m.ack)
    reserve(messages,run.id)
    const prompt=[instructions('Worker'),
      JSON.stringify({goal:t.goal,paths:t.paths,contracts:t.contracts.length?t.contracts:undefined,...guidance(s,t)}),
      cliPrefix(s),
      'Before finish, inbox --take. Check redeliveries. Use ack ID after handling. Stop on timeout.',
      s.leader?'Use ask for decisions, send leader --note for milestones.':'Use ask --human for decisions.',
      messages.length?'Messages: '+JSON.stringify(agentMessages(messages)):'',
      t.transfer?.summary,verifyOnly?'Verify only. No edits.':''].filter(Boolean).join('\n')
    delete t.dispatch
    delete t.dispatchError
    delete t.dispatchFailures
    t.runs.push(run)
    t.state='running'
    const writer=claimSession(dir,name,t.agent,run.session,{fresh:!run.resuming})
    return {run,t:claimed(t),prompt,fleet:s.name,writer}
  })
  let result
  try {
    result=await execute([...run.argv,prompt],t.worktree,run.log,a.timeout,(pid,guard)=>{
      writer?.track(pid)
      edit(dir,s=>{Object.assign(selected(task(s,name),{attempt:run.id}),{pid,guard})})
    },{...process.env,FLEET_ROLE:name,FLEET_TURN:run.id,FLEET_NAME:fleet},run.acp,
      (request,signal,pause)=>permission(dir,name,run.id,request,signal,pause))
  } catch(e) {if (!(e instanceof Error)) throw e; result={state:'failed' as const,error:e.message} }
  finally {writer?.release()}
  return edit(dir,s=>{
    const current=task(s,name)
    const receipt=selected(current,{attempt:run.id})
    Object.assign(receipt,result)
    const report=collect(current,receipt,result.state,s)
    // A stop is a local receipt, never a completion for this or a later wake.
    if (current.userStopped) return {...receipt,userStopped:true}
    post(s,name,s.leader?'leader':'user',receipt.state+' '+report,receipt.id,'worker_done',
      {outcome:receipt.state==='passed'?'succeeded':'failed',phase:receipt.state,failure:receipt.failure},true)
    return receipt
  })
}

function changeReviewer(s:Fleet,agent:Route,summary:string) {
  need(!process.env.FLEET_ROLE || s.audits.at(-1)?.run?.failure!=='login_required','Wait for reviewer sign-in')
  need(!isDeepStrictEqual(agent,s.reviewer),'Reviewer unchanged')
  if (s.cross) need(agent.tool!=='native' && independent(s.tasks,agent),
    'Keep an independent CLI reviewer across vendors')
  ;(s.reviewerChanges??=[]).push({previous:s.reviewer,summary,at:new Date().toISOString()})
  s.reviewer=agent
  const audit=s.audits.at(-1)
  if (audit) audit.state='superseded'
  delete s.owner
  delete s.publication
  return agent
}

// Carry tracked and non-ignored changes into a new checkout. Never reuse private files.
export function handoff(dir:string,name:string,a:Fields) {
  return edit(dir,s=>{
    available(s)
    need(text(a.summary) && a.summary.length<=2000,'Supply a handoff summary')
    const t=name==='review'?undefined:ready(s,name)
    const agent=JSON.parse(JSON.stringify(route(a)))
    const old=t?.agent??s.reviewer
    const foreign=originalHost(s,old)
    const confirmHost=foreign && agent.tool==='native' && !process.env.FLEET_ROLE &&
      agent.vendor===s.leader.agent?.vendor && !agent.model && !agent.effort
    need(confirmHost || s.routes.some(r=>isDeepStrictEqual(r,agent)),'Route not authorized in plan')
    need(!originalHost(s,agent),'Wrong native host')
    if (foreign) need(!process.env.FLEET_ROLE,'Only a user can transfer an original native assignment')
    if (a.session || a.attempt) {
      need(t && !['claimed','dispatch_failed'].includes(t.state),'No current worker attempt')
      selected(t,a)
    }
    if (!t) return changeReviewer(s,agent,a.summary)
    if (foreign && !t.runs.length && ['pending','claimed'].includes(t.state)) {
      t.agent=agent
      need(!s.cross || independent(s.tasks,s.reviewer),'Keep vendor diversity')
      t.hostChange={from:old.vendor,to:agent.vendor,summary:a.summary}
      return {agent,state:t.state}
    }
    const last=t.runs.at(-1)
    const stopped=['failed','interrupted','no_output','timed_out'].includes(t.state)
    need(stopped || ['modified','dispatch_failed','mismatch','inspection_required','native','claimed'].includes(t.state) || (foreign && t.state==='verification_failed'),
      'Require a stopped assignment')
    authorizeAttempt(t,a)
    if (t.state==='native' || (foreign && t.state==='verification_failed')) need(a['native-stopped'] && a.session===selected(t,a).session,'Confirm the native session stopped')
    const unavailable=last && !['claimed','dispatch_failed'].includes(t.state) && (last.failure==='login_required' || recovery(last).pause==='quota_exhausted')
    if (unavailable && last.failure==='login_required')
      need(!process.env.FLEET_ROLE && text(a.reason),'Sign in and resume. Only a human can override with --reason')
    if (stopped && last && identified(last) && !last.resuming && !unavailable)
      need(!process.env.FLEET_ROLE && text(a.reason),'Try fleet resume first or record a human override with --reason')
    const tree=t.state==='modified'?last!.before:snapshot(t).tree
    need(tree,'Missing checkout snapshot. Inspect before handoff')
    if (unavailable) need(tree===(t.state==='modified'?last.before:last.tree) && (agent.vendor!==t.agent.vendor ||
      (last.failure==='quota_exhausted' && agent.model!==t.agent.model) || agent.tool!==t.agent.tool),
      'Access handoff requires unchanged progress and a different route')
    if (t.state==='modified') git(s.root,'cat-file','-e',tree+'^{tree}')
    need(agent.vendor!==t.agent.vendor || agent.tool!==t.agent.tool || agent.model!==t.agent.model || agent.effort!==t.agent.effort || t.state!=='claimed','No change to assignment')
    need((t.retained?.length??0)<3,'Handoff limit reached')
    t.agent=agent
    if (a.reviewer) {
      const matches=s.routes.filter(r=>r.tool===a.reviewer)
      need(matches.length && matches.every(r=>isDeepStrictEqual(r,matches[0])),'Select one pinned reviewer route')
      changeReviewer(s,matches[0],a.summary)
    }
    need(!s.cross || independent(s.tasks,s.reviewer),
      'Keep vendor diversity. Swap to a pinned CLI with --reviewer TOOL')
    delete t.dispatchError
    const rules=agent.tool==='native' && instructions('Worker')
    transferMail(s,t)
    const {worktree:previous,base}=claimed(t)
    const moved=checkout(s,t,base,'-'+randomUUID().slice(0,8))
    git(moved.worktree,'read-tree','-m','-u',base,tree)
    ;(t.retained??=[]).push(previous)
    Object.assign(t,{state:'claimed',agent,transfer:{tree,summary:a.summary,reason:unavailable?last.failure:a.reason,from:last?.id}})
    return {previous,worktree:moved.worktree,brief:rules?nativeBrief(s,t,rules):undefined}
  })
}

export async function finish(dir:string,name:string,a:Fields) {
  const result=edit(dir,s=>{
    available(s)
    const t=claimed(ready(s,name)), run=selected(t,a)
    const retry=t.state==='verification_failed' && t.type==='verify'
    if (t.agent.tool==='native') {
      need((retry || t.state==='native') && a.session===run.session,'Require the bound host reference')
      need(run.brief===nativeBrief(s,t).id,'Refresh the native brief and bind the same session before finishing')
      nativeSettings(run,a)
    } else need((retry || t.state==='passed') && run.code===0 && identified(run),'Require a successful CLI attempt')
    let {tree,head,dirty,report}=snapshot(t)
    need(!s.mail?.some(m=>m.to===name && m.required && !m.ack),'Unacknowledged task instruction')
    // Commit exactly what the worker left, so no agent runs Git for it. A native worker commits its own work.
    if (dirty && t.type!=='verify' && t.agent.tool!=='native' && run.dirty && tree===run.tree && head===run.head && report.changed_paths.length) {
      // Seal the recorded tree itself. A commit hook could rewrite files or stall under the write lock,
      // and the pinned checks, not hooks, are what govern this change.
      const made=gitResult(t.worktree,['commit-tree',run.tree,'-p',run.head,'-m',(name+': '+t.goal).replace(/\s+/g,' ').slice(0,72)])
      need(!made.status,'Cannot commit the worker output. Set git user.name and user.email, or commit the scoped change in '+t.worktree)
      git(t.worktree,'update-ref','refs/heads/'+t.branch,made.stdout.toString().trim(),run.head)
      git(t.worktree,'reset','-q')
      ;({tree,head,dirty,report}=snapshot(t))
    }
    if (t.type==='verify') {
      need(!dirty && head===t.base && !report.changed_paths.length,'Verification must leave the checkout unchanged')
      need(!t.checking && (t.checkCount??0)<4,'Verification busy or budget exhausted')
      t.checkCount=(t.checkCount??0)+1
      t.checking={id:randomUUID(),owner:process.pid,startedAt:new Date().toISOString(),commit:head,attempt:run.id,checks:[]}
      return {s,record:t.checking}
    }
    historyProtected(s.root,t.base,head,t.paths)
    need(!dirty && report.changed_paths.length && report.tracked_diff_check_passed,'Commit a clean, non-empty scoped change first')
    if (t.agent.tool!=='native') {
      const origin=run.dirty?git(t.worktree,'show','-s','--format=%P',head).trim():head
      need(tree===run.tree && origin===run.head,'Commit differs from worker output')
    }
    Object.assign(t,{commit:head,state:'done',changed:report.changed_paths,protected:report.protected_paths})
    const merged=integrate(s.root,s.ref,head,name)
    return {branch:t.branch,commit:head,protected:t.protected,integrated:merged.integrated,head:merged.head,
      ...(merged.integrated?{}:{reason:merged.reason,next:'Merge '+t.branch+' into the integration branch with Git and resolve the conflict. Then continue.'})}
  })
  if (!result.s) return result
  const {s,record}=result
  try {
    await runChecks(dir,s,record,(argv,cwd,log)=>execute(argv,cwd,log,a.timeout,(pid,guard)=>{
      edit(dir,current=>{
        const checking=task(current,name).checking
        need(checking?.id===record.id,'Verification changed')
        Object.assign(checking,{pid,guard})
      })
    },{...process.env,FLEET_ROLE:'review',FLEET_NAME:s.name,FLEET_TURN:record.id}))
    record.state='pass'
  } catch(e) {if (!(e instanceof Error)) throw e;record.state='fail';record.error=e.message}
  const receipt=edit(dir,current=>{
    const t=task(current,name)
    need(t.checking?.id===record.id,'Verification changed')
    delete t.checking
    t.verification=record
    try {
      ready(current,name)
      const after=snapshot(t)
      need(!after.dirty && after.head===t.base,'Verification checkout changed')
      need(!current.mail?.some(m=>m.to===name && m.required && !m.ack),'Unacknowledged instruction')
    } catch(e) {if (!(e instanceof Error)) throw e;record.state='fail';record.error=e.message}
    if (record.state==='pass') Object.assign(t,{commit:t.base,state:'done',changed:[],protected:[]})
    else t.state='verification_failed'
    return record
  })
  need(receipt.state==='pass',receipt.error??'Verification failed')
  return receipt
}
/** Remove an integrated task's worktree, and the worktrees its earlier handoffs and repairs left behind.
 *  A retained worktree with uncommitted or ignored files stays unless a user passes --retained. */
export function cleanup(dir:string,name:string,a:Fields={}) {
  need(!a.retained || !process.env.FLEET_ROLE,'Only a user can discard retained worktrees')
  return edit(dir,s=>{
    const t=task(s,name)
    need(t.state==='done' && !!t.commit && ancestor(s.root,t.commit,commit(s.root,s.ref)),'Integrate first')
    need(!attached(t),'Session already attached')
    need(!t.cleaned || t.retained?.length,'Already cleaned')
    const removed:string[]=[], kept:string[]=[]
    if (!t.cleaned) {
      const {worktree}=claimed(t)
      need(snapshot(t).head===t.commit && !git(worktree,'status','--porcelain','--ignored','-z'),'Preserve dirty or ignored files')
      git(s.root,'worktree','remove',worktree)
      t.cleaned=true
      removed.push(worktree)
    }
    for (const old of t.retained??[]) {
      if (!fs.existsSync(old)) continue
      const status=gitResult(old,['status','--porcelain','--ignored','-z']), clean=status.status===0 && !status.stdout.length
      if (clean || a.retained) {
        git(s.root,'worktree','remove',...(clean?[]:['--force']),old)
        removed.push(old)
      } else kept.push(old)
    }
    if (kept.length) t.retained=kept
    else delete t.retained
    return {removed,kept,next:kept.length?'These hold uncommitted or ignored files from an earlier attempt. A user can discard them with fleet cleanup '+name+' --retained':undefined}
  })
}
export function diff(dir:string,name:string) {
  const s=read(dir)
  const t=task(s,name)
  need(t.worktree && t.base && !t.cleaned,'No active worktree')
  const other=git(t.worktree,'ls-files','--others','--exclude-standard')
  return git(t.worktree,'diff','--no-color','--no-ext-diff','--no-textconv',t.base,'--')+
    (other?'\nUntracked files:\n'+other:'')
}
