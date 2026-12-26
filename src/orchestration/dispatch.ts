/** Reserve the assignment before returning a PID. Only the owning child can settle startup. */
import {isDeepStrictEqual} from 'node:util'
import type {Fields,Task} from '../types.ts'
import {attachImages,type DraftImage} from '../store/images.ts'
import {randomUUID} from 'node:crypto'
import {need} from '../governance/git.ts'
import {runLimit,strikes} from '../store/rules.ts'
import {edit,task} from '../store/store.ts'
import {background,send} from './leader.ts'
import {failedDispatch,post} from './protocol.ts'
import {available,ready,launch,reserveWorktree} from './workers.ts'

/** Whether a person's message starts this task. Otherwise it waits in the task's inbox. */
export const startsOnMessage=(t:Task)=>t.agent.tool!=='native' && ['claimed','pending','dispatch_failed'].includes(t.state)

/** A person's message to a worker can start ready work, but must never retry a stopped run
 * or create a parallel session. Active workers consume mail at checkpoints. */
export function directWorker(dir:string,expected:Task,body:string,timeout:number,images?:DraftImage[]) {
  if (startsOnMessage(expected)) {
    dispatch(dir,expected.id,timeout,false,false,{body,expected,images})
    return 'dispatching'
  }
  const attempt=['claimed','dispatching','dispatch_failed'].includes(expected.state)?null:expected.runs.at(-1)?.id??null
  send(dir,expected.id,body,{expected:attempt,multiline:true,images})
  return 'queued'
}

export function dispatch(dir:string,name:string,timeout:number,verifyOnly?:boolean,once?:boolean,instruction?:{body:string,expected:Task,images?:DraftImage[]}) {
  return edit(dir,s=>{
    available(s)
    const t=ready(s,name)
    need(['pending','claimed','dispatch_failed'].includes(t.state) && t.agent.tool!=='native','Dispatch needs a ready external task')
    if (strikes(t)>=runLimit(t)) {
      need(once && !process.env.FLEET_ROLE,'Task stopped after '+strikes(t)+' failures in a row. A user may authorize fleet dispatch '+name+' --once')
      t.runLimit=strikes(t)+1
    }
    need(!verifyOnly || t.transfer || t.type==='verify','Verification requires a recorded attempt')
    // Save a manually addressed instruction in the same transaction as startup.
    // Never leave a message for a replacement assignment or a rejected launch.
    if (instruction) {
      const {expected,body}=instruction
      need(!process.env.FLEET_ROLE && expected.id===name && expected.state===t.state &&
        isDeepStrictEqual(expected.agent,t.agent) && expected.runs.at(-1)?.id===t.runs.at(-1)?.id &&
        expected.transfer?.from===t.transfer?.from,'Task assignment changed. Reopen the conversation.')
      attachImages(dir,post(s,'user',name,body,undefined,'message',{},true),instruction.images)
    }
    // One command starts ready external work. Reserve only after every check above has passed.
    if (t.state==='pending') reserveWorktree(s,t)
    const id=randomUUID()
    const pid=background(dir,'dispatch',name,'--wait','--dispatch',id,'--timeout',String(timeout),...(verifyOnly?['--verify-only']:[]))
    need(pid,'Cannot start dispatcher')
    t.dispatch={id,pid,startedAt:new Date().toISOString()}
    delete t.dispatchError
    t.state='dispatching'
    return {task:name,pid,id}
  })
}

export async function dispatchedRun(dir:string,name:string,a:Fields) {
  try {return await launch(dir,name,a,'dispatch')}
  catch(error) {if (!(error instanceof Error)) throw error;
    return edit(dir,s=>{
      const t=task(s,name)
      if (!t.dispatch || t.dispatch.id!==a.dispatch || t.dispatch.pid!==process.pid) throw error
      const result=failedDispatch(t,error.message)
      post(s,t.id,s.leader?'leader':'user',result.error,a.dispatch,'dispatch_failed',
        {outcome:'failed',phase:t.state})
      return result
    })
  }
}
