import type {DraftImage} from '../store/images.ts'
import type {AuthState,Fields,Fleet,Route,Tool} from '../types.ts'
import {getKeybindings,Input,ProcessTerminal,TuiAltScreen,decodePrintableKey,isKeyRelease,parseKey,truncateToWidth,type Component,type TerminalColors} from '@earendil-works/pi-tui'
import {conversation,panel,type Block,type Choice,type Conversation} from './chat.ts'
import {adopt} from './theme.ts'
import {clean,prLink} from './format.ts'
import {alive,capabilities,vendorList} from '../agents/agents.ts'
import {authStatus,authenticate} from '../agents/auth.ts'
import {authPicker,diagnostics,usageView,modelPicker,agentPicker} from './agent-controls.ts'
import {directWorker,startsOnMessage} from '../orchestration/dispatch.ts'
import {terminalPanes} from './panes.ts'
import {attach,attachMode,newFork} from '../orchestration/attach.ts'
import {spawn} from 'node:child_process'
import {homedir} from 'node:os'
import {resolve} from 'node:path'
import {workspace,workspaceHead} from '../store/workspace.ts'
import {git} from '../governance/git.ts'
import {historyBlocks,updateLive,welcome} from './conversation-view.ts'
import {cli} from '../paths.ts'
import {stdin,stdout} from 'node:process'
import {liveActivity,type TokenUsage} from '../orchestration/logs.ts'
import {control} from '../orchestration/workers.ts'
import {choose,bootstrap,background,send,chatSendLeader,chatReadOnly as readOnly,leaderBlockReason} from '../orchestration/leader.ts'
import {resolveGate} from '../orchestration/protocol.ts'
import {configure} from '../orchestration/notify.ts'
import {away,channel,unreadMail,markRead} from './thread.ts'
import {lastSeen,watch} from '../store/presence.ts'
import {Sidebar,sidebarStatus,sideWidth} from './sidebar.ts'
import {nextLabel} from './words.ts'
import {monitorRun} from '../orchestration/run-monitor.ts'
import {location,read,renameRun} from '../store/store.ts'
import {summaries,view} from '../store/view.ts'
import {footerLines,jobLabel} from './footer.ts'
import {teamBoard,type View} from './board.ts'
import {parseCommand,runCommand,type CommandHandlers} from './commands.ts'
import {teamAction,type TeamActions} from './keyboard.ts'

interface DashboardOptions {
  dir:string
  repo:string
  cmd:string
  options:Fields
  startInChat:boolean
  reconnect?:{target:string,attempt:string}|ReturnType<typeof newFork>
}
interface Prompt {field:Input,to?:string,gate?:string,options?:string[]}

export function dashboard({dir,repo,cmd,options,startInChat,reconnect}:DashboardOptions) {
  const side=new Sidebar()
  let chord=false
  let refreshing=false
  let draftAgent=dir?undefined:choose(repo,options,true)
  const emptyView=(agent?:Route):View=>({fleet:'new',head:'        ',pr:undefined,slots:0,audit:'reserved',
    progress:{nextAction:'ready',running:[],stopped:[],exhausted:[],login:[],ready:[],blocked:[],input:[],inspect:[],integrate:[],unacked:0},
    tasks:[{task:'leader',vendor:'• '+(agent?.vendor??'—'),tool:agent?.tool??'/model',model:agent?.model?'~'+agent.model:'?',effort:agent?.effort?'~'+agent.effort:'?',state:'ready',tokens:'?',goal:'Enter a message to start a new Run'}]})
  const emptyRun=(agent?:Route)=>({name:'new',mail:[],tasks:[],audits:[],leader:{id:'leader',agent,runs:[],state:'ready'}}) as unknown as Fleet
  let snapshot:Fleet=dir?read(dir):emptyRun(draftAgent),
    data:View=dir?view(dir,undefined,snapshot):emptyView(draftAgent), input:Prompt|undefined
  const conversations=new Map<string,Conversation>()
  let chat=startInChat && data.tasks[0]?channel(data.tasks[0]):''
  let unread=dir?unreadMail(dir,snapshot.mail??[]):new Map<string,string>()
  const attention=(t:Fields):string|undefined=>t.attention
  // While a dashboard has the run open, nobody needs a notification about it.
  let leave=()=>{}, absent:Block|undefined
  function present(returning=false) {
    leave()
    leave=()=>{}
    absent=undefined
    if (cmd!=='tui' || !dir) return
    if (returning) absent=away(lastSeen(dir),snapshot)
    leave=watch(dir)
  }
  present(true)
  const installed=capabilities().filter(c=>c.installed)
  const allowed=vendorList(options.vendors)
  const localTools=()=>installed.filter(c=>[allowed,snapshot.vendors].every(
    vendors=>!vendors?.length || vendors.includes(c.vendor)))
  function openChat(next:number) {
    panes.blur()
    index=next
    chat=channel(data.tasks[index])
  }
  function selectAgent(next:number) {
    openChat(next)
    const row=data.tasks[next]
    // A running protocol turn is observable but has no interactive PTY to join.
    if (panes.autoOpen(row)) {
      try {enterTerminal()} catch(e) {notice=clean(e)}
    }
  }
  const monitor=monitorRun({
    onStream() {
      const row=data.tasks[index]
      if (!activeChat || row?.task!=='leader' || attaching) return
      syncLive(row,activeChat)
      tui.requestRender()
    },
    onState:refresh,
    onPoll:applyView,
    onError:stale,
    paused:()=>board.reading || !!confirm || !!input || attaching
  })
  function bindLive() {
    monitor.open(dir,cmd==='tui' && !!snapshot.leader && !deferLeader,data.tasks)
  }
  let index=0, notice='', confirm=''
  const keys=getKeybindings()
  keys.setUserBindings({...keys.getUserBindings(),'tui.altScreen.search':['f3',...keys.getKeys('tui.altScreen.search')]})
  // In the alternate screen, disabling mouse reporting turns wheel gestures into ↑↓ on
  // some terminals. Let Pi route wheel events to the ScrollView and keep ↑↓ for history.
  const tui=new TuiAltScreen(new ProcessTerminal(),true,undefined,{mouse:true,wheelScrollLines:'auto'})
  const rowCount=()=>Math.max(1,stdout.rows)
  // Keep Git off the streaming redraw path.
  const root=resolve(snapshot.root??repo)
  const directory=root.startsWith(homedir()+'/')?'~'+root.slice(homedir().length):root
  const ws=workspace(repo)
  const branch=workspaceHead(ws)?git(repo,'rev-parse','--abbrev-ref','HEAD').trim():'Folder mode'
  const chatWidth=()=>Math.max(1,stdout.columns-(stdout.columns>=parts.splitAt?sideWidth:0))
  const panes=terminalPanes({
    root, tools:()=>localTools().map(t=>t.tool),
    state:()=>({dir,snapshot,tasks:data.tasks,index,chat}),
    size:()=>[chatWidth(),Math.max(1,rowCount()-1)],
    redraw:()=>tui.requestRender(), refresh, blur:()=>leaveSidebar(),
    notify:message=>{notice=clean(message)}
  })
  const enterTerminal=panes.enter
  // Use the same target for the right-hand hint and F2. F2 only browses to it: the open thread stays open.
  const quietFooter=(talk:Conversation)=>side.focused || !!talk.asked || talk.field.isShowingAutocomplete()
  function footerTarget() {
    if (!dir) return
    const pending=data.tasks.filter(attention)
    if (pending.length) return {row:pending[0],pending:true,label:'! Needs You '+pending.length}
    const active=sidebarRows().filter(t=>sidebarStatus(t)==='Working')
    if (active.length) return {row:active[0],pending:false,label:active.length+' active'}
  }
  function canQueue(talk:Conversation) {
    return !talk.asked && !talk.editor.shellMode && !locked() && data.tasks[index].task==='leader' && leaderBusy() && !!talk.editor.getText().trim()
  }
  // The line under the prompt starts where the prompt's text does.
  let shortcutsOpen=false, sidebarPinned:boolean|undefined, reading=false
  const sidebarMin=111
  // Browsing Command Center previews the highlighted conversation without opening it. Its unread mark stays, and
  // leaving without Enter returns to the thread that was open. A native pane keeps the screen while it is the open view.
  let browsedFrom:{task:string,chat:string}|undefined
  function focusSidebar(row:Fields,pending=false) {
    panes.discover()
    if (!side.focused && chat && !panes.active) browsedFrom={task:data.tasks[index].task,chat}
    side.focus(row,pending)
    preview()
  }
  function preview() {
    if (!browsedFrom) return
    const origin=browsedFrom.task, at=data.tasks.findIndex(t=>t.task===side.selected)
    index=Math.max(0,at<0?data.tasks.findIndex(t=>t.task===origin):at)
    chat=at<0 || side.selected===origin?browsedFrom.chat:channel(data.tasks[index])
  }
  /** Give the keyboard back. Unless a conversation was opened from the list, the one that was open returns. */
  function leaveSidebar() {
    if (browsedFrom) {
      index=Math.max(0,data.tasks.findIndex(t=>t.task===browsedFrom!.task))
      chat=browsedFrom.chat
      browsedFrom=undefined
    }
    side.blur()
  }
  function runningShells() {
    return data.tasks.flatMap(row=>{
      const key=channel(row), talk=conversations.get(key)
      return talk?.shell.running?[{key,talk,task:row.task}]:[]
    })
  }
  const backgroundCount=()=>locked() || reading || quietFooter(thisChat())?0:panes.size+runningShells().length
  const terminalHint=(room:number)=>jobLabel(backgroundCount(),room)
  const showSidebar=()=>sidebarPinned??(panes.local().length>0 || data.tasks.filter(t=>t.task!=='review').length>1)
  function toggleSidebar() {
    if (stdout.columns<sidebarMin) {focusSidebar(data.tasks[index]);return}
    leaveSidebar()
    sidebarPinned=!showSidebar()
  }
  let tokenStats:TokenUsage|undefined
  function footerMode(quiet:boolean) {
    if (reading) return 'transcript'
    if (chord) return 'chord'
    if (shortcutsOpen) return 'shortcuts'
    if (side.focused) return 'sidebar'
    return quiet?'quiet':'chat'
  }
  function footer(width:number) {
    const talk=thisChat(), quiet=quietFooter(talk)
    const waiting=deciding()?[]:decisions()
    const next=waiting.find(d=>!later.has(d.id))
    const row=data.tasks[index]
    return footerLines(Math.max(1,width-2),{
      row, notice, directory,
      mode:footerMode(quiet),
      ref:snapshot.base===''?'Folder mode':snapshot.ref?.replace(/^refs\/heads\//,'')??branch,
      title:dir?clean(snapshot.title??row.goal??'').trim():'',
      small:rowCount()<18, tokenStats,
      target:quiet?undefined:footerTarget(), pull:data.pr,
      decision:waiting.length?{sender:next?.from}:undefined,
      attention:row.attention && locked() && !choice()?row.attention:undefined,
      state:mode() || (quiet?'':talk.inlineStatus),
      shell:talk.shell.running?'running':talk.editor.shellMode?'editing':undefined,
      hint:!dir || talk.field.getText()?(canQueue(talk)?'queue':''):'keys',
      jobs:talk.showingLoader?0:backgroundCount()
    }).map(line=>'  '+line)
  }
  // Chat
  const changed=()=>chat!==channel(data.tasks[index])
  const needsLogin=()=>!!dir && data.tasks[index].failure==='login_required'
  const locked=()=>changed() || (!!dir && readOnly(data.tasks[index]) && !needsLogin())
  // What a message to this worker will do, by the same rule that delivers it.
  function inboxNote(row:Fields) {
    const worker=snapshot.tasks.find(t=>t.id===row.task)
    return worker && startsOnMessage(worker)?'Ready · a message starts it':
      row.state==='running'?'Working · messages wait for its next checkpoint':
      ['failed','timed_out','interrupted','no_output'].includes(row.state)?'Stopped · messages wait for a resume':''
  }
  function mode() {
    const row=data.tasks[index]
    return !dir?'':changed()?'Target changed · Esc to reopen':
      panes.has(chat)?'Interactive · Ctrl+X J terminal':
      panes.workerAddress(row)?'Interactive · Ctrl+X J reconnect':
      row.interactive?'Interactive in another terminal':
      needsLogin()?'/login '+row.tool+' to sign in':
      readOnly(row)?(row.task==='leader' && leaderBlockReason(row) || 'Read only'):
      row.type?inboxNote(row):
      row.task!=='leader'?'':row.state==='stale'?'Interrupted · Enter message to continue':
      row.state==='blocked'?'Paused · Enter message to continue':''
  }
  function sidebarRows():Fields[] {
    // The empty leader's onboarding hint is not an assignment.
    const participants=dir?[...data.tasks]:[{...data.tasks[0],goal:undefined}]
    const leader=participants[0]
    if (leader?.task==='leader' && leader.state==='idle' && liveFor(leader)?.streaming)
      participants[0]={...leader,state:'running'}
    return [...participants,...panes.rows(side.focused)]
  }
  const sidebarIndex=(rows:Fields[])=>panes.active.startsWith('@')?rows.findIndex(t=>t.task===panes.active):index
  function sideLines() {
    const rows=sidebarRows()
    return side.render(rows,sidebarIndex(rows),rowCount(),data.fleet,directory,unread,
      task=>dir?liveActivity(snapshot,task,1)[0]:undefined)
  }
  // Decisions this thread can settle: its own, and in the leader's thread everyone's, the leader's first.
  // Without an editor there is nothing else to do in the thread, so a decision cannot be set aside there.
  interface Decision {id:string,from:string,question:string,options:string[]}
  const later=new Set<string>()
  function decisions():Decision[] {
    const row=data.tasks[index]
    if (!dir || changed()) return []
    return data.tasks.filter(t=>t.gate && (t===row || row.task==='leader')).flatMap(t=>{
      const m=(snapshot.mail??[]).find(m=>m.id===t.gate)
      return m?[{id:m.id,from:t.task,question:m.body,options:m.options??[]}]:[]
    })
  }
  // What a person is typing never changes its destination. A decision takes the keyboard from an empty message box
  // only, and once on screen it stays there until it is settled or set aside.
  function deciding() {
    const waiting=decisions().filter(d=>locked() || !later.has(d.id)), talk=conversations.get(chat)
    return waiting.find(d=>d.id===talk?.asked?.id)??(!locked() && talk?.editor.getText()?undefined:waiting[0])
  }
  function decide({id,from}:Decision,chosen:string) {
    resolveGate(dir,id,chosen,nudge)
    notice='Decision recorded for '+from
    refresh()
  }
  // What stands in the editor's place: a list the person asked for, otherwise a decision that is waiting.
  let menu:Choice|undefined
  function choice():Choice|undefined {
    const open=deciding()
    return menu??(open && {id:open.id,title:open.from+' needs your decision',detail:open.question,
      items:open.options.map(option=>({value:option,label:option})),
      hint:open.options.length?'↑↓ choose · Enter confirm · Esc later':'Type your answer · Enter sends it · Esc later',
      pick:guard((answer:string)=>{if (open.options.length || !command(answer)) decide(open,answer)})})
  }
  const parts={sideWidth,get splitAt(){return showSidebar() || side.focused?sidebarMin:Infinity},
    side:panel(sideLines),hint:panel(footer),terminalHint,canInterrupt,
    agents:()=>{
      const team=dir?data.tasks.map(t=>({value:'@'+t.task,label:'@'+t.task,
        description:clean([t.tool,nextLabel(t.state),t.goal].filter(Boolean).join(' · '))})):[]
      return team.concat(localTools().filter(c=>!team.some(t=>t.value==='@'+c.tool)).map(({tool})=>({
        value:'@'+tool,label:'@'+tool,description:panes.has('@'+tool)?'Return to native terminal':'Open native terminal'
      })))
    },
    editable:()=>!reading && !locked(),submit}
  // Merge only for local recall. No shell output or command goes into the mailbox.
  function prompts(talk:Conversation) {
    const to=data.tasks[index]?.task
    const messages=(snapshot.mail??[]).filter(m=>m.from==='user' && m.to===to && ['objective','message'].includes(m.kind))
    return [...messages,...talk.shell.history].sort((a,b)=>String(a.at).localeCompare(String(b.at))).map(m=>m.body)
  }
  function searchPrompts(talk:Conversation) {
    const shell=talk.editor.shellMode
    const history=shell?talk.shell.history.map(e=>e.body):prompts(talk)
    const items=[...new Set(history.reverse())].map(value=>({value,label:clean(value)}))
    if (!items.length) {notice=shell?'No local commands yet':'No prompts yet in this chat';return}
    show({id:'history',title:shell?'Shell history':'Prompt history',search:shell?'Search commands':'Search prompts',items,
      hint:'Ctrl+R next · ↑↓ select · Enter edit · Esc cancel',
      pick:value=>{if (talk===thisChat() && !locked()) talk.editor.setText(value)}})
  }
  function thisChat() {
    let found=conversations.get(chat)
    if (!found) {
      conversations.set(chat,found=conversation(tui,repo,parts))
      for (const prompt of prompts(found)) found.editor.addToHistory(prompt)
    }
    return found
  }
  /** Whether a participant's latest run is still taking steps. */
  function liveFor(row:Fields) {
    if (row.task!=='leader' || row.userStopped) return
    const live=monitor.leader?.stream
    // The persisted reply can arrive before the host's final stream update.
    if (live?.runId) {
      const run=snapshot.leader?.runs.at(-1)
      if (run?.id!==live.runId || run.state!=='running') return
    }
    return live
  }
  const working=(row:Fields)=>!!dir && (row.state==='running' || !!liveFor(row)?.streaming)
  let activeChat:Conversation|undefined, renderedRow:Fields|undefined
  function syncChat() {
    const row=data.tasks[index], talk=thisChat()
    // A new view gives each participant a new row. Editing and navigating
    // within the same view need no mail sort or reads of finished tool logs.
    if (!changed() && (talk!==activeChat || row!==renderedRow)) {
      talk.sync(dir?historyBlocks({snapshot,row,head:data.head},talk.expanded,absent):welcome(draftAgent,options.publish))
      renderedRow=row
    }
    talk.ask(choice())
    talk.editor.placeholder=dir && row.type?'Message @'+row.task+'…':'Ask Fleet anything'
    syncLive(row,talk)
    const marker=unread.get(row.task)
    if (!changed() && !side.focused && talk.scroll.isFollowingEnd && marker) {
      try {
        markRead(dir,row.task,marker)
        unread.delete(row.task)
      } catch { notice='Could not save read marker' }
    }
    return talk
  }
  function syncLive(row:Fields,talk:Conversation) {
    const columns=chatWidth()
    tokenStats=updateLive(talk,{
      snapshot,row,tasks:data.tasks,columns,live:liveFor(row),
      tips:rowCount()>=20 && columns>=68 && !reading && !quietFooter(talk) && !locked(),
      interruptible:canInterrupt()
    })
  }

  // Roster and detail pages
  const board=teamBoard(cmd,()=>({dir,data,snapshot,index,input,notice,confirm,unread,rows:rowCount()}),onKey(boardKey))
  // Holds the keyboard while a thread cannot take a message.
  const lockedChat:Component={...panel(()=>[]),handleInput:onKey(()=>{
    if (changed()) throw Error('Target changed. Esc to reopen.')
    const row=data.tasks[index]
    notice=row.task==='leader' && leaderBlockReason(row) || 'Read only · Esc back to the leader'
  })}
  const terminalLayout=panes.layout(parts,()=>side.focused,()=>chord)
  function focusTarget(talk?:Conversation):Component {
    if (panes.active || side.focused || reading) return lockedChat
    if (!talk) return input?.field??board.focus
    return talk.input??(locked()?lockedChat:talk.editor)
  }
  let deferLeader=!!reconnect && 'name' in reconnect
  function draw() {
    if (deferLeader && !panes.active) {
      deferLeader=false
      bindLive()
    }
    const narrow=side.focused && stdout.columns<sidebarMin
    const terminal=panes.current
    const talk=chat && !terminal && !narrow?syncChat():undefined
    if (activeChat!==talk) {
      activeChat?.setLive()
      activeChat=talk
    }
    tui.setLayoutRoot(narrow?parts.side:terminal?terminalLayout:talk?.root??board.root)
    const target=focusTarget(talk)
    if (!tui.hasOverlay() && target!==tui.getFocusedComponent()) tui.setFocus(target)
    // A list has a highlight, not a caret. The terminal still learns where the highlight is.
    tui.setShowHardwareCursor(!side.focused)
    tui.requestRender()
  }
  function ask(label:string,fields:Omit<Prompt,'field'>) {
    const room=Math.max(8,stdout.columns-16)
    const field=new Input({prompt:truncateToWidth(clean(label),room,'…')+'> '})
    field.onEscape=()=>{input=undefined;draw()}
    field.onSubmit=guard((body:string)=>answer(body))
    input={field,...fields}
  }
  /** Report a failure in the footer instead of losing the dashboard. */
  function guard<T extends unknown[]>(run:(...args:T)=>void) {
    return (...args:T)=>{
      try {run(...args)} catch(e) {if (!(e instanceof Error)) throw e; notice=clean(e)}
      draw()
    }
  }
  function onKey(run:(key:string,ch:string,raw:string)=>void) {
    const act=guard(run)
    return (raw:string)=>{
      // A paste is text for a composer, never a series of shortcuts.
      if (raw.startsWith('\x1b[200~')) return
      act(parseKey(raw)??'',decodePrintableKey(raw)??raw,raw)
    }
  }
  const nudge=monitor.wake
  let resuming:{dir:string,task:string,attempt:string,session:string,pid:number}|undefined
  function stale(error:unknown) {
    notice='Stale: '+clean(error)
    draw()
  }
  function refresh() {
    if (board.reading || confirm || input) return
    if (!dir) {draw();return}
    try {
      const state=read(dir)
      applyView(state,view(dir,undefined,state))
    } catch(e) {stale(e)}
  }
  function applyView(state:Fleet,next:ReturnType<typeof view>) {
    unread=unreadMail(dir,state.mail??[])
    snapshot=state
    index = Math.max(0,next.tasks.findIndex(r=>r.task===data.tasks[index]?.task))
    data = next
    preview()
    if (notice.startsWith('Stale:')) notice = ''
    if (resuming && resuming.dir!==dir) resuming=undefined
    if (resuming) {
      const {task,attempt,session,pid}=resuming
      const target=next.tasks.find(t=>t.task===task)
      if (target?.attempt!==attempt || !alive(pid)) {
        resuming=undefined
        if (notice==='Resume requested · '+task) notice=target?.attempt===attempt?
          'Still paused · inspect fleet status '+task:''
        // Follow only the confirmed continuation, never a replacement assignment.
        const run=state.tasks.find(t=>t.id===task)?.runs.at(-1)
        if (chat && !panes.active && target===next.tasks[index] && run?.resuming && run.requested===session &&
            run.id!==attempt && !thisChat().editor.getText()) openChat(index)
      }
    }
    monitor.observed(next.tasks)
    draw()
  }
  if (reconnect && 'name' in reconnect) {
    enterTerminal(reconnect.name,undefined,reconnect.attempt)
  } else if (reconnect) {
    const next=data.tasks.findIndex(row=>row.task===reconnect.target && row.attempt===reconnect.attempt)
    const address=next>=0 && panes.workerAddress(data.tasks[next])
    if (!address) throw Error('Session already attached elsewhere or terminal closed')
    openChat(next)
    enterTerminal(undefined,address)
  }
  bindLive()
  function restore() {
    for (const talk of conversations.values()) talk.shell.stop(true)
    // A completed turn may already be on disk while its last stream frame is still visible.
    let working=leaderBusy()
    if (working) try {working=read(dir).leader?.state==='running'} catch { /* keep the last known state */ }
    monitor.close()
    leave()
    tui.stop({preserveScreen:true})
    if (working) stdout.write('The leader keeps working. Run fleet --resume '+data.fleet+' to return, or fleet stop leader -f '+data.fleet+' to stop it.\n')
    const local=panes.standalone()
    if (local.length) stdout.write('Still running · '+local.join(', ')+' · reopen Fleet here and use /ps to return or /stop to close.\n')
    const workers=panes.workers()
    if (workers.length) stdout.write((workers.some(k=>k.startsWith('@fork:'))?'Run terminal':'Worker terminal')+' · '+workers.join(', ')+' · fleet --resume '+data.fleet+' then /ps to return or /stop to close.\n')
    if (data.pr) stdout.write(prLink(data.pr)+'\n')
  }
  function quit() {process.exit()}
  process.once("exit",restore)
  stdin.once('end',quit)
  for (const signal of ['SIGTERM','SIGHUP','SIGINT']) process.on(signal,quit)
  let attaching=false
  function attachSession(row:Fields) {
    if (attaching) return
    const {mode,attempt}=attachMode(read(dir),row.task)
    if (attempt!==(row.dispatchId??row.attempt??null)) throw Error('Assignment changed. Reopen the conversation.')
    if (mode==='reconnect') {
      const address=panes.workerAddress(row)
      if (!address) throw Error('Session already attached elsewhere')
      openChat(index)
      return enterTerminal(undefined,address)
    }
    if (mode==='observe' || row.task==='leader' && monitor.leader?.stream.streaming) {
      openChat(index)
      notice='Observing '+row.task+' · task still running'
      return
    }
    void resumeSession(row)
  }
  async function resumeSession(row:Fields) {
    if (panes.size) {notice='Exit embedded terminals before a full-screen attach';draw();return}
    attaching=true
    monitor.pause()
    // A turn that began meanwhile keeps the session. Its only writer is never interrupted for a handover.
    if (row.task==='leader' && monitor.leader && !await monitor.leader.release()) {
      attaching=false
      notice='Observing leader · turn still running'
      monitor.schedule()
      return refresh()
    }
    tui.stop({preserveScreen:true})
    try {
      notice='Returned from '+attach(dir,row.task,row.attempt??null)
    } catch(e) {
      if (!(e instanceof Error)) throw e
      notice=clean(e)
    }
    attaching=false
    tui.start()
    if (row.task==='leader') bindLive()
    monitor.schedule()
    refresh()
    // pi-tui 1.11 never draws again if a frame was waiting when it stopped. A forced frame clears that.
    tui.requestRender(true)
  }
  function startNewRun(goal:string,agent:Route|undefined,fresh=false,images?:DraftImage[]) {
    const opts=fresh?{...options,fleet:undefined,publish:undefined,key:undefined}:{...options,fleet:undefined}
    const draft=!dir && !fresh?conversations.get(chat):undefined
    return openRun(bootstrap(repo,{...opts,multiline:true},goal,agent,undefined,images),draft)
  }
  function clearRun(draft?:Conversation) {
    monitor.close()
    panes.detachWorkers()
    menu=undefined
    later.clear()
    browsedFrom=undefined
    side.reset()
    for (const talk of conversations.values()) if (talk!==draft) talk.shell.stop(true)
    conversations.clear()
    board.reset()
    unread.clear()
    resuming=undefined
    index=0
  }
  /** Keep the current dashboard intact if the requested Run cannot be read. */
  function openRun(next:string,draft?:Conversation) {
    const state=read(next)
    const nextView=view(next,undefined,state)
    clearRun(draft)
    dir=next
    snapshot=state
    data=nextView
    chat=channel(data.tasks[0])
    if (draft) conversations.set(chat,draft)
    present(true)
    bindLive()
    applyView(state,nextView)
  }
  function terminalMenu(stop:boolean) {
    const targets=panes.targets(stop,openChat)
    for (const {key,talk,task} of runningShells()) {
      const entry=talk.shell.history.at(-1)!
      targets.push({label:'! @'+task,description:clean(entry.body.slice(1).trim()),select() {
        const next=data.tasks.findIndex(row=>channel(row)===key)
        if (next<0 || !talk.shell.running || talk.shell.history.at(-1)!==entry) throw Error('Command already finished')
        if (stop) return talk.shell.stop()
        openChat(next)
        talk.scroll.scrollToEnd()
      }})
    }
    if (!targets.length) {notice='No background terminals';return}
    const items=targets.map(({label,description},i)=>({value:String(i),label,description}))
    if (stop) items.unshift({value:'cancel',label:'Cancel',description:'Keep all terminals running'})
    show({id:stop?'stop':'ps',title:stop?'Close a background terminal':'Background terminals',items,
      hint:stop?'↑↓ select · Enter close selected · Esc cancel':'↑↓ select · Enter view · Esc cancel',
      pick:value=>{if (value!=='cancel') targets[Number(value)].select()}})
  }
  function show(choice:Choice) {
    menu={...choice,pick:guard((value:string)=>{menu=undefined;choice.pick(value)})}
  }
  function participant(task:string):Route|undefined {
    return task==='leader'?snapshot.leader?.agent:task==='review'?snapshot.reviewer:snapshot.tasks.find(t=>t.id===task)?.agent
  }
  let inputSequence=0
  function signIn(action:'login'|'logout',tool:Tool,provider:string) {
    const pending=data.tasks.filter(t=>t.failure==='login_required' && t.tool===tool &&
      (!provider || participant(t.task)?.provider===provider) && t.task!=='review' && !t.budgetExhausted &&
      t.attempt && t.session && t.resumable && !t.stale && !t.interactive)
    const original=dir, conversation=chat, request=inputSequence
    const current=()=>request===inputSequence && dir===original && !menu && chat===conversation && chat && !panes.active
    const complete=guard((state:AuthState)=>{
      if (!current()) return
      notice=tool+' · '+state
      if (action!=='login' || !pending.length || !['Signed in','Ready'].includes(state)) return
      show({id:'signed-in',title:'Confirm the same account before resuming',hint:'Enter select · Esc leave paused',
        detail:'Fleet cannot verify account identity. Only continue if the original account is active.',
        items:[{label:'Leave paused',value:''},...pending.map(t=>({label:'Resume '+t.task,value:t.task,description:tool+' · '+t.session}))],
        pick:name=>{
          const target=pending.find(t=>t.task===name)
          if (!target) return
          const pid=background(original,'resume',name,'--attempt',target.attempt,'--session',target.session)
          if (!pid) throw Error('Cannot start resume')
          resuming={dir:original,task:name,attempt:target.attempt,session:target.session,pid}
          notice='Resume requested · '+name
        }})
    })
    function handOff() {
      attaching=true
      monitor.pause()
      tui.stop({preserveScreen:true})
      let ok=false
      try {ok=authenticate(repo,tool,action,provider)}
      finally {
        attaching=false
        tui.start()
        tui.requestRender(true)
        monitor.schedule()
      }
      if (!ok) {notice=tool+' · '+action+' cancelled or failed';return}
      notice=tool+' · checking credentials…'
      void authStatus(repo,tool,provider).then(complete)
    }
    if (action==='logout') return handOff()
    // Reuse an existing login, including one completed outside Fleet. Any input cancels the pending handoff.
    notice=tool+' · checking credentials…'
    void authStatus(repo,tool,provider).then(guard(state=>{
      if (!current()) return
      if (state==='Signed in') complete(state)
      else handOff()
    }))
  }
  function useAgent(agent:Route) {
    checkDrafts()
    resetComposer(agent)
  }
  function pickModel(tool?:string) {
    modelPicker(repo,options,participant('leader'),!!dir,show,useAgent,draw,tool)
  }
  function switchAgent() {
    show(agentPicker({repo,options,tasks:data.tasks,index,tools:localTools(),participant,draw,
      model:pickModel,start:useAgent,open(task) {
        const next=data.tasks.findIndex(t=>t.task===task)
        if (next<0) throw Error('Agent no longer available')
        selectAgent(next)
      }}))
  }
  function checkDrafts() {
    if ([...conversations.values()].some(c=>c.editor.getText())) throw Error('Send or clear drafts before starting a new chat')
  }
  function resetComposer(agent?:Route) {
    clearRun()
    dir=''
    present()
    options={...options,publish:undefined,key:undefined}
    draftAgent=agent??choose(repo,options,true)
    snapshot=emptyRun(draftAgent)
    data=emptyView(draftAgent)
    chat=channel(data.tasks[0])
    draw()
  }
  function submit(text:string) {
    // The editor clears itself first. Put the text back when it could not be sent.
    try {
      const images=thisChat().editor.attachments(text)
      if (images.length && /^[!/]/.test(text)) throw Error('Send images in a chat message, not a command')
      if (text.startsWith('!')) {
        const talk=thisChat()
        talk.shell.run(text,repo,()=>{
          if (attaching) return
          if (conversations.get(chat)!==talk) {if (!talk.shell.running) draw();return}
          renderedRow=undefined
          draw()
        })
        renderedRow=undefined
        talk.scroll.scrollToEnd()
      } else if (text) sendChat(text,images)
      if (text && chat && !recipient.test(text) && !parseCommand(text)?.command.unrecalled) thisChat().editor.addToHistory(text)
    } catch(e) {
      if (!(e instanceof Error)) throw e
      thisChat().editor.setText(text)
      notice=clean(e)
    }
    draw()
  }
  const auth=(action:'login'|'logout')=>(arg:string)=>
    authPicker(repo,action,arg,data.tasks.flatMap(t=>participant(t.task)??[]),show,draw,(tool,provider)=>signIn(action,tool,provider))
  /** What each chat command does here. The registry requires an entry for every command it declares. */
  const handlers:CommandHandlers={
    login:auth('login'),logout:auth('logout'),
    model:()=>pickModel(),
    usage:()=>show(usageView(data.tasks)),
    doctor() {
      const request=inputSequence
      notice='Checking local environment…'
      void diagnostics(repo).then(result=>{
        if (request!==inputSequence) return
        notice=''
        show(result)
        draw()
      },error=>{if (request===inputSequence) {notice=clean(error);draw()}})
    },
    ps:()=>terminalMenu(false),
    stop:()=>terminalMenu(true),
    rename(arg) {
      if (!dir) throw Error('Start or resume a thread before renaming it')
      const save=(value:string)=>{
        snapshot.title=renameRun(dir,value)
        notice='Renamed thread to '+snapshot.title
      }
      if (arg) save(arg)
      else show({id:'rename',title:'Rename thread',items:[],hint:'Enter save · Esc cancel',
        initial:clean(snapshot.title??snapshot.leader?.goal??snapshot.tasks[0]?.goal??data.fleet).trim(),
        pick:save})
    },
    fork(arg) {
      if (!dir) throw Error('Open a saved conversation before forking')
      const row=data.tasks[index], target=arg?arg.replace(/^@/,''):row.task
      if (target===row.task && changed()) throw Error('Worker changed. Reopen the conversation.')
      const fork=newFork(read(dir),target,data.tasks.find(t=>t.task===target)?.attempt)
      enterTerminal(fork.name,undefined,fork.attempt)
    },
    new(arg) {
      if (arg) startNewRun(arg,choose(repo,options),true)
      else resetComposer()
    },
    notify(arg) {
      // Saving a channel sends a test, which can take a few seconds. The result replaces this line.
      notice='Notifications: working…'
      void configure(arg?arg.split(/\s+/):[]).then(text=>{notice=text},e=>{notice=clean(e)}).finally(()=>draw())
    },
    quit:()=>quit(),
    team:()=>leaveChat(),
    agents:()=>switchAgent(),
    sidebar:()=>toggleSidebar(),
    decide() {
      if (!decisions().length) throw Error('No pending decisions')
      later.clear()
      refresh()
    },
    resume() {
      const runs=summaries(location(repo)).filter(r=>r.state!=='unavailable' && (!dir || r.fleet!==data.fleet))
      if (!runs.length) throw Error('No other runs in this repository')
      show({id:'resume',title:'Open a run',search:'Search runs',hint:'↑↓ choose · Enter open · Esc cancel',
        items:runs.map(r=>({value:r.fleet,label:clean(r.title??r.objective??r.fleet),
          description:[nextLabel(r.state),r.tasks?r.done+'/'+r.tasks+' done':'',r.fleet,r.title && r.objective?clean(r.objective):''].filter(Boolean).join(' · ')})),
        pick:name=>openRun(location(repo,name).dir!)})
      draw()
    },
    help() {
      board.commands(index)
      chat=''
      refresh()
    },
    attach() {
      if (!dir) throw Error('No active session to attach yet')
      attachSession(data.tasks[index])
    }
  }
  /** Run a line that is a command, wherever it was typed. Anything else is for whoever the line was typed to. */
  const command=(text:string)=>runCommand(text,handlers)
  const recipient=/^@([a-z0-9-]+)(?:\s+([\s\S]*))?$/i
  function sendChat(text:string,images:DraftImage[]) {
    if (command(text)) return
    if (needsLogin() && !recipient.test(text)) throw Error('Sign in locally · /login '+data.tasks[index].tool)
    if (text.trim()==='@') throw Error('Type @ followed by an agent name')
    const address=recipient.exec(text)
    const name=address?.[1].toLowerCase(), body=address?(address[2]??''):text
    let target=name?data.tasks.findIndex(t=>t.task===name):index
    // Explicit team IDs always win. Never deliver a task by typing into a PTY.
    if (name && target<0) {
      const cli=localTools().find(c=>c.tool===name)
      if (!cli) {
        if (installed.some(c=>c.tool===name)) throw Error('@'+name+' is outside the allowed vendors')
        throw Error('Unknown agent @'+name+' · type @ for available agents')
      }
      if (!body.trim()) return enterTerminal(name)
      if (snapshot.leader?.agent?.tool===name) target=0
      else {
        checkDrafts()
        if (options.model || options.provider) throw Error('Start fleet --agent '+name+' with compatible model settings')
        if (cli.requiresModel) throw Error('Start fleet --agent '+name+' with explicit model settings')
        return startNewRun(body,choose(repo,{...options,agent:name}),!!dir,images)
      }
    }
    const row=data.tasks[target]
    if (address && !body.trim()) return selectAgent(target)
    if (!dir && !draftAgent) throw Error('Choose a leader with /model · /doctor checks installed agents')
    if (!dir) return startNewRun(body,draftAgent,false,images)
    if (address && readOnly(row)) throw Error('@'+row.task+' is read only · ask the leader about this task')
    // Whoever's thread is open gets the message, exactly as if it had been addressed to them by name.
    const worker=snapshot.tasks.find(t=>t.id===row.task)
    if (row.task==='leader') chatSendLeader(dir,body,{transferId:row.transferId??null,images})
    else if (worker) notice='@'+row.task+' · '+directWorker(dir,worker,body,options.timeout??900,images)
    else send(dir,row.task,body,{expected:row.attempt??null,multiline:true,images})
    absent=undefined
    if (address) {
      conversations.get(channel(row))?.editor.addToHistory(body)
      if (!worker) notice='@'+row.task+' · queued'
    }
    if (target===index) thisChat().scroll.scrollToEnd()
    if (row.task==='leader') nudge()
    refresh()
  }
  function leaveChat() {
    panes.blur()
    if (!dir) throw Error('No team yet. Send a message to start.')
    chat=''
    refresh()
  }
  /** Whether the leader has a turn under way that a person can stop. One they already stopped is on its way out. */
  const leaderBusy=()=>!!dir && data.tasks[0]?.task==='leader' && !data.tasks[0].userStopped &&
    (!!monitor.leader?.stream.streaming || data.tasks[0].state==='running')
  function canInterrupt():boolean {
    if (data.tasks[index].task!=='leader' || !leaderBusy() || changed() || reading || shortcutsOpen || chord) return false
    const talk=thisChat()
    return !quietFooter(talk) && !talk.editor.shellMode
  }
  /** Stop one participant's running attempt. Its session stays, so a message or a resume continues it. */
  function stop(row:Fields) {
    // A live turn may be answering before the Run records it as running. Then only the live session has anything to stop.
    const live=row.task==='leader' && row.state!=='running' && !!monitor.leader?.stream.streaming
    const result=live?undefined:control(dir,row.task,{attempt:row.attempt},'stop')
    if (row.task==='leader') monitor.leader?.interrupt()
    notice=row.task==='leader'?'Interrupted · send a message to continue':
      typeof result==='string'?result:result?.next??row.task+' stopped'
    refresh()
  }
  function answer(body:string) {
    const {to,gate,options:offered}=input!
    input=undefined
    if (!body.trim() || !gate) return
    // A number picks the option in that position, unless an option is that very text.
    const choices=offered??[], typed=body.trim()
    const chosen=!choices.includes(typed) && /^[1-9]$/.test(typed) && choices[Number(typed)-1] || body
    decide({id:gate,from:to!,question:'',options:choices},chosen)
  }
  // Keys that mean the same whatever part of a chat has the focus. Everything else belongs to the editor.
  function chatKey(raw:string):boolean {
    const talk=thisChat(), {scroll}=talk, k=parseKey(raw)
    if (reading) {
      if (k==='escape' || k==='ctrl+t' || k==='ctrl+c') reading=false
      else if (k==='up' || k==='down') scroll.scrollBy(k==='up'?-1:1)
      return true
    }
    if (shortcutsOpen) {
      shortcutsOpen=false
      if (raw==='?' || k==='escape') return true
    } else if (raw==='?' && !talk.asked && !talk.field.getText()) {shortcutsOpen=true;return true}
    if (k==='f2') {
      const target=quietFooter(talk)?undefined:footerTarget()
      if (target) focusSidebar(target.row,target.pending)
      return true
    }
    if (k==='ctrl+o' || k==='f4') {
      const row=data.tasks[index]
      const owner=row.task==='leader'?snapshot.leader:snapshot.tasks.find(t=>t.id===row.task)
      talk.toggleSteps(chatWidth(),working(row)?owner?.runs.at(-1)?.id:undefined)
      renderedRow=undefined
      return true
    }
    if (k==='ctrl+v' && !talk.asked && !locked() && !talk.editor.shellMode) {
      void talk.editor.paste().catch(error=>{if (activeChat===talk) notice=clean(error)}).finally(()=>draw())
      return true
    }
    if (k==='ctrl+r') {
      if (menu?.id==='history') talk.choices?.handleInput('\x1b[B')
      else if (!talk.asked && !locked()) searchPrompts(talk)
      return true
    }
    if (!talk.asked && talk.editor.shellMode) {
      if (k==='tab') return true
      if (k==='escape') {talk.editor.setText('');return true}
    }
    if (k==='ctrl+t' && !talk.asked) {reading=true;return true}
    if (!talk.choices && talk.field.isShowingAutocomplete()) return false
    if (k==='left' && !talk.input && !talk.asked && !talk.field.getText()) {
      focusSidebar(data.tasks[index])
      return true
    }
    if (talk.withdrawn && (k==='enter' || k==='escape')) {talk.dismiss();return true}
    // Explicit menus can use one-key shortcuts. A decision can arrive while typing.
    const open=choice()
    if (open && k==='escape' && (menu || !locked())) {
      if (menu) menu=undefined
      else {
        talk.setAside()
        for (const d of decisions()) later.add(d.id)
      }
      return true
    }
    if (open && thisChat().choices) {
      if (k==='tab' || k==='shift+tab') return true
      const picked=open.id!=='history' && !talk.filtering && /^[1-9]$/.test(raw)?open.items[Number(raw)-1]:undefined
      if (picked) {
        // A decision may have appeared between keystrokes. Only Enter commits it.
        if (!menu) talk.highlight(Number(raw)-1)
        else open.pick(picked.value)
        return true
      }
      if (k!=='escape') return false
    }
    // Escape stops or steps back, and never opens another screen: it interrupts the leader's turn, reopens a thread
    // whose participant changed, and returns from a worker to the leader.
    if (k==='escape') {
      const row=data.tasks[index], leader=data.tasks[0]?.task==='leader'
      if (changed()) openChat(index)
      else if (row.task==='leader') {if (canInterrupt()) stop(row)}
      else if (leader) openChat(0)
      else leaveChat()
      return true
    }
    if (k==='ctrl+d' && !talk.field.getText()) {quit();return true}
    if (k==='tab' && canQueue(talk)) {
      talk.editor.handleInput('\r')
      return true
    }
    if ((k==='alt+left' || k==='alt+right') && !talk.asked && !talk.field.getText()) {
      if (data.tasks.length<2) return true
      board.expand()
      selectAgent((index+(k==='alt+right'?1:-1)+data.tasks.length)%data.tasks.length)
      return true
    }
    // Up and Down belong to the editor: they move through a draft and recall what was sent before.
    // With no editor on screen they scroll the thread, as PgUp and PgDn always do.
    if ((k==='up' || k==='down') && locked() && !talk.input) {
      scroll.scrollBy(k==='up'?-1:1)
      return true
    }
    return false
  }
  // Ctrl+C backs out one step at a time: the draft, then the leader's turn, then the dashboard on a second press.
  let leaving=false
  function cancel(again:boolean) {
    const field=chat?thisChat().field:undefined
    const talk=conversations.get(chat)
    if (talk?.shell.running && !talk.asked) talk.shell.stop()
    else if (field?.getText()) field.setText('')
    else if (chat && data.tasks[index].task==='leader' && !changed() && leaderBusy()) stop(data.tasks[index])
    else if (again) quit()
    else {
      leaving=true
      notice='Press Ctrl+C again to quit · agents keep working'
    }
  }
  tui.addInputListener(raw=>{
    if (isKeyRelease(raw) || tui.hasOverlay()) return
    if (attaching) return {consume:true}
    inputSequence++
    const again=leaving
    leaving=false
    notice=''
    const key=parseKey(raw)
    if (chat && !reading && (chord || key==='ctrl+x' || /^\x18[ajf]$/i.test(raw))) {
      const next=raw.replace(/^\x18/,'').toLowerCase()
      if (!chord && key==='ctrl+x') {chord=true;draw();return {consume:true}}
      chord=false
      if (next==='a') {
        if (side.focused) leaveSidebar()
        else {
          shortcutsOpen=false
          menu=undefined
          const rows=sidebarRows()
          focusSidebar(rows[sidebarIndex(rows)])
        }
      } else if (next==='f') {
        leaveSidebar()
        menu=undefined
        if (data.tasks[0].task==='leader') openChat(0)
        else if (panes.active.startsWith('@')) panes.blur()
        else leaveChat()
      } else if (next==='j' && !side.focused && !menu) {
        if (panes.active) panes.blur()
        else guard(enterTerminal)()
      } else if (key!=='escape') {
        const active=panes.current
        if (active) active.input('\x18'+raw)
        else {draw();return}
      }
      draw()
      return {consume:true}
    }
    if (chat && side.focused) {
      guard(()=>{
        if (key==='t') {leaveSidebar();leaveChat()}
        else if (key==='ctrl+c') leaveSidebar()
        else {
          const rows=sidebarRows()
          side.key(raw==='?'?'?':key??'',rows,next=>{
            if (next<data.tasks.length) {
              browsedFrom=undefined
              selectAgent(next)
            } else {
              const key=rows[next].task
              leaveSidebar()
              enterTerminal(key.slice(1),panes.address(key))
            }
          })
          if (side.focused) preview()
          else leaveSidebar()
          // Text has nowhere to go while the list has the keyboard. Say how to reach the conversation.
          if (side.focused && raw!=='?' && !/[\x00-\x1f\x7f]/.test(raw)) {
            const row=rows.find(t=>t.task===side.selected)
            if (row) notice='Press Enter to open '+(row.task.startsWith('@')?'':'@')+row.task+', then type'
          }
        }
      })()
      return {consume:true}
    }
    const screen=panes.current
    if (screen) {screen.input(raw);return {consume:true}}
    if (!reading && key==='ctrl+c') {
      if (chat && menu) {menu=undefined;draw();return {consume:true}}
      guard(()=>cancel(again))()
      return {consume:true}
    }
    if (!chat) return
    let taken=true
    guard(()=>{taken=chatKey(raw)})()
    return taken?{consume:true}:undefined
  })
  /** What each team view key does here. The table requires an entry for every key it declares. */
  const teamActions:TeamActions={
    quit:()=>quit(),
    fold() {
      if (data.tasks[0].task!=='leader') return
      board.toggle()
      index=0
    },
    next() {
      const next=data.tasks.findIndex((t,i)=>i>index && attention(t))
      const target=next<0?data.tasks.findIndex(attention):next
      if (target>=0) {board.expand(); index=target}
      else notice='No pending decisions'
    },
    help:()=>board.help(),
    inbox:()=>board.inbox(),
    details:()=>board.details(),
    logs:()=>board.output(false),
    diff:()=>board.output(true),
    refreshPr() {
      if (refreshing) return
      refreshing=true
      notice='Refreshing PR'
      const child=spawn(process.execPath,[cli,
        'pr','--repo',repo,'-f',data.fleet],{stdio:'ignore'})
      child.on('error',()=>{notice='Cannot start PR refresh'})
      child.on('close',code=>{
        refreshing=false
        notice=code===0?'PR refreshed':'Refresh failed. Run fleet pr for details.'
        refresh()
      })
    },
    openPr() {
      if (!data.pr) return
      background(dir,'pr','open')
      notice='Opening '+data.pr.url
    },
    decide() {
      const row=data.tasks[index]
      if (!row.gate) throw Error('No decision pending')
      const choices:string[]=(snapshot.mail??[]).find(m=>m.id===row.gate)?.options??[]
      ask('Decide '+row.task+(choices.length?' ['+choices.slice(0,9).map((o,i)=>(i+1)+' '+o).join(' / ')+']':''),
        {to:row.task,gate:row.gate,options:choices})
    },
    chat:()=>openChat(index),
    attach:()=>attachSession(data.tasks[index]),
    resume:()=>confirmAttempt('resume'),
    stop:()=>confirmAttempt('stop')
  }
  function confirmAttempt(action:'resume'|'stop') {
    const row=data.tasks[index]
    if (!row.attempt || row.tool==='native' || row.task==='review') notice = 'No managed CLI attempt. Use the native host for native tasks.'
    else if (action==='stop' && (row.phase??row.state)!=='running' && !row.stale) notice='No running attempt'
    else if (action==='resume' && (!row.resumable || row.gate)) notice='No stopped session to resume'
    else confirm=action
  }
  function boardKey(k:string,ch:string,raw:string) {
    const row=data.tasks[index], action=teamAction(k,ch,cmd==='tui')
    // Leaving works from every page and prompt of the view.
    if (action==='quit') return teamActions.quit()
    if (confirm) {
      const action=confirm
      confirm=''
      if (k!=='y' || !row.attempt) return
      if (action==='stop') return stop(row)
      const args=[cli,action,row.task,'--repo',repo,'-f',data.fleet,'--attempt',row.attempt]
      const child=spawn(process.execPath,args,{stdio:['ignore','ignore','pipe'],detached:true})
      let error=''
      child.stderr.on('data',b=>{error+=b})
      child.on('error',e=>{notice=clean(e);draw()})
      child.on('close',code=>{notice=error || row.task+(code===0?' returned':' failed, check logs');refresh()})
      notice='Requested one resume for '+row.task
      return
    }
    const selection=board.navigate(raw,k)
    if (selection!==undefined) {index=selection;return}
    if (board.reading) {
      if (k!=='escape') return
      const from=board.close()
      return from===undefined?refresh():openChat(from)
    }
    if (cmd==='tui' && k==='escape') return openChat(index)
    if (action) return teamActions[action]()
  }
  // The terminal says what its colours are after the first frame, and again when its theme changes. What was drawn
  // without them is drawn again.
  function retheme(colors:TerminalColors) {
    adopt(colors)
    for (const talk of conversations.values()) talk.restyle()
    draw()
  }
  const askColors=()=>void tui.queryTerminalColors({timeoutMs:1000,onLateReply:retheme}).then(retheme)
  tui.onTerminalColorSchemeChange(askColors)
  tui.setTerminalColorSchemeNotifications(true)
  tui.start()
  askColors()
  draw()
}
