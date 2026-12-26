/** Local, fleet-scoped events. Call mutations inside the existing state lock. */
import type {Fields,Run,Task,Message,Fleet} from '../types.ts'
import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {need,text} from '../governance/git.ts'
import {edit,read,task} from '../store/store.ts'
import {ownCommand,autoAllow} from '../governance/approval.ts'
import {exited,answering,stalled} from '../agents/agents.ts'

export function actor(s:Fleet) {
  const who=process.env.FLEET_ROLE
  if (!who) return 'user'
  const t=who==='leader'?s.leader:task(s,who)
  const last=t?.runs.at(-1)
  need(t?.state==='running' && !!process.env.FLEET_TURN && (last?.id===process.env.FLEET_TURN || last?.live===process.env.FLEET_TURN),'Stale sender or inbox')
  return who
}

export function progressNote(dir:string,note:string) {
  need(text(note) && note.length<=500,'Use a one-line note of 1–500 characters')
  return edit(dir,s=>{
    const who=actor(s)
    need(who!=='user' && who!=='leader','Only active workers can report progress')
    const t=task(s,who)
    need(!t.userStopped,'Worker stopped')
    t.runs.at(-1)!.note=note
    return {task:who,note}
  })
}

export function validateKey(key:string) {
  need(/^[\w.:-]{1,128}$/.test(key),'Invalid idempotency key')
}
export function duplicate(s:Fleet,from:string,key:string|undefined,to:string,kind:string,body:string,target?:string|undefined) {
  if (key===undefined) return
  validateKey(key)
  const prior=s.mail?.find(m=>m.from===from && m.key===key)
  if (!prior) return
  need(prior.to===to && prior.kind===kind && prior.body===body && prior.task===target,'Key already used for a different event')
  return {...prior,duplicate:true} as Message
}

/** An agent's report as a message body. Line breaks and tabs stay, so its Markdown still renders. */
export const report=(value:string)=>value.replace(/\r\n?/g,'\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g,' ')

/** CLI messages stay one line. The chat composer and agent reports may span several. */
export function post(s:Fleet,from:string,to:string,body:string,attempt?:string,kind='message',fields:Partial<Message>={},multiline=false) {
  need(text(multiline?body.replace(/[\t\n]/g,' '):body) && body.length<=4000,
    'Message must be '+(multiline?'':'one line (')+'1–4000 characters'+(multiline?'':')'))
  const target=s.tasks.find(t=>[from,to].includes(t.id))?.id
  const m:Message={id:randomUUID(),source:s.name+'/'+from,from,to,body,attempt,task:target,kind,
    type:kind,at:new Date().toISOString(),status:'queued',...fields}
  ;(s.mail??=[]).push(m)
  return m
}

/** A process that died without reporting leaves the leader one event, so the work does not wait for a person to notice. */
export function noteStalled(s:Fleet) {
  for (const t of s.tasks.filter(stalled)) {
    const key='stalled:'+answering(t)!.id
    if (s.mail?.some(m=>m.key===key)) continue
    post(s,t.id,'leader',t.checking
      ?'Checks stopped before they finished and recorded nothing. Run fleet recover '+t.id+', then fleet finish '+t.id+' and wait for its result.'
      :'The process exited without reporting. Run fleet recover '+t.id+' and inspect fleet diff '+t.id+' before resuming.',undefined,'stalled',{key})
  }
}

// Match the live host's receipt policy when telling an agent how to handle mail.
export const autoReceipt=(m:Message)=>m.from==='user' && !m.required

/** Project durable events into agent input. Never merge sender text into routing fields. */
export function agentMessages(batch:Message[],live=false) {
  return batch.map(m=>{
    const {id,source,kind,from,to,task,attempt,body,required,reply}=m
    const action=kind==='question'?'reply':live && autoReceipt(m)?'auto':'ack'
    const event={id,source,type:kind,kind,from,to,task,attempt,body,action,reply,
      ...(from==='user' && m.images?.length?{images:m.images}:{}),
      required:required || undefined,redelivered:m.previousTurns?.length?true:undefined}
    switch (kind) {
      case 'worker_done':
      case 'dispatch_failed': return {...event,outcome:m.outcome,phase:m.phase,failure:m.failure}
      case 'decision_resolved': return {...event,gateId:m.gateId,question:m.question}
      case 'handoff': return {...event,goal:m.goal,summary:m.summary,reason:m.reason,fromVendor:m.fromVendor,toVendor:m.toVendor}
      case 'publication_allowed': return {...event,grant:m.grant}
      default: return event
    }
  })
}

/** What the leader has yet to take up, oldest first. */
export const waiting=(s:Fleet)=>(s.mail??[]).filter(m=>m.to==='leader' && !m.turn && !m.ack)

export function reserve(messages:Message[],turn:string) {
  for (const m of messages) {
    m.turn=turn
    m.status='claimed'
  }
}

/** Why a worker's turn cannot count as finished, if mail says so: an instruction still wants its receipt, or a message
 *  sent to this turn while it worked was never read. Resuming delivers both. */
export function owedMail(s:Fleet,name:string,turn:string) {
  const open=(s.mail??[]).filter(m=>m.to===name && !m.ack)
  if (open.some(m=>m.required)) return 'Unacknowledged instruction. Resume and reconcile before finishing.'
  if (open.some(m=>m.kind==='message' && m.status==='queued' && m.attempt===turn))
    return 'A message arrived that this turn never read. Resume to deliver it.'
}

export function settle(s:Fleet,run:Run) {
  // The ACP process is gone. Keep the request in history without fabricating a human answer.
  for (const t of [s.leader,...s.tasks]) {
    if (!t?.gate) continue
    const q=s.mail.find(m=>m.id===t.gate)
    if (q?.permission && q.attempt===run.id) {
      q.status='cancelled'
      delete t.gate
    }
  }
  for (const m of s.mail??[]) if (m.turn===run.id && !m.ack)
    m.status=run.state==='passed'?'unconfirmed':'uncertain'
}

export function confirm(m:Message,by:string) {
  m.ack??={by,at:new Date().toISOString()}
  m.status='processed'
  return m
}

function visible(m:Message,who:string) {
  if (m.to!==who) return false
  if (who==='user'||who==='leader') return true
  return m.turn ? m.turn===process.env.FLEET_TURN : !m.attempt || m.attempt===process.env.FLEET_TURN
}

export function inbox(dir:string,{take,pending,limit}:Fields={}) {
  if (limit!==undefined) {
    need(/^[1-9]\d{0,3}$/.test(limit) && Number(limit)<=1000,'Limit must be 1–1000')
    limit=Number(limit)
  }
  function select(s:Fleet) {
    const who=actor(s)
    const rows=(s.mail??[]).filter(m=>(who==='user'&&!take || visible(m,who)) &&
      (!pending || !m.ack && m.status!=='cancelled') && (!take || (m.status==='queued' && !['decision_gate','reply','decision_resolved'].includes(m.kind))))
    // History shows the newest entries. A claim must never skip older work.
    const selected=limit===undefined?rows:take || pending?rows.slice(0,limit):rows.slice(-limit)
    if (take) reserve(selected,process.env.FLEET_TURN||'user')
    return selected
  }
  return take?edit(dir,select):select(read(dir))
}

export function ack(dir:string,id:string) {
  return edit(dir,s=>{
    const who=actor(s), m=s.mail?.find(m=>m.id===id)
    need(m && visible(m,who),'Unknown or foreign message')
    if (m.required && !m.ack) need(m.turn===process.env.FLEET_TURN && m.turn,'Claim the instruction with inbox --take first')
    need(m.ack || !['decision_gate','question'].includes(m.kind),'Answer the request first')
    return confirm(m,who)
  })
}

export function openGate(dir:string,name:string,body:string,{key,option:options=[],approval=false}:Fields={}) {
  if (approval) {
    need(!options.length,'Approval has fixed choices')
    options=['approve','reject']
  }
  need(options.length<=12 && options.every((v:string)=>text(v) && v.length<=128) && new Set(options).size===options.length,
    'Use up to 12 distinct single-line options')
  return edit(dir,s=>{
    const who=actor(s), t=task(s,name)
    need(['user','leader',name].includes(who),'Wrong task')
    const prior=duplicate(s,who,key,'user','decision_gate',body,name)
    if (prior) {
      need(who!==name || prior.attempt===process.env.FLEET_TURN,'Decision belongs to an earlier attempt')
      need(!!prior.approval===approval && JSON.stringify(prior.options)===JSON.stringify(options),'Decision options changed')
      return prior
    }
    need(!t.rejected || (approval && who==='user'),'Only a human may reopen a rejection for approval')
    need(!t.gate && t.state!=='done','Task completed or already waiting for input')
    const m=post(s,who,'user',body,t.state==='claimed'?undefined:t.runs.at(-1)?.id,
      'decision_gate',{task:name,key,options,approval})
    t.gate=m.id
    return m
  })
}

export function gates(dir:string) {
  const s=read(dir), who=actor(s)
  const owners:Fields[]=[...(s.leader?.gate && who==='user'?[s.leader]:[]),
    ...s.tasks.filter(t=>t.gate && ['user','leader',t.id].includes(who))]
  return owners.map(t=>s.mail.find(m=>m.id===t.gate))
}

export function resolveGate(dir:string,id:string,body:string,wake:()=>void) {
  let notify=false
  const result=edit(dir,s=>{
    need(actor(s)==='user','Human decision required')
    const q=s.mail?.find(m=>m.id===id && m.kind==='decision_gate')
    need(q?.task,'Unknown decision')
    const t:Fields=q.task==='leader'?s.leader:task(s,q.task)
    need(t,'Unknown decision')
    if (q.ack) {
      const prior=s.mail.find(m=>m.reply===id)
      need(prior?.body===body,'Decision already recorded')
      return {...prior,duplicate:true} as Message
    }
    need(t.gate===id,'Stale decision')
    if (q.permission) need(t.state==='running' && !t.userStopped && t.runs.at(-1)?.id===q.attempt && !exited(t.runs.at(-1)),
      'Expired permission. The process has exited. Run fleet recover '+q.task)
    need(!q.options?.length || q.options.includes(body),'Choose a listed decision option')
    delete t.gate
    if (q.approval) {
      if (body==='reject') t.rejected=q.id
      else delete t.rejected
    }
    confirm(q,'user')
    const fields={task:t.id,gateId:id,question:q.body,permission:q.permission}
    const m=post(s,'user',t.id,body,q.attempt,'decision_resolved',{...fields,reply:id})
    // The waiting process applies a permission answer itself. It is not a new event for any agent.
    if (q.permission) {
      m.turn=q.attempt
      confirm(m,t.id)
    } else if (s.leader) {
      post(s,'user','leader',body,q.attempt,'decision_resolved',fields)
      notify=true
    }
    return m
  })
  // Wake only after the decision is durable and the lock has been released.
  if (notify) wake()
  return result
}

export function failedDispatch(t:Task,error:string) {
  t.state='dispatch_failed'
  t.dispatchFailures=(t.dispatchFailures??0)+1
  t.dispatchError=error.replace(/[\x00-\x1f\x7f]/g,' ').slice(0,500) || 'Launch failed'
  delete t.dispatch
  return {state:t.state,error:t.dispatchError}
}

// A handoff transfers unread mail and outstanding obligations, never uncertain effects.
export function transferMail(s:Fleet,t:Task) {
  for (const m of s.mail??[]) {
    if (m.to!==t.id || m.ack || m.kind!=='message' || (m.turn && !m.required)) continue
    if (m.turn) (m.previousTurns??=[]).push(m.turn)
    delete m.turn
    delete m.attempt
    m.status='queued'
  }
}

export function guidance(s:Fleet,t:Task) {
  const decisions=(s.mail??[]).filter(m=>m.to===t.id && m.kind==='decision_resolved' && !m.permission)
    .map(m=>({question:m.question,answer:m.body}))
  const from=t.transfer?.from, prior=t.transfer && t.runs.find(r=>r.id===from)
  const previous=prior && {vendor:prior.agent?.vendor,failure:prior.failure,changed:prior.changed}
  // The developer prepares its checkout and tests its own work with the commands delivery will run on the final commit.
  const commands={setup:s.setup && Object.keys(s.setup).length?s.setup:undefined,checks:s.checks}
  return {type:t.type,design:s.design,...commands,suggestedSkills:t.skills?.length?t.skills:undefined,previous,findings:t.findings,decisions:decisions.length?decisions:undefined}
}

// An agent asked before acting. Only a human may answer, and only with a choice the agent offered.
export async function permission(dir:string,name:string,attempt:string,request:Fields,signal:AbortSignal,pause:()=>void) {
  if (signal.aborted) return
  const s=read(dir)
  // The user picks the policy at startup. Under ask, only a leader's own Fleet commands need no answer.
  const own=s.permissions!=='ask'?autoAllow(request):name==='leader'?ownCommand(request,s.name,s.root):undefined
  if (own) {
    // Keep a count beside the attempt so history shows how much ran without a human answer.
    const current=edit(dir,state=>{
      const t:Fields=name==='leader'?state.leader:task(state,name)
      const run=t?.runs.at(-1)
      if (run?.id!==attempt || t.state!=='running' || t.userStopped) return false
      run.autoApproved=(run.autoApproved??0)+1
      return true
    })
    return current?own:undefined
  }
  const offered:Fields[]=(Array.isArray(request?.options)?request.options:[]).filter((o:Fields)=>text(o?.optionId))
  let labels:string[]=offered.map(o=>(text(o.name)?o.name:o.optionId).slice(0,128))
  if (new Set(labels).size!==labels.length) labels=offered.map(o=>o.optionId.slice(0,128))
  if (!offered.length || offered.length>12 || new Set(labels).size!==labels.length) return
  const call=request.toolCall
  // Some agents put only the tool's name in the title and the command itself in the input or the content.
  const input=call?.rawInput, shown=(v:unknown)=>typeof v==='string' && v.trim()?v:undefined
  const command=shown(input?.command)??shown(input?.commandLine)??shown(input?.command_line)??shown(input?.CommandLine)??
    (Array.isArray(call?.content)?call.content.map((c:Fields)=>shown(c?.content?.text)??shown(c?.text)).find(Boolean):undefined)
  const head=String(call?.title??call?.kind??'tool call')
  const title=(command && !head.includes(command)?head+': '+command:head).replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,3000)||'tool call'
  const gate=edit(dir,s=>{
    const t:Fields=name==='leader'?s.leader:task(s,name)
    if (t?.state!=='running' || t.runs.at(-1)?.id!==attempt || t.gate || t.userStopped) return
    const m=post(s,name,'user','Permission requested: '+title,attempt,'decision_gate',{task:name,options:labels,permission:true})
    t.gate=m.id
    return m.id
  })
  if (!gate) return
  pause()
  const watcher=fs.watch(dir)
  let answered=false
  try {
    return await new Promise<string|undefined>(resolve=>{
      const check=()=>{
        try {
          const answer=read(dir).mail.find(m=>m.reply===gate && m.kind==='decision_resolved')
          if (answer) {answered=true;resolve(offered[labels.indexOf(answer.body)]?.optionId)}
        } catch { /* A later change retries. */ }
      }
      watcher.on('change',check)
      watcher.on('error',()=>resolve(undefined))
      // A file watcher can miss an event on some filesystems. Without this the worker would wait for ever.
      const poll=setInterval(check,1000)
      const cancel=()=>resolve(undefined)
      signal.addEventListener('abort',cancel,{once:true})
      watcher.once('close',()=>{clearInterval(poll);signal.removeEventListener('abort',cancel)})
      check()
    })
  } finally {
    watcher.close()
    // The agent withdrew the request or the wait ended. Leave no open decision for a person to answer.
    if (!answered) try {
      edit(dir,state=>{
        const t:Fields=name==='leader'?state.leader:task(state,name)
        if (t?.gate!==gate) return
        const q=state.mail.find(m=>m.id===gate)
        if (q) q.status='cancelled'
        delete t.gate
      })
    } catch { /* The attempt's own settlement clears it. */ }
  }
}
