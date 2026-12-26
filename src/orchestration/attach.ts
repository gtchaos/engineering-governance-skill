import {requireGitRun} from '../store/workspace.ts'
import {loadPty} from '../terminal/pty.ts'
import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {isDeepStrictEqual} from 'node:util'
import {existsSync,lstatSync} from 'node:fs'
import path from 'node:path'
import type {Fleet} from '../types.ts'
import {attachArgs,attached,cleanEnv,discover,forkArgs,identified} from '../agents/agents.ts'
import {commit,git,need,safeWorkspace,snapshot} from '../governance/git.ts'
import {edit,id,read,task} from '../store/store.ts'
import {background} from './leader.ts'
import {claimSession} from './session.ts'
import {waiting} from './protocol.ts'

function participant(s:Fleet,name:string) {
  need(!process.env.FLEET_ROLE,'Only a user can attach interactively')
  need(name!=='review','Attach works on leader or worker sessions, not reviews')
  const owner=name==='leader'?s.leader:task(s,name)
  need(owner,'No '+name+' session to attach')
  need(owner.agent?.tool && owner.agent.tool!=='native','Attach works on managed CLI sessions only')
  return owner
}

// A disappearing terminal must never silently turn a reconnect into a resume.
export function attachMode(s:Fleet,name:string) {
  const owner=participant(s,name)
  const attempt=owner.dispatch?.id??owner.runs.at(-1)?.id??null
  const mode=attached(owner)?'reconnect':owner.state==='running' || owner.dispatch?'observe':'resume'
  return {mode,attempt}
}

function confirmed(owner:ReturnType<typeof participant>,target:string,s:Fleet,expected?:string|null) {
  const run=owner.runs.at(-1)
  need(run && identified(run) && run.session,'No confirmed session to attach yet')
  need((expected===undefined || expected===run.id) && isDeepStrictEqual(run.agent,owner.agent) &&
    !['claimed','pending','dispatch_failed'].includes(owner.state),'Assignment changed. Wait for a confirmed session.')
  const cwd=target==='leader'?s.root:owner.worktree
  need(cwd && !owner.cleaned && existsSync(cwd),'Session worktree unavailable')
  return {run,cwd,session:run.session}
}

export function attachTarget(s:Fleet,target:string,expected?:string|null) {
  const owner=participant(s,target)
  need(!attached(owner),'Session already attached')
  need(!owner.checking && !owner.dispatch && !['running','queued','dispatching'].includes(owner.state),
    'Wait for the active turn to finish or recover it first')
  const {session,cwd}=confirmed(owner,target,s,expected)
  return {task:target,tool:owner.agent.tool,cwd,argv:attachArgs(owner.agent,session)}
}

// Reserve under the same lock as wake/dispatch. Never hold the writer lock during interaction.
function reserve(dir:string,name:string,expected?:string|null,embedded=false) {
  const id=randomUUID()
  const {spec,writer}=edit(dir,s=>{
    const spec=attachTarget(s,name,expected)
    const owner=name==='leader'?s.leader:task(s,name)
    if (embedded) {
      need(!owner.gate && owner.state!=='done','Select a confirmed, unfinished worker session')
    }
    const writer=claimSession(dir,name,owner.agent,owner.runs.at(-1).session)
    owner.attachment={id,pid:process.pid,startedAt:new Date().toISOString()}
    return {spec,writer}
  })
  return {target:spec,writer,release() {
    writer?.release()
    const wake=edit(dir,s=>{
      const owner=name==='leader'?s.leader:task(s,name)
      if (owner.attachment?.id!==id) return
      delete owner.attachment
      if (name==='leader') return owner.state==='idle' && waiting(s).length>0
      // Interactive edits are not evidence from a managed turn.
      if (owner.state==='done') return
      const run=owner.runs.at(-1)
      try {
        const {tree,head}=snapshot(task(s,name))
        if (tree===run.tree && head===run.head) return
      } catch { /* A missing or conflicted checkout also needs inspection. */ }
      owner.state='inspection_required'
      run.error='Checkout changed during attach. Inspect the diff before handoff.'
    })
    if (wake) background(dir,'wake')
  }}
}

export function attach(dir:string,name:string,expected?:string|null) {
  const {target,release}=reserve(dir,name,expected)
  try {
    const result=spawnSync(target.argv[0],target.argv.slice(1),{cwd:target.cwd,stdio:'inherit'})
    if (result.error) throw result.error
    need(result.status===0,target.tool+' exited with '+(result.signal??result.status))
    return target.tool
  } finally {
    release()
  }
}

type Closed=(message:string)=>void

function spawnTerminal(name:string,cwd:string,argv:string[],cols:number,rows:number,closed:Closed,release?:()=>void) {
  const child=loadPty().spawn(argv[0],argv.slice(1),{
    cols,rows,cwd,name:'xterm-256color',env:{...cleanEnv(),TERM:'xterm-256color'}
  })
  child.onExit(({exitCode,signal})=>{
    try {release?.()} catch(e) {closed('Unable to release @'+name+': '+String(e));return}
    closed('@'+name+' · native terminal closed'+(signal?' · signal '+signal:exitCode?' · exit '+exitCode:''))
  })
  return child
}

// Start an independent CLI with its normal permissions. No prompt, shell or managed session ID.
export function localTerminal(repo:string,tool:string,cols:number,rows:number,closed:Closed) {
  need(!process.env.FLEET_ROLE,'Only a user can open a native terminal')
  const found=discover()
  need(Object.hasOwn(found,tool),'CLI unavailable: '+tool)
  return spawnTerminal(tool,repo,[found[tool]],cols,rows,closed)
}

/** Hiding a worker pane keeps its session reserved until the child exits. */
export function workerTerminal(dir:string,name:string,attempt:string,cols:number,rows:number,closed:Closed) {
  need(name!=='leader' && attempt,'Select a worker with a confirmed session')
  const {target,writer,release}=reserve(dir,name,attempt,true)
  try {
    const child=spawnTerminal(name,target.cwd,target.argv,cols,rows,closed,release)
    try {writer?.track(child.pid)} catch(e) {child.kill();throw e}
    return child
  } catch(e) {
    release()
    throw e
  }
}

// A fork reads the original history once. It never reserves or resumes the original writer.
function forkSource(s:Fleet,target:string,expected?:string) {
  requireGitRun(s)
  const owner=participant(s,target)
  need(!owner.dispatch,'Wait for a confirmed session')
  const {run,cwd,session}=confirmed(owner,target,s,expected)
  return {...forkArgs(owner.agent,session),attempt:run.id,cwd}
}

export const forkName=/^fork:([a-z0-9][a-z0-9-]{0,47})-[a-f0-9]{8}$/
export function newFork(s:Fleet,target:string,expected?:string) {
  const {attempt}=forkSource(s,id(target),expected)
  return {name:'fork:'+target+'-'+randomUUID().slice(0,8),attempt}
}

export function forkTerminal(dir:string,name:string,attempt:string,cols:number,rows:number,closed:Closed) {
  const target=forkName.exec(name)?.[1]
  need(target && attempt,'Select a confirmed session to fork')
  const s=read(dir)
  const {nativeWorktree,argv,cwd}=forkSource(s,target,attempt)
  if (nativeWorktree) return spawnTerminal(name,cwd,argv,cols,rows,closed)

  // Keep Fleet-created worktrees outside the source checkout.
  const key=name.slice(5), head=commit(cwd,'HEAD')
  const workspace=path.join(path.dirname(s.root),path.basename(s.root)+'-fleet',id(s.name),'.forks')
  safeWorkspace({...s,workspace})
  const dest=path.join(workspace,key)
  need(!lstatSync(dest,{throwIfNoEntry:false}),'Fork checkout already exists')
  git(s.root,'worktree','add','-b','fleet-fork/'+s.name+'/'+key,dest,head)
  const retained=' · worktree '+dest
  try {
    return spawnTerminal(name,dest,argv,cols,rows,message=>closed(message+retained))
  } catch(e) {throw Error(String(e)+retained)}
}
