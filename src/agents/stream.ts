import type {Fields,ImageFile,Installed} from '../types.ts'

/** What tells Fleet that a command comes from an agent's turn, and from which one. */
export const turnEnv=['FLEET_ROLE','FLEET_TURN','FLEET_NAME'] as const
/** The environment for a process that is not an agent's turn: everything except what identifies one. */
export const cleanEnv=()=>Object.fromEntries(Object.entries(process.env).filter(([k])=>!(turnEnv as readonly string[]).includes(k)))

export type LiveOptions={old?:string,auto:boolean,token:string,signal?:AbortSignal}
export type OpenLive=(agent:Installed,cwd:string,env:NodeJS.ProcessEnv,opts:LiveOptions)=>Promise<LiveSession>

export interface LiveHooks {
  onSession?: (sid:string)=>void
  onProgress?: (text:string)=>void
  onDelta?: (text:string)=>void
  onTool?: (label:string,id?:string)=>void
  onPhase?: (phase:string)=>void
  onLog?: (event:Fields)=>void
  /** Answers a permission request of this turn. Without it every request is refused. */
  permit?: Permit
}

/** An agent asks before it acts. The request has ACP's shape whatever the transport, so one policy
 *  answers them all. The answer is an option the agent offered, or nothing to refuse. */
export type Permit=(request:Fields,withdrawn:AbortSignal)=>Promise<string|undefined>
type Answer={optionId?:string,withdrawn:boolean}

/** Answers permission requests one at a time, in the order they arrived, while the agent's other
 *  output keeps flowing. A request the agent withdraws first is reported as withdrawn, never answered. */
export function permissionQueue(permit:Permit,reply:(id:unknown,answer:Answer,request:Fields)=>void,fail:(error:Error,id:unknown,request:Fields)=>void) {
  const open=new Map<unknown,AbortController>()
  let answers=Promise.resolve()
  return {
    /** Requests neither answered nor withdrawn. */
    get waiting() {return [...open.values()].filter(withdrawn=>!withdrawn.signal.aborted).length},
    ask(id:unknown,request:Fields) {
      if (open.has(id)) return
      const withdrawn=new AbortController()
      open.set(id,withdrawn)
      answers=answers.then(async()=>{
        try {
          const optionId=withdrawn.signal.aborted?undefined:await permit(request,withdrawn.signal)
          reply(id,{optionId,withdrawn:withdrawn.signal.aborted},request)
        } catch(e) {fail(e instanceof Error?e:Error(String(e)),id,request)}
        finally {open.delete(id)}
      })
    },
    withdraw(id:unknown) {open.get(id)?.abort()},
    /** The turn is over. Whatever is still open can no longer be answered. */
    withdrawAll() {for (const withdrawn of open.values()) withdrawn.abort()},
    settled:()=>answers
  }
}

/** A turn's time limit. It covers the agent's work only, so it stops while a person decides. */
export function turnClock(ms:number,expire:()=>void) {
  let remaining=ms, started=0, holds=0, over=false, timer:NodeJS.Timeout|undefined
  const arm=()=>{started=performance.now();timer=setTimeout(()=>{over=true;expire()},Math.max(0,remaining))}
  arm()
  return {
    hold() {
      if (holds++ || over) return
      clearTimeout(timer)
      remaining-=performance.now()-started
    },
    release() {if (!--holds && !over) arm()},
    stop() {over=true;clearTimeout(timer)}
  }
}

/** One turn's answer to permission requests. Its clock stops while each request waits. */
export function turnPermit(permit:Permit|undefined,clock:Pick<ReturnType<typeof turnClock>,'hold'|'release'>|undefined):Permit {
  return async (request,withdrawn)=>{
    if (!permit) return
    clock?.hold()
    try {return await permit(request,withdrawn)} finally {clock?.release()}
  }
}

/** How long an agent has to confirm that a turn it was asked to stop is over. */
export const stopGrace=2000

export interface LiveTurnResult {
  ok:boolean
  session?:string
  answer:string
  tokens?:number
  error?:string
  failure?:'login_required'|'quota_exhausted'
}

export interface LiveSession {
  readonly tool:string
  readonly token:string
  readonly sessionId?:string
  readonly requestedId?:string
  readonly pid?:number
  readonly closed:boolean
  turn(prompt:string,hooks:LiveHooks,timeoutMs:number,images?:ImageFile[]):Promise<LiveTurnResult>
  interrupt():void
  close():void
}

export function classifyFailure(detail:string):'login_required'|'quota_exhausted'|undefined {
  if (/\b(?:unauthenticated|authentication_error|(?:login|session|token|credentials?)[ _-](?:has |have )?expired|invalid_grant|please (?:log|sign) in again|authentication required)\b/i.test(detail))
    return 'login_required'
  if (/\b(?:quota[ _-](?:has been |is )?(?:exhausted|exceeded|depleted)|insufficient[ _-]quota|out of quota|exhausted (?:your |the )?(?:model )?quota|resource_exhausted)\b/i.test(detail))
    return 'quota_exhausted'
}

export function extractTokens(usage:Fields|undefined) {
  if (!usage || typeof usage!=='object') return undefined
  const input=usage.input_tokens??usage.inputTokens??usage.input
  const output=usage.output_tokens??usage.outputTokens??usage.output
  const count=usage.totalTokens??usage.total_tokens??usage.total??(typeof input==='number' && typeof output==='number'?input+output:undefined)
  return Number.isSafeInteger(count) && count>=0?count:undefined
}

export function killGroup(pid?:number) {
  if (!pid) return
  try {process.kill(-pid,'SIGTERM')} catch {}
  setTimeout(()=>{try {process.kill(-pid,'SIGKILL')} catch {}},400).unref()
}
