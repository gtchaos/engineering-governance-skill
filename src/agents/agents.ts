import type {Fleet,Phase,Fields,Route,Tool,AcpOptions,Run,Supervision} from '../types.ts'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {need,text} from '../governance/git.ts'

import {adapters} from './adapters.ts'
import {converse} from './acp.ts'
import {cleanEnv,turnEnv} from './stream.ts'
import {guard} from './guard.ts'
export {cleanEnv,turnEnv}
export {piArgs} from './pi.ts'

const tools:string[]=Object.keys(adapters)
const aliases = new Map(Object.entries({'openai-codex':'openai','google-vertex':'google',
  'google-gemini-cli':'google',glm:'zhipuai',zai:'zhipuai',kimi:'moonshotai','kimi-coding':'moonshotai'}))
const token = /^[a-z0-9][a-z0-9_.-]{0,80}$/
export function vendorList(value?:string) {
  if (value===undefined) return []
  const ids=value.split(',').map(v=>v.trim().toLowerCase())
  need(ids.every(v=>token.test(v)),'Use comma-separated vendor IDs')
  return [...new Set(ids.map(v=>aliases.get(v)??(tools.includes(v)?adapters[v as Tool].vendor:null)??v))]
}

export function discover() {
  const found:Record<string,string> = {}
  for (const name of tools) {
    for (const dir of (process.env.PATH??'').split(':').filter(path.isAbsolute)) {
      const bin=path.join(dir,adapters[name as Tool].command??name)
      try {
        fs.accessSync(bin,fs.constants.X_OK)
        if (fs.statSync(bin).isFile()) {found[name]=bin; break}
      } catch {}
    }
  }
  return found
}

export function route(input:Fields):Route {
  const {tool,provider,model,effort}=input??{}
  need(tools.includes(tool)||tool==='native','Unknown agent tool')
  const adapter=adapters[tool as Tool]
  // An explicit CLI choice is recorded only where ACP is the default, so pinned routes compare equal.
  const transport=input.transport==='cli'?(adapter?.acpDefault?'cli':undefined):
    input.transport??(adapter && (!adapter.launch || adapter.acpDefault)?'acp':undefined)
  need(input.transport!=='cli' || adapter?.launch,'Unsupported transport')
  need(transport===undefined || transport==='cli' || (transport==='acp' && adapter?.acp),'Unsupported transport')
  const id=adapter?.vendor ?? provider
  need(typeof id==='string' && token.test(id) && (!provider || id===provider),'Invalid agent provider')
  const vendor=aliases.get(id)??id
  if (model!==undefined) need(text(model) && /^[\w][\w.:/@+() -]{0,127}$/.test(model),'Invalid model')
  if (adapter?.modelPattern) need(adapter.modelPattern.test(model??''),'Select a Gemini model from agy models')
  if (adapter && !adapter.vendor) need(model,'A confirmed backend model is required')
  if (effort!==undefined) need((adapter?.effort || tool==='native') && ['minimal','low','medium','high','xhigh'].includes(effort),'Unsupported effort')
  const binary=discover()[tool]
  need(binary || tool==='native','Missing CLI: '+tool)
  return {tool,provider:id,vendor,model,effort,binary,transport}
}

export function originalHost(s:Fleet,agent:Route) {
  return agent.tool==='native' && s.leader && agent.vendor!==s.leader.agent?.vendor ? agent.vendor : undefined
}

// A PID recorded before this boot names no current process, whoever holds the number now.
const rebooted=(at?:string)=>!!at && Date.parse(at)<Date.now()-os.uptime()*1000-5000
export function alive(pid:number|undefined,at?:string) {
  if (rebooted(at)) return false
  // A record without a PID proves nothing about its process. Only a reboot settles it.
  if (pid===undefined) return true
  try {process.kill(pid,0);return true} catch(e) {if (!(e instanceof Error)) throw e;return (e as NodeJS.ErrnoException).code!=='ESRCH'}
}
// A controller that died before it recorded the child's PID leaves nothing to wait for.
// Requiring that PID would keep the attempt running until the next reboot.
export function exited(run:Supervision) {
  return rebooted(run.startedAt) || !alive(run.owner,run.startedAt) && (!run.pid || !alive(-run.pid,run.startedAt))
}

/** Whether some process still keeps an attempt's time limit and reads its stop marker:
 *  its controller, or the guard once the controller is gone. */
export function supervised(run:Supervision) {
  return alive(run.owner,run.startedAt) || !!run.guard && !!run.pid && alive(run.guard,run.startedAt) && alive(-run.pid,run.startedAt)
}

/** The process that answers for what a task is doing now: its checks while they run, otherwise its attempt in progress. */
export const answering=(t:Fields):Partial<Run>|undefined=>t.checking??(t.state==='running'?t.runs.at(-1):undefined)
/** Whether that process is gone without having reported. */
export function stalled(t:Fields) {
  const at=answering(t)
  return !!at?.owner && exited(at)
}

export function identified(run:Partial<Run>|undefined) {
  return !!run?.session && (run.resuming
    ? run.evidence==='confirmed' && run.requested===run.session
    : run.evidence==='observed' && (!run.requested || run.requested===run.session))
}

// A failed login retry may retain the prior target, never proof of completion.
export function resumable(run:Partial<Run>|undefined) {
  return identified(run) || !!(run?.resuming && run.failure==='login_required' &&
    run.evidence==='unverified' && run.requested && run.session===run.requested)
}

// Recovery decisions apply equally to live exits, crash receipts and status.
export function recovery(run:Partial<Run>,stopped=false) {
  const conflict=run.evidence==='mismatch' || !!run.unexpectedModel
  const canResume=!conflict && run.failure!=='quota_exhausted' && resumable(run)
  const pause=stopped?'user_stopped':conflict?'inspection_required':run.failure
  const rejectedBeforeStart=pause==='login_required' && run.state==='failed' &&
    run.authRejected===true && !run.session && !run.requested && !run.resuming
  return {pause,canResume,rejectedBeforeStart}
}

export function capabilities(found=discover()) {
  return Object.entries(adapters).map(([tool,a])=>({
    tool,installed:!!found[tool],vendor:a.vendor??'backend',requiresModel:!!a.modelPattern || !a.vendor,authorization:'unknown',
    transports:[...(a.launch?['cli']:[]),...(a.acp?['acp']:[])],effort:!!a.effort,resume:a.resume,
    interactiveResume:!!a.session,fork:!!a.session?.fork,checked:a.checked
  }))
}

export function invocation(agent:Route,previous?:Partial<Run>,review=false,auto=false,folder=false) {
  const {tool,binary,transport}=agent, adapter=adapters[tool as Tool]
  need(binary && discover()[tool]===binary,'CLI unavailable or changed')
  const old=previous?.session??undefined
  if (previous) need(resumable(previous),'Missing or mismatched session evidence')
  const session=old ?? (!review && adapter.assign?randomUUID():null)
  const argv=transport==='acp'?[binary,...adapter.acp!]:adapter.launch!({...agent,binary,folder},old,session,review,auto)
  const acp=transport==='acp' ? {old,model:agent.model,effort:agent.effort,env:adapter.env}:undefined
  const evidence:Run["evidence"]=session?"requested":"unknown"
  return {agent,argv,transport,acp,session,requested:session,resuming:!!old,evidence}
}

export function attached(owner:Fields) {
  const a=owner.attachment
  return !!a && alive(a.pid,a.startedAt)
}

const uuid=/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
export function nativeSession(tool:string,transport?:string) {
  return transport==='acp'?undefined:adapters[tool as Tool]?.session
}

function interactive(agent:Route) {
  const {tool}=agent, session=nativeSession(tool,agent.transport)
  need(session,'No native interactive session for '+tool+' via '+(agent.transport??'CLI'))
  const binary=discover()[tool]
  need(binary && (!agent.binary || binary===agent.binary),'CLI unavailable or changed')
  return {binary,session}
}

export function forkArgs(agent:Route,id:string) {
  const {binary,session}=interactive(agent)
  need(session.fork,'Native fork unavailable for '+agent.tool+'. Use /new for a fresh conversation.')
  need((session.idPattern??uuid).test(id),'Invalid native session ID')
  return {argv:[binary,...session.fork(id)],nativeWorktree:session.nativeWorktree}
}

export function attachArgs(agent:Route,id:string) {
  const {binary,session}=interactive(agent)
  return [binary,session.attach,id]
}

// Match only a provider failure envelope. Generic 429s and assistant text are ambiguous.
function accessFailure(error:unknown) {
  const e=error as Fields
  const detail=typeof error==='string'?error:[e?.code,e?.type,e?.message].filter(x=>typeof x==='string').join(' ')
  if (/\b(?:unauthenticated|authentication_error|(?:login|session|token|credentials?)[ _-](?:has |have )?expired|invalid_grant|please (?:log|sign) in again)\b/i.test(detail)) return 'login_required'
  if (/\b(?:quota[ _-](?:has been |is )?(?:exhausted|exceeded|depleted)|insufficient[ _-]quota|out of quota|exhausted (?:your |the )?(?:model )?quota)\b/i.test(detail)) return 'quota_exhausted'
}

// The dashboard reads every running log again on each refresh. While a log has not grown and the
// attempt's inputs are the same, the last result still holds.
const derived=['tokens','evidence','session','actual','unexpectedModel','failure','authRejected','error','incomplete','success'] as const
const observed=new Map<string,{key:string,answer:string,fields:Partial<Run>}>()
export function observe(tool:string,run:Partial<Run>) {
  if (!run.log || !fs.existsSync(run.log)) {run.success=false;run.incomplete=true;return ''}
  const {size,mtimeMs}=fs.statSync(run.log)
  const key=JSON.stringify([tool,size,mtimeMs,run.transport,run.agent?.provider,run.agent?.model,run.resuming,run.requested,derived.map(k=>run[k]??null)])
  const hit=observed.get(run.log)
  if (hit?.key===key) {Object.assign(run,hit.fields);return hit.answer}
  const answer=parse(tool,run)
  observed.delete(run.log)
  observed.set(run.log,{key,answer,fields:Object.fromEntries(derived.filter(k=>k in run).map(k=>[k,run[k]]))})
  if (observed.size>64) observed.delete(observed.keys().next().value!)
  return answer
}
function parse(tool:string,run:Partial<Run>) {
  const seen=new Set<string>()
  const acp=run.transport==='acp', adapter=adapters[tool as Tool]
  let total, answer='', success:boolean|undefined, failed=false
  const lines=fs.readFileSync(run.log!,'utf8').split('\n').filter(line=>line.trim())
  for (const line of lines) {
    let e
    try { e=JSON.parse(line) } catch { continue }
    if (!e || typeof e!=='object') continue
    const event=acp?e:e.type==='session' && typeof e.sid==='string'?{sid:e.sid}:adapter.event?.(e)
    if (!event) continue
    const warned=acp && typeof event.delta==='string' ? adapter.notice?.(event.delta) : undefined
    const {sid,usage,actual}=event, ok=warned?false:event.ok
    if (warned) {
      event.error=warned
      run.error??=String((warned as Fields).message).slice(0,500)
    }
    if (event.answer!==undefined) answer=event.answer
    if (event.delta) answer+=event.delta
    if (actual) {
      run.actual=actual
      if (tool==='pi' && actual!==run.agent?.provider+'/'+run.agent?.model) run.unexpectedModel??=actual
      if (ok===undefined) success=undefined
    }
    if (ok===false) {
      failed=true
      const failure=accessFailure(event.error)
      if (failure && run.failure!=='login_required') run.failure=failure
      if (failure==='login_required' && lines.length===1 && !sid && !usage && !answer &&
        !run.resuming && !run.requested && !acp && typeof event.error?.code==='string' &&
        /^(login_expired|unauthenticated|authentication_error|invalid_grant)$/i.test(event.error.code))
        run.authRejected=true
    }
    if (ok!==undefined) success=ok
    if (typeof sid==='string' && (acp?/^[^\s\x00-\x1f]{1,256}$/:adapter.session?.idPattern??uuid).test(sid)) seen.add(sid)
    if (usage) {
      const input=usage.input_tokens??usage.inputTokens??usage.input, output=usage.output_tokens??usage.outputTokens??usage.output
      const count=usage.totalTokens??usage.total_tokens??usage.total??(input+output)
      if (Number.isSafeInteger(count) && count>=0) total=(total??0)+count
    }
  }
  run.tokens=total
  if (seen.size>1 || (seen.size && run.requested && !seen.has(run.requested))) run.evidence='mismatch'
  else if (seen.size) {
    run.session=[...seen][0]
    run.evidence=run.resuming?'confirmed':'observed'
  } else if (run.resuming) run.evidence='unverified'
  if (tool==='pi' && (!run.actual || run.unexpectedModel)) {
    failed=true
    run.error='Unconfirmed Pi route: '+(run.unexpectedModel??'unverified')
  }
  run.incomplete=(acp || !!adapter.terminal) && !failed && success===undefined
  if (failed || run.incomplete || success!==undefined) run.success=!failed && success===true
  return answer
}

// Only the process that spawned a group can stop it, or the guard it left for when it is gone. Never kill a PID read from disk.
export async function execute(argv:string[],cwd:string,log:string,seconds:number,onStart:(pid:number,guard?:number)=>void=()=>{},env:NodeJS.ProcessEnv=process.env,acp?:AcpOptions,
  permit?:(request:Fields,signal:AbortSignal,pause:()=>void)=>Promise<string|undefined>) {
  const out=fs.openSync(log,'wx',0o600)
  let err,child:ReturnType<typeof spawn>,timer:NodeJS.Timeout|undefined,watch,reason:Phase|undefined,shutdown,keeper:ReturnType<typeof guard>|undefined
  function stop(why:Phase) {
    if (reason || !child?.pid) return
    reason=why
    try { process.kill(-child.pid,'SIGKILL') } catch(e) {if (!(e instanceof Error)) throw e; if((e as NodeJS.ErrnoException).code!=='ESRCH') throw e }
  }
  const interrupt=()=>stop('interrupted')
  const waiting=new AbortController()
  let remaining=seconds*1000, started=0
  function arm() {
    started=performance.now()
    timer=setTimeout(()=>stop('timed_out'),remaining)
  }
  function pause() {
    clearTimeout(timer)
    timer=undefined
    remaining-=performance.now()-started
    if (remaining<=0) stop('timed_out')
  }
  try {
    err=fs.openSync(log+'.err','wx',0o600)
    // Codex strips custom env vars from shell subprocesses unless explicitly set via shell_environment_policy.
    const fleetEnv=!acp && argv[1]==='exec' && argv[2]==='--sandbox'
      ? turnEnv.flatMap(k=>env[k]?['-c',`shell_environment_policy.set.${k}=${JSON.stringify(env[k])}`]:[])
      : []
    const args=fleetEnv.length?[...argv.slice(1,4),...fleetEnv,...argv.slice(4)]:argv.slice(1,acp?-1:undefined)
    child=spawn(argv[0],args,{cwd,env:acp?.env?{...env,...acp.env}:env,detached:true,
      stdio:acp?['pipe','pipe',err]:['ignore',out,err]})
    const done=new Promise<{code:number|null,state:Phase}>((resolve,reject)=>{
      child.once('error',reject)
      child.once('exit',code=>resolve({code,state:reason??(code===0?'passed':'failed')}))
    })
    if (child.pid) {
      keeper=guard(child.pid,log,seconds)
      onStart(child.pid,keeper.pid)
    }
    for (const sig of ['SIGINT','SIGTERM','SIGHUP']) process.once(sig,interrupt)
    arm()
    watch=setInterval(()=>{ if(fs.existsSync(log+'.stop')) interrupt() },300)
    if (acp) {
      let error:string|undefined
      try {
        await Promise.race([done.then(()=>{throw Error('ACP process exited')}),
          converse(child,cwd,acp,argv.at(-1)!,e=>fs.writeSync(out,JSON.stringify(e)+'\n'),permit && (async (request,withdrawn)=>{
            // A human answers in their own time. The attempt clock covers agent work only.
            try {return await permit(request,AbortSignal.any([waiting.signal,withdrawn]),pause)}
            finally {if (!timer && !reason && !waiting.signal.aborted) arm()}
          }))])
      } catch(e) {if (!(e instanceof Error)) throw e;error=e.message}
      if (child.pid && !reason) {
        child.stdin!.end()
        shutdown=setTimeout(()=>stop(error?'failed':'passed'),500)
      }
      const result=await done
      const state:Phase=reason??(error?'failed':result.state)
      return {code:state==='passed'?0:1,state,error}
    }
    return await done
  } catch(e) {
    interrupt()
    throw e
  } finally {
    waiting.abort()
    keeper?.dismiss()
    clearTimeout(shutdown)
    clearTimeout(timer)
    clearInterval(watch)
    for (const sig of ['SIGINT','SIGTERM','SIGHUP']) process.off(sig,interrupt)
    fs.closeSync(out)
    if (err!==undefined) fs.closeSync(err)
  }
}
