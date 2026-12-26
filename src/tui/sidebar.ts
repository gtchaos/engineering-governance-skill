import {CURSOR_MARKER,sliceByColumn,visibleWidth} from '@earendil-works/pi-tui'
import type {Fields} from '../types.ts'
import {clean} from './format.ts'
import {mark,nextLabel,working} from './words.ts'
import {identityTitle,paint,selectedCommand,statusMark,subdued} from './theme.ts'

export const sideWidth=34
const width=sideWidth-3
const muted=(s:string)=>paint(s,'muted')
const strong=(s:string)=>paint(s,'strong')
function clip(s:string,w=width) {
  const text=clean(s)
  return visibleWidth(text)>w?sliceByColumn(text,0,w-1,true)+'…':text
}
const pad=(s:string)=>s+' '.repeat(Math.max(0,width-visibleWidth(s)))

const preview=3
const states=['Working','Ready','Inactive']
export function sidebarStatus(t:Fields) {
  if (t.interactive) return 'Ready'
  if (t.userStopped) return 'Inactive'
  if (working(t.state)) return 'Working'
  return ['idle','ready','pending','claimed'].includes(t.state)?'Ready':'Inactive'
}
type Entry={key:string,group:string,total:number,row?:Fields}

// Keep the highlight separate from the open chat. Browsing must not mark messages read.
export class Sidebar {
  focused=false
  private cursor=''
  private first=0
  private pending=false
  private byAgent=false
  private help=false
  private expanded=new Set<string>()
  // Headers are not selectable. The keyboard and screen share the same ordered rows and controls.
  private list(rows:Fields[],active=this.cursor) {
    const filtered=this.pending?rows.filter(t=>t.attention):rows
    const groups=Map.groupBy(filtered,t=>this.byAgent?t.tool||'Unknown':sidebarStatus(t))
    const entries:Entry[]=[]
    // Keep agent headers in team order as their tasks start and finish.
    for (const group of this.byAgent?groups.keys():states) {
      const items=groups.get(group)
      if (!items) continue
      if (this.byAgent) items.sort((a,b)=>states.indexOf(sidebarStatus(a))-states.indexOf(sidebarStatus(b)))
      const key='#'+this.byAgent+':'+this.pending+':'+group
      const total=items.length
      // Direct switches and status changes can land beyond a collapsed preview.
      if (items.findIndex(t=>t.task===active)>=preview) this.expanded.add(key)
      for (const row of this.expanded.has(key)?items:items.slice(0,preview))
        entries.push({key:row.task,group,total,row})
      if (total>preview) entries.push({key,group,total})
    }
    return entries
  }
  reset() {this.blur();this.first=0;this.expanded.clear()}
  /** The participant under the highlight. A group's "show more" row is nobody. */
  get selected() {return this.cursor}
  focus(row:Fields,pending=false) {
    this.focused=true
    this.cursor=row.task
    this.pending=pending
  }
  blur() {this.focused=this.pending=this.help=false}
  key(k:string,rows:Fields[],open:(index:number)=>void) {
    if (this.help) {this.help=false;return}
    if (k==='escape') {this.blur();return}
    if (k==='?') {this.help=true;return}
    if (k==='ctrl+g') {
      this.byAgent=!this.byAgent
      this.first=0
      if (!rows.some(t=>t.task===this.cursor)) this.cursor=this.list(rows)[0]?.key??''
      return
    }
    if (k==='right' || k==='left' || k==='tab') {
      this.pending=k==='tab'?!this.pending:k==='right'
      this.first=0
      this.cursor=this.list(rows,'')[0]?.key??''
      return
    }
    const list=this.list(rows)
    if (!list.length) return
    const at=list.findIndex(t=>t.key===this.cursor)
    if (k==='enter') {
      if (at<0) return
      const {row,key,group}=list[at]
      if (row) {this.blur();open(rows.indexOf(row));return}
      const start=list.findIndex(t=>t.group===group)
      if (this.expanded.delete(key)) this.cursor=list[start].key
      else {
        this.expanded.add(key)
        this.cursor=this.list(rows)[start+preview].key
      }
      return
    }
    const next=k==='home'?0:k==='end'?list.length-1:k==='up'?at-1:k==='down'?at+1:at
    this.cursor=list[Math.max(0,Math.min(next,list.length-1))].key
  }
  render(rows:Fields[],current:number,height:number,run:string,path:string,unread:Map<string,string>,activity:(task:string)=>string|undefined) {
    const focused=this.focused
    const active=focused?this.cursor:rows[current]?.task
    const list=this.list(rows,active)
    const tab=(s:string,on:boolean)=>on?paint(' '+s+' ','selected'):muted(' '+s+' ')
    const lines=[
      strong('Command Center')+muted(this.byAgent?'  Agent':'  Status')+(focused?muted('  ^G'):''),
      tab('All '+rows.length,!this.pending)+'  '+tab('Needs you '+rows.filter(t=>t.attention).length,this.pending)+muted('  ›'),
      muted('─'.repeat(width))]
    const folder=visibleWidth(path)>width-5?'…/'+path.split('/').at(-1):path
    if (height>=12) lines.push(muted(clip(folder,width-4)))
    const room=Math.max(1,height-lines.length-1)
    const shade=(s:string)=>focused?selectedCommand(pad(s),'',''):subdued(pad(s))
    // Only read live logs for visible rows.
    const body:(()=>string)[]=[]
    const headers=new Map<number,string>()
    let top=0,bottom=0
    const goals=!this.byAgent && list.length*3+new Set(list.map(e=>e.group)).size<=room
    for (const [i,{key,group,total,row:t}] of list.entries()) {
      const selected=key===active
      const start=body.length
      if (group!==list[i-1]?.group) {
        const title=strong(clip(group,width-10)+' '+total)
        headers.set(start,title)
        body.push(()=>title)
      }
      if (!t) {
        const label=this.expanded.has(key)?'Show less':'Show more ('+(total-preview)+')'
        body.push(()=>selected?shade('›   '+label):muted('    '+label))
      } else {
        body.push(()=>{
          const dot=statusMark(mark(t.state,!!t.attention,unread.has(t.task)),selected && focused)
          const name=clip(this.byAgent && t.goal?t.goal:t.task,width-4)
          const prefix=(selected?'› ':'  ')+dot+' '
          // The terminal's cursor is hidden here but still placed on the highlight, where an input method looks for it.
          return selected?(focused?CURSOR_MARKER:'')+shade(prefix+name):prefix+identityTitle(run,t.task,name)
        })
        if (room>=3) body.push(()=>{
          const busy=t.state==='running' && (t!==rows[current] || focused)?activity(t.task):undefined
          const state=t.interactive?'interactive':t.userStopped?'stopped':t.state==='running'?'working':nextLabel(t.state) || 'unknown'
          const model=t.model!=='?'?t.model:''
          const role=t.task==='leader'?'Leader':t.task==='review'?'Review':t.type==='verify'?'Verify':'Worker'
          const detail=this.byAgent?[state,t.goal && t.task,busy||model]:[state,t.task!=='@'+t.tool && t.tool,model||role]
          const text=busy && !this.byAgent?busy:detail.filter(Boolean).join(' · ')
          const second='    '+clip(this.pending && t.attention || text[0].toUpperCase()+text.slice(1),width-4)
          return selected?shade(second):muted(second)
        })
        if (goals && t.type && t.goal) body.push(()=>muted('    '+clip(t.goal,width-4)))
      }
      if (selected) {top=start;bottom=body.length}
    }
    this.first=Math.max(0,Math.min(Math.max(this.first,bottom-room),top,body.length-room))
    if (this.help) {
      lines.push(...['↑↓ move · Enter open / expand','← All · → Needs you','^G group by status / agent','Home / End jump','t team · Esc back'].map(muted))
    } else if (!list.length) lines.push(muted('  Nothing needs you'))
    else {
      const arrows=(this.first?'↑':'')+(this.first+room<body.length?'↓':'')
      if (arrows) {
        // Keep the count visible when the first group's heading has scrolled off.
        const header=[...headers.keys()].findLast(i=>i<=this.first)
        const pinned=header!==undefined && header<this.first?headers.get(header):undefined
        lines[lines.length-1]=(pinned??muted(height>=12?clip(folder,width-4):'─'.repeat(width-4)))+muted(' '+arrows)
      }
      lines.push(...body.slice(this.first,this.first+room).map(draw=>draw()))
    }
    const footer=this.help?strong('?')+' close':focused?strong('enter')+muted(' open · ')+strong('esc')+muted(' back · ')+strong('?')+muted(' help'):strong('^X A')+muted(' focus Command Center')
    return Array.from({length:height},(_,i)=>{
      const line=i===height-1?footer:lines[i]??''
      return pad(line)+muted(' │ ')
    })
  }
}
