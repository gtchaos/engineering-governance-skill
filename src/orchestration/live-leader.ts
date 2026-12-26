import type {Fields,Launched} from '../types.ts'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {instructions} from '../governance/brief.ts'
import {turnImages} from '../store/images.ts'
import {edit,read} from '../store/store.ts'
import {mayTurn} from '../store/rules.ts'
import {attached,cleanEnv,identified,stalled} from '../agents/agents.ts'
import {openLiveSession,supportsLive,type LiveSession} from '../agents/live.ts'
import {background,checkTurnBudget,beginLeaderTurn,finishLeaderTurn} from './leader.ts'
import {claimSession,SessionBusy} from './session.ts'
import {settle,waiting,noteStalled,permission} from './protocol.ts'

export interface LiveStreamState {
  streaming:boolean
  runId?:string
  progress?:string
  phase:string
  startedAt:number
  text:string
  tools:string[]
}

export interface LiveLeaderController {
  readonly stream:LiveStreamState
  /** Whether a turn is starting or running. An idle session can be handed over at once. */
  readonly working:boolean
  warm():void
  pump():void
  interrupt():void
  /** Finish the current turn and every waiting event. */
  drain():Promise<void>
  close():void
}

/** Keeps one warm persistent leader process for instant, token-by-token streaming. Runs inside leader-host. */
export function createLiveLeader(dir:string,onStream:()=>void,onState:()=>void=onStream):LiveLeaderController {
  let writer:ReturnType<typeof claimSession>, remote=false
  let session:LiveSession|undefined
  let opening:Promise<LiveSession|undefined>|undefined
  let busy=false, fallback=false, closed=false, sessionKey='', activeRunId='', lastRun:string|undefined
  let loop:Promise<void>|undefined
  const lifecycle=new AbortController()
  const stream:LiveStreamState={streaming:false,phase:'',startedAt:0,text:'',tools:[]}
  let flushTimer:NodeJS.Timeout|undefined, tickTimer:NodeJS.Timeout|undefined
  const notifyStream=(immediate=false)=>{
    if (immediate) {clearTimeout(flushTimer);flushTimer=undefined;onStream();return}
    if (!flushTimer) flushTimer=setTimeout(()=>{flushTimer=undefined;onStream()},30)
  }
  const setStreaming=(active:boolean,phase='')=>{
    stream.streaming=active
    stream.runId=active?activeRunId:''
    stream.progress=''
    stream.phase=phase
    stream.startedAt=active?Date.now():0
    clearInterval(tickTimer)
    tickTimer=active?setInterval(()=>{if(stream.streaming && !stream.text) onStream()},1000):undefined
    tickTimer?.unref()
  }

  function dropSession() {
    session?.close()
    session=undefined
    writer?.release()
    writer=undefined
    sessionKey=''
  }

  function latestSession(c:Fields):string|undefined {
    for (let i=c.runs.length-1; i>=0; i--) {
      const r=c.runs[i]
      if (r.agent && (r.agent.tool!==c.agent.tool || r.agent.vendor!==c.agent.vendor)) break
      if (identified(r)) return r.session??undefined
      if (r.handoff) break
    }
  }

  async function ensureSession(silent=false):Promise<LiveSession|undefined> {
    if (closed || fallback) return
    const snap=read(dir), c=snap.leader
    if (!c || c.state==='blocked' || attached(c) || !supportsLive(c.agent)) return
    // Another process owns the current turn. Opening its session here would give it two writers.
    if (c.state==='running') return
    const old=latestSession(c)
    const key=JSON.stringify([c.agent.tool,c.agent.model,c.agent.effort,c.agent.transport,snap.permissions!=='ask',old??'new'])
    // A turn that ran elsewhere is missing from this process's copy of the conversation.
    if (session && c.runs.at(-1)?.id!==lastRun) dropSession()
    if (session && !session.closed && (!sessionKey || sessionKey===key || session.sessionId===old)) return session
    if (session) dropSession()
    if (opening) return opening
    if (!silent) {setStreaming(true,'connecting '+c.agent.tool); stream.text=''; stream.tools=[]; notifyStream(true)}
    const token=randomUUID()
    opening=(async()=>{
      let opened:LiveSession|undefined
      remote=false
      try {
        writer=claimSession(dir,'leader',c.agent,old,{live:true})
        opened=await openLiveSession(c.agent,snap.root,
          {...cleanEnv(),FLEET_ROLE:'leader',FLEET_TURN:token,FLEET_NAME:snap.name},
          {old,auto:snap.permissions!=='ask',token,signal:lifecycle.signal})
        if (closed) {opened.close();return}
        if (!old) writer=claimSession(dir,'leader',c.agent,opened.sessionId??opened.requestedId,{live:true,fresh:true})
        if (opened.pid) writer?.track(opened.pid)
        session=opened
        sessionKey=key
        lastRun=c.runs.at(-1)?.id
        return opened
      } catch(e) {
        opened?.close()
        dropSession()
        if (e instanceof SessionBusy && e.local) {remote=true;return}
        // Older CLI or test stub without persistent protocol: fall back seamlessly to wake().
        fallback=true
        return
      } finally {
        opening=undefined
      }
    })()
    return opening
  }

  async function runLoop() {
    if (busy || closed) return
    busy=true
    try {
      for (;!closed;) {
        let snap=read(dir)
        const c=snap.leader
        if (!c || c.state==='running' || c.state==='blocked' || attached(c)) return
        if (snap.tasks.some(stalled)) {
          edit(dir,noteStalled)
          snap=read(dir)
        }
        const pending=waiting(snap)
        if (!pending.length) return
        if (!mayTurn(c,pending)) {
          // A human message may have arrived since the snapshot. Retry with fresh state.
          if (edit(dir,s=>s.leader?.state===c.state && !attached(s.leader) && checkTurnBudget(s.leader,waiting(s)))) continue
          onState()
          return
        }
        if (fallback || !supportsLive(c.agent)) {
          background(dir,'wake')
          return
        }
        const live=await ensureSession(false)
        if (closed) return
        if (!live) {
          setStreaming(false)
          if (remote) return
          onState()
          background(dir,'wake')
          return
        }
        const rules=instructions('Leader')
        const claimed=edit(dir,s=>{
          const leader=s.leader
          if (!leader || leader.state==='running' || leader.state==='blocked' || attached(leader)) return
          const due=waiting(s)
          if (!due.length || !checkTurnBudget(leader,due)) return
          const batch=due.slice(0,8)
          const old=latestSession(leader)
          if (leader.runs.at(-1)?.id!==lastRun) return
          const sid=live.sessionId??old??null
          const run:Launched={
            id:randomUUID(),live:live.token,owner:process.pid,pid:live.pid,
            agent:leader.agent,argv:[leader.agent.binary??leader.agent.tool,'live'],
            transport:leader.agent.transport,session:sid,requested:sid,resuming:!!old,
            evidence:sid?(old?'confirmed':'observed'):'unknown',
            startedAt:new Date().toISOString(),state:'running',log:path.join(dir,randomUUID()+'.log')
          }
          return {run,batch,timeout:(leader.timeout??900)*1000,input:beginLeaderTurn(s,run,batch,rules)}
        })
        if (!claimed) {dropSession();setStreaming(false);onState();return}
        const {run,batch,timeout,input}=claimed
        activeRunId=lastRun=run.id
        setStreaming(true,'thinking')
        stream.text=''; stream.tools=[]
        onState()
        const fd=fs.openSync(run.log,'wx',0o600)
        const writeLog=(ev:Fields)=>{try{fs.writeSync(fd,JSON.stringify(ev)+'\n')}catch{}}
        if (run.session) writeLog({type:'session',sid:run.session})
        // `fleet stop leader` leaves this marker. It has to work with no dashboard open.
        let stopping=0
        const stopTimer=setInterval(()=>{
          if (!stopping && !fs.existsSync(run.log+'.stop')) return
          stopping||=Date.now()
          if (Date.now()-stopping<5000) live.interrupt()
          else if (live.pid) try {process.kill(-live.pid,'SIGKILL')} catch {}
        },300)
        let result
        try {
          result=await live.turn(input,{
            onSession(sid) {
              if (sid!==run.session) writeLog({type:'session',sid})
              run.session=sid
              run.evidence=run.resuming?'confirmed':'observed'
            },
            onPhase(phase) {
              if (!stream.text) {stream.phase=phase;notifyStream(true)}
            },
            onProgress(text) {
              stream.progress=text.slice(0,512)
              notifyStream(false)
            },
            onDelta(chunk) {
              stream.progress=''
              stream.phase='streaming'
              stream.text+=chunk
              notifyStream(false)
            },
            onTool(label,id) {
              stream.phase='running tool'
              stream.tools=[...stream.tools.slice(-5),label]
              writeLog({type:'item.started',item:{type:'command_execution',id,command:label.replace(/^\$\s*/,'')}})
              notifyStream(true)
            },
            onLog(ev) {writeLog(ev)},
            // The same policy and the same decision as a background turn. Only the way to reach the agent differs.
            permit:(request,withdrawn)=>permission(dir,'leader',run.id,request,AbortSignal.any([withdrawn,lifecycle.signal]),()=>{
              stream.phase='waiting for your decision'
              onState()
            })
          },timeout,turnImages(dir,batch))
        } catch (error) {
          result={ok:false,answer:'',error:String(error)}
        } finally {
          clearInterval(stopTimer)
          activeRunId=''
          try {fs.closeSync(fd)} catch {}
        }
        if (result.session) {
          run.session=result.session
          run.evidence=run.resuming?'confirmed':'observed'
        }
        run.state=result.ok?'passed':'failed'
        run.success=result.ok
        if (result.tokens!==undefined) run.tokens=result.tokens
        if (result.failure) run.failure=result.failure
        if (result.error) run.error=result.error
        if (result.answer) run.answer=result.answer.slice(-8000)
        if (!result.ok && live.closed) dropSession()
        edit(dir,s=>finishLeaderTurn(s,run))
        setStreaming(false)
        stream.text=''; stream.tools=[]
        onState()
        if (!result.ok) return
      }
    } finally {
      busy=false
      if (stream.streaming) {setStreaming(false);onState()}
    }
  }

  function pump() {
    if (!closed) loop??=runLoop().finally(()=>{loop=undefined})
  }

  return {
    stream,
    get working() {return busy},
    warm() {if (!closed && !busy) void ensureSession(true)},
    pump,
    async drain() {
      await loop
      pump()
      await loop
    },
    interrupt() {session?.interrupt()},
    close() {
      if (closed) return
      closed=true
      lifecycle.abort()
      clearTimeout(flushTimer)
      clearInterval(tickTimer)
      // The host drains its native child before exiting.
      if (writer) process.once('exit',writer.release)
      writer=undefined
      dropSession()
      if (activeRunId) {
        const id=activeRunId
        activeRunId=''
        try {
          edit(dir,s=>{
            const last=s.leader?.runs.at(-1)
            if (!last || last.id!==id || last.state!=='running') return
            last.state='interrupted'
            last.error='Interrupted to release the session'
            delete last.live
            delete last.mark
            settle(s,last)
            s.leader.state=identified(last)?'idle':'blocked'
            if (s.leader.state==='blocked') s.leader.error=last.error
            else delete s.leader.error
          })
        } catch {}
      }
    }
  }
}
