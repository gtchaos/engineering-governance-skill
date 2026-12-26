// External JSON and optional provider-specific fields are validated at their use sites.
export type Fields = Record<string, any>
export type Checks = Record<string,string[]>
export type Tool = keyof typeof import('./agents/adapters.ts').adapters
export interface Route {
  tool: Tool|'native'
  provider: string
  vendor: string
  binary?: string
  model?: string
  effort?: string
  transport?: 'acp'|'cli'
}
export type Installed = Route & {binary:string}
export interface AcpOptions { old?:string; model?:string; effort?:string; probe?:boolean; catalog?:boolean; env?:Record<string,string> }
export interface AgentEvent {
  sid?:string
  ok?:boolean
  usage?:Fields
  actual?:string
  answer?:string
  delta?:string
  error?:unknown
}
export type AuthState='Signed in'|'Signed out'|'Ready'|'Not ready'|'Unknown'
export interface Adapter {
  auth?:{
    provider?:boolean
    supported?:(binary:string,cwd:string)=>boolean
    check:(provider:string)=>string[]
    parse:(code:number,output:string)=>AuthState
    args:(action:'login'|'logout',provider:string)=>string[]
  }
  openLive?:import('./agents/stream.ts').OpenLive
  /** Arguments that print the CLI's version and nothing else. Declare them once the real CLI is seen to honour them. */
  version?:string[]
  /** The newest real CLI this adapter was checked against, and how far: a session that recalled an earlier turn,
   *  or only the opening of its protocol. Without it, only stand-in CLIs have exercised the adapter. */
  checked?:{version:string,level:'session'|'handshake'}
  vendor?:string
  resume:string
  // Interactive CLI capabilities are distinct from managed (including ACP) resume.
  session?:{
    attach:string
    autoOpen?:boolean
    idPattern?:RegExp
    aliases?:string[]
    fork?:(id:string)=>string[]
    nativeWorktree?:boolean
    storage?:(home:string)=>string
    active?:(binary:string,root:string,id:string)=>boolean
  }
  effort?:boolean
  assign?:boolean
  modelHint?:RegExp
  modelPattern?:RegExp
  catalog?:string[]
  modelHints?:(binary:string,cwd:string)=>{provider:string,model:string,efforts?:string[]}[]
  terminal?:boolean
  acp?:string[]
  // Use ACP unless a route asks for the CLI.
  acpDefault?:boolean
  // Executable name when it differs from the tool ID.
  command?:string
  env?:Record<string,string>
  // Omitted by agents that Fleet drives over ACP alone.
  launch?(agent:Installed & {folder?:boolean},old:string|undefined,session:string|null,review:boolean,auto?:boolean):string[]
  event?(e:Fields):AgentEvent|undefined
  // A reply chunk that is the agent's own failure notice, not model prose.
  notice?(text:string):unknown
}
export type Phase = 'pending'|'claimed'|'dispatching'|'dispatch_failed'|'native'|'running'|'interrupted'|
  'failed'|'timed_out'|'no_output'|'inspection_required'|'modified'|'mismatch'|'passed'|'verification_failed'|'done'
/** What a saved record keeps about the processes behind it: the controller, the group it started and that group's guard. */
export interface Supervision {
  owner?:number
  pid?:number
  guard?:number
  startedAt?:string
}
/** One attempt by one agent: how it was started, what its log proves and how it ended. */
export interface Run extends Supervision, Isolated {
  id:string
  state?:Phase
  agent?:Route
  // How it was started.
  argv?:string[]
  transport?:Route['transport']
  acp?:AcpOptions
  log?:string
  /** A token of the live session that carries the turn. Absent for a process started per turn. */
  live?:string
  /** The native brief a host agent took the task with. */
  brief?:string
  // Session identity, and how far the log confirms it.
  session?:string|null
  requested?:string|null
  resuming?:boolean
  evidence?:'unknown'|'requested'|'observed'|'confirmed'|'unverified'|'mismatch'|'host'|'ephemeral'
  actual?:string
  actualEffort?:string
  unexpectedModel?:string
  authRejected?:boolean
  // How it ended.
  code?:number|null
  success?:boolean
  incomplete?:boolean
  failure?:'login_required'|'quota_exhausted'
  error?:string
  answer?:string
  tokens?:number
  note?:string
  userStopped?:boolean
  /** Permission requests answered by policy, without a person. */
  autoApproved?:number
  // A worker's checkout before and after.
  before?:string
  tree?:string
  head?:string
  dirty?:boolean
  verifyOnly?:boolean
  changed?:string[]
  // A leader's turn.
  /** The message that handed the objective to this agent. */
  handoff?:string
  /** The clean state of the repository when the objective started. */
  startDigest?:string
  briefed?:boolean
  asked?:boolean
  /** Fleet actions taken before the turn, and whether the turn added any. */
  mark?:number
  progressed?:boolean
}
/** An attempt that starts a process of its own, which needs a command and a log to write. */
export type Launched=Run & {argv:string[],log:string}
/** One unit of delegated work: its assignment, its checkout and every attempt at it. */
export interface Task {
  id:string
  agent:Route
  type:'implement'|'verify'
  goal:string
  state:Phase
  paths:string[]
  after:string[]
  contracts:string[]
  skills?:string[]
  runs:Run[]
  // Its checkout, once claimed.
  worktree?:string
  branch?:string
  base?:string
  /** The commit it finished with, the paths that commit changed and the protected ones among them. */
  commit?:string
  changed?:string[]
  protected?:string[]
  /** Checkouts of earlier assignments, kept until cleanup. */
  retained?:string[]
  cleaned?:boolean
  // Starting an attempt.
  dispatch?:{id:string,pid:number,startedAt:string}
  dispatchError?:string
  dispatchFailures?:number
  runLimit?:number
  /** A terminal a person has open on its session. */
  attachment?:{id:string,pid:number,startedAt:string}
  // What it waits for.
  gate?:string
  rejected?:string
  userStopped?:boolean
  // Moving the work to another agent.
  transfer?:{tree:string,summary?:string,reason?:string,from?:string}
  hostChange?:{from:string,to:string,summary?:string}
  // Verification of its result.
  checking?:CheckRecord
  verification?:CheckRecord
  failedChecks?:(Partial<CheckRecord> & {reason?:string})[]
  checkCount?:number
  /** Review findings it was reopened to repair. */
  findings?:string[]
}
/** A task in the checkout it was claimed into. */
export type Claimed=Task & {worktree:string,branch:string,base:string}
/** A task with the commit it finished with. */
export type Done=Task & {base:string,commit:string,changed:string[],protected:string[]}
export interface ImageFile {index:number,path:string,mimeType:string}
/** One durable event between participants. Every kind shares the routing fields, and a kind adds its own. */
export interface Message {
  id:string
  /** The Run and participant it came from. */
  source:string
  from:string
  to:string
  kind:string
  /** The kind again, under the name older readers of history use. */
  type:string
  at:string
  body:string
  status:'cancelled'|'queued'|'claimed'|'unconfirmed'|'uncertain'|'processed'
  /** The attempt it belongs to, and the task it concerns. */
  attempt?:string
  task?:string
  /** The sender's idempotency key. */
  key?:string
  /** The message this one answers. */
  reply?:string
  required?:boolean
  duplicate?:boolean
  images?:ImageFile[]
  /** The turn that took it up, and the turns that did so before without finishing. */
  turn?:string
  previousTurns?:string[]
  ack?:{by:string,at:string}
  // decision_gate
  options?:string[]
  approval?:boolean
  permission?:boolean
  // decision_resolved
  gateId?:string
  question?:string
  // worker_done and dispatch_failed
  outcome?:'succeeded'|'failed'
  phase?:Phase
  failure?:Run['failure']
  // handoff
  goal?:string
  summary?:string
  reason?:string
  fromVendor?:string
  toVendor?:string
  // publication_allowed
  grant?:Fields
}
/** Work done in a checkout of its own, which is removed afterwards unless the code in it was changed. */
export interface Isolated {
  worktree?:string
  cleaned?:boolean
}
/** One run of the required checks against a commit. */
export interface CheckRecord extends Supervision, Isolated {
  id:string
  commit:string
  state?:'running'|'pass'|'fail'|'superseded'|'review_required'
  /** What prepared the checkout before the checks ran. */
  setup?:Fields[]
  checks:Fields[]
  /** The verification whose results stand for this commit, when the same checks already passed on it. */
  checksFrom?:string
  /** The attempt whose result a verification covers. */
  attempt?:string
  error?:string
}
/** One review of a commit, or of a design before implementation: its checks and the reviewer's verdict. */
export interface Audit extends CheckRecord {
  state:NonNullable<CheckRecord['state']>
  run?:Run
  /** The design under review. Absent when the audit covers a commit's changes. */
  plan?:Fields
  /** Whether the commit touches protected paths and so needs an approval record. */
  protected?:boolean
  /** The reviewer's verdict as it was returned. */
  review?:Fields
  /** What to do after a failed design review. */
  next?:string
}
export interface Fleet extends Fields {
  name:string
  title?:string
  root:string
  base:string
  limit:number
  tasks:Task[]
  routes:Route[]
  reviewer:Route
  setup?:Checks
  checks:Checks
  audits:Audit[]
  mail:Message[]
}
