/** Owns the live leader outside the dashboard. Closing the dashboard ends the view, never the turn. */
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import type {Fields} from '../types.ts'
import {read} from '../store/store.ts'
import {background} from './leader.ts'
import {cleanEnv} from '../agents/agents.ts'
import {createLiveLeader,type LiveStreamState} from './live-leader.ts'
import {listen} from './notify.ts'

/** How long an idle host may take to close its agent and exit. */
const releaseWait=5000

export interface LeaderConnection {
  readonly stream:LiveStreamState
  /** False once the host is gone. Wake the leader in the background instead. */
  readonly connected:boolean
  pump():void
  interrupt():void
  /** Stop watching. The host finishes the turn and any waiting events, then exits. */
  detach():void
  /** Hand an idle session over. False when a turn is starting or running, or the host does not answer:
   *  the host then keeps the session and this connection keeps watching it. */
  release():Promise<boolean>
}

export function connectLeader(dir:string,onStream:()=>void,onState:()=>void):LeaderConnection {
  const stream:LiveStreamState={streaming:false,phase:'',startedAt:0,text:'',tools:[]}
  // Its own process group, so a signal to the terminal does not reach it.
  const child=spawn(process.execPath,[fileURLToPath(import.meta.url),dir],
    {cwd:read(dir).root,env:cleanEnv(),detached:true,stdio:['ignore','ignore','ignore','ipc']})
  let watching=true, handover=false, refused:(()=>void)|undefined
  const exited=new Promise<void>(resolve=>{
    const gone=()=>{
      resolve()
      // A released host is expected to go. Nothing is left for it to do.
      if (handover) watching=false
      if (!watching) return
      watching=false
      stream.streaming=false
      // The Run can disappear with its repository. That must not take the dashboard down.
      try {background(dir,'wake')} catch {}
      onState()
    }
    child.once('exit',gone)
    child.once('error',gone)
  })
  child.on('message',(message:Fields)=>{
    if (!watching) return
    if (message.busy) return refused?.()
    if (message.stream) {
      const {append,...state}=message.stream
      Object.assign(stream,state)
      if (append) stream.text+=append
    }
    if (message.changed) onState()
    else onStream()
  })
  const tell=(command:string)=>{if (watching && child.connected) child.send(command,()=>{})}
  return {stream,get connected() {return watching},
    pump() {tell('pump')},
    interrupt() {tell('interrupt')},
    detach() {
      if (!watching) return
      watching=false
      if (child.connected) child.disconnect()
      child.unref()
    },
    async release() {
      if (!watching) return true
      handover=true
      let timer:NodeJS.Timeout|undefined
      const kept=new Promise<boolean>(resolve=>{
        refused=()=>resolve(false)
        timer=setTimeout(refused,releaseWait)
      })
      tell('release')
      const released=await Promise.race([exited.then(()=>true),kept])
      clearTimeout(timer)
      refused=undefined
      handover=released
      return released
    }}
}

async function host(dir:string) {
  let sent=''
  const report=(changed:boolean)=>{
    if (!process.connected) return
    const {text,...state}=live.stream
    // Send only what was added. A long reply would otherwise cross the channel again on every token.
    const body=text.startsWith(sent)?{append:text.slice(sent.length)}:{text}
    sent=text
    process.send!({stream:{...state,...body},changed},undefined,undefined,()=>{})
  }
  const live=createLiveLeader(dir,()=>report(false),()=>report(true))
  const end=()=>{
    live.close()
    // Wait for the native child to exit before handing over to another CLI.
    if (process.connected) process.disconnect()
  }
  let leaving=false
  const leave=async()=>{
    if (leaving) return
    leaving=true
    try {await live.drain()} finally {end()}
  }
  process.on('SIGTERM',()=>{leaving=true;end()})
  process.on('disconnect',leave)
  process.on('message',command=>{
    if (command==='pump') live.pump()
    else if (command==='interrupt') live.interrupt()
    // A turn in progress keeps its only writer. The dashboard goes on watching it.
    else if (command==='release') {
      if (live.working) process.send!({busy:true},undefined,undefined,()=>{})
      else {leaving=true;end()}
    }
  })
  // The dashboard may have closed while this process was starting.
  if (!process.connected) return leave()
  live.warm()
  live.pump()
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  listen()
  await host(process.argv[2])
}
