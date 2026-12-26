import {isDeepStrictEqual} from 'node:util'
import {Box,CombinedAutocompleteProvider,Container,Editor,fuzzyFilter,HStack,Input,Loader,Markdown,ScrollView,SelectList,Spacer,Text,TruncatedText,VStack,
  parseKey,renderFakeCursor,truncateToWidth,visibleWidth,type Component,type MarkdownTheme,type SelectItem,type TUI} from '@earendil-works/pi-tui'
import {LocalShell} from './shell.ts'
import {imageMarker,readPaste} from './clipboard.ts'
import type {DraftImage} from '../store/images.ts'
import {clean,prose} from './format.ts'
import {fleetBadge,roles,surface,subdued,selectedCommand} from './theme.ts'
import {slashCommands} from './commands.ts'

const plain=(text:string)=>text, {strong,muted,accent,warn}=roles
// pi-tui draws a block cursor in an editor that does not have the keyboard. These are the marks around it.
const blockCursor=renderFakeCursor('\0').split('\0')
/** One line of a patch in the colours a terminal diff uses. */
export const tint=(line:string)=>line.startsWith('+')?roles.ok(line):line.startsWith('-')?roles.bad(line):line.startsWith('@@')?accent(line):line
const listTheme={selectedPrefix:accent,selectedText:accent,description:muted,scrollInfo:muted,noMatch:muted}
// Print link targets: agent text must not hide where a link goes.
const theme:MarkdownTheme={heading:strong,link:accent,linkUrl:muted,code:accent,codeBlock:plain,codeBlockBorder:muted,quote:muted,
  quoteBorder:muted,hr:muted,listBullet:accent,bold:strong,italic:roles.italic,strikethrough:roles.struck,underline:roles.underline,
  showLinkUrls:true,highlightCode:(code,lang)=>code.split('\n').map(lang==='diff'?tint:plain)}
/** Hang a mark in the margin of a component that is drawn two columns in, so its text wraps clear of the mark.
 *  Unchanged lines come back as the same array, which is how whatever holds this knows to keep its own. */
function marked(mark:string,inner:Component):Component {
  let from:readonly string[]|undefined, lines:string[]=[]
  return {invalidate:()=>inner.invalidate?.(),render(width) {
    const next=inner.render(width)
    if (next!==from) {
      lines=[...from=next]
      if (lines[0]?.startsWith('  ')) lines[0]=mark+' '+lines[0].slice(2)
    }
    return lines
  }}
}
/** Set a component on the shaded surface, across the whole width. */
function band(inner:Component):Component {
  const box=new Box(0,1,surface)
  box.addChild(inner)
  return box
}
const rule=(n:number)=>'─'.repeat(Math.max(0,n))
function welcome(block:Block,tui:TUI) {
  const body=new Text(prose(block.body),0,0)
  return panel(width=>{
    const title=strong(accent(prose(block.head)))
    const badge=fleetBadge()
    const size=visibleWidth(badge[0]), room=width-size-4
    // Leave room for the composer and footer. Never cut the badge or a publication notice in half.
    const available=tui.terminal.rows-7
    if (available>=badge.length && room>=visibleWidth(title)) {
      const copy=[title,...body.render(room)]
      const tagline='Your agents. One terminal.'
      if (room>=visibleWidth(tagline) && copy.length+2<=badge.length) copy.splice(1,0,muted(tagline),'')
      if (copy.length<=badge.length) {
        const top=Math.floor((badge.length-copy.length)/2)
        return badge.map((line,i)=>'  '+line+'  '+(copy[i-top]??''))
      }
    }
    const lines=[title,...body.render(width)]
    return width>=size && available>=badge.length+1+lines.length?[...badge,'',...lines]:lines
  })
}

/** A rounded frame with a title set into its top edge. It holds what Fleet itself says, apart from the conversation. */
function framed(title:string,inner:Component):Component {
  return {invalidate:()=>inner.invalidate?.(),render(width) {
    const w=Math.min(width,80)-4
    if (w<12) return [muted(truncateToWidth(title,width,'')),...inner.render(width)]
    const name=truncateToWidth(title,w-2,'')
    return [muted('╭─ ')+strong(name)+muted(' '+rule(w-1-visibleWidth(name))+'╮'),
      ...inner.render(w).map(line=>muted('│')+' '+line+' '.repeat(Math.max(0,w-visibleWidth(line)))+' '+muted('│')),
      muted('╰'+rule(w+2)+'╯')]
  }}
}
// Each line is styled by itself, so wrapping one cannot carry its style into the next.
const faint=(text:string)=>prose(text).split('\n').map(muted).join('\n')
// Shell variables such as $HOME are not math.
const markdown=(text:string)=>new Markdown(text,2,0,theme,undefined,{renderLatex:false})

/** A component whose lines are computed on every frame. */
export function panel(lines:(width:number)=>string[]):Component {
  return {invalidate() {},
    render:width=>lines(width).map(line=>visibleWidth(line)>width?truncateToWidth(line,width,''):line)}
}

/** A late block is a message nobody has read yet. It is shown below the live reply.
 *  A framed block is Fleet's own notice, with its head as the title. A quiet block records work done, and stays
 *  in the background. */
export interface Block {id:string,head:string,body:string,images?:number[],shell?:string,markdown?:boolean,mine?:boolean,late?:boolean,frame?:boolean,quiet?:boolean,foldableRun?:string,error?:boolean}
function highlightImages(text:string,indices?:number[]) {
  return indices?.length?text.replace(/\[Image #(\d+)\]/g,(marker,n)=>indices.includes(Number(n))?accent(marker):marker):text
}
/** Something to settle, shown where the person types. With no items the answer is typed, in a field of its own:
 * a message being written and an answer being written never share a draft. */
export interface Choice {id:string,title:string,detail?:string,initial?:string,placeholder?:string,search?:string,current?:string,items:SelectItem[],hint:string,pick:(value:string)=>void}
export interface Parts {side:Component,sideWidth:number,splitAt:number,hint:Component,
  terminalHint?:(room:number)=>string,
  canInterrupt?:()=>boolean,
  agents?:()=>SelectItem[],editable:()=>boolean,submit:(text:string)=>void}

// Like Pi's model selector, keep the search field focused while arrows move through matches.
class SearchPicker extends Input {
  readonly capturesViewportInput=true
  private choice:Choice
  private list:SelectList
  constructor(choice:Choice) {
    super({prompt:'  / ',placeholder:choice.search,placeholderStyle:muted})
    this.choice=choice
    this.list=this.matches('')
  }
  private matches(query:string) {
    const {items,current,pick}=this.choice
    const filtered=query?fuzzyFilter(items,query,item=>item.label+' '+(item.description??'')):items
    const rows=filtered.map((item,i)=>({value:item.value,get description(){return item.description},label:(query || this.choice.id==='history'?'':(i+1)+'. ')+prose(item.label)}))
    const visible=Math.max(1,Math.min(7,(process.stdout.rows??24)-11))
    const list=new SelectList(rows,visible,{...listTheme,noMatch:()=>muted('  No matches')})
    if (!query && current) list.setSelectedIndex(Math.max(0,items.findIndex(item=>item.value===current)))
    list.onSelect=item=>pick(item.value)
    return list
  }
  override handleInput(raw:string) {
    const key=parseKey(raw)
    if (key && ['up','down','pageUp','pageDown','enter'].includes(key)) return this.list.handleInput(raw)
    const previous=this.getValue()
    super.handleInput(raw)
    if (previous!==this.getValue()) this.list=this.matches(this.getValue().trim())
  }
  override render(width:number) {return [...super.render(width),...this.list.render(width)]}
}

// Pi handles selection, paging and truncation. Keep command completion synchronous
// so a fast Enter cannot submit a partial command before suggestions arrive.
class Composer extends Editor {
  private images:DraftImage[]=[]
  private pendingPaste?:Promise<void>
  async paste() {
    const previous=this.pendingPaste
    this.disableSubmit=true
    const next=this.pendingPaste=(async()=>{
      if (previous) await previous.catch(()=>{})
      if (!this.focused) return
      const data=await readPaste()
      if (!this.focused || this.shellMode) return
      if (typeof data==='string') return this.insertTextAtCursor(prose(data))
      const text=this.getText()
      let index=(this.images.at(-1)?.index??0)+1
      while (text.includes(imageMarker(index))) index++
      this.images.push({...data,index})
      const {line,col}=this.getCursor()
      const afterName=!line && /^@[a-z0-9-]+$/i.test(text.slice(0,col))
      this.insertTextAtCursor((afterName?' ':'')+imageMarker(index))
    })()
    try {
      await next
    } finally {
      if (this.pendingPaste===next) {this.pendingPaste=undefined;this.disableSubmit=false}
    }
  }
  attachments(text:string) {
    return this.images.filter(image=>text.includes(imageMarker(image.index)))
      .sort((a,b)=>text.indexOf(imageMarker(a.index))-text.indexOf(imageMarker(b.index)))
  }
  literal=false
  placeholder='Ask Fleet anything'
  fitsBelow?:(width:number,rows:number)=>boolean
  agents?:()=>SelectItem[]
  private commands?:SelectList
  private confirmQuit=false
  override onChange=(text:string)=>{
    // Pi clears the editor immediately before calling onSubmit. Let submission claim the images first.
    if (this.images.length) queueMicrotask(()=>{this.images=this.images.filter(i=>this.getText().includes(imageMarker(i.index)))})
    this.commands=undefined
    if (this.literal) return
    const token=text.slice(1).toLowerCase()
    this.confirmQuit=false
    let items:SelectItem[]
    if (this.agents && /^@[a-z0-9-]*$/i.test(text)) {
      items=this.agents().filter(item=>item.value.startsWith('@'+token))
      items.sort((a,b)=>Number(b.value==='@'+token)-Number(a.value==='@'+token))
    } else if (/^\/[a-z]*$/i.test(text)) {
      let matches=slashCommands.filter(c=>c.name.startsWith(token))
      if (!matches.length) matches=fuzzyFilter(slashCommands,token,c=>c.name)
      this.confirmQuit=matches[0]?.name==='quit' && token!=='quit'
      items=matches.map(c=>({value:'/'+c.name,label:'/'+c.name,description:c.description}))
    } else return
    if (!items.length) return
    const rows=Math.max(1,Math.min(8,(process.stdout.rows??24)-9))
    this.commands=new SelectList(items,rows,{...listTheme,
      selectedText:line=>(this.confirmQuit?'  ':'› ')+line.slice(2)
    },{maxPrimaryColumnWidth:15})
  }
  // Decision answers share the editor but never interpret a leading bang.
  get shellMode() {return !!this.agents && this.getText().trimStart().startsWith('!')}
  private menu() {return this.commands && this.getCursor().col===this.getText().length?this.commands:undefined}
  override get capturesViewportInput() {return !!this.menu() || super.capturesViewportInput}
  override isShowingAutocomplete() {return !!this.menu() || super.isShowingAutocomplete()}
  override handleInput(raw:string) {
    const key=parseKey(raw)
    if (this.images.length && (key==='backspace' || key==='delete')) {
      const {line,col}=this.getCursor()
      const text=this.getLines()[line]
      const image=this.images.find(i=>key==='backspace'?text.slice(0,col).endsWith(imageMarker(i.index)):
        text.startsWith(imageMarker(i.index),col))
      if (image) {
        for (const _ of imageMarker(image.index)) super.handleInput(raw)
        return
      }
    }
    // A large paste can hide a command behind Pi's paste marker. Reveal it before execution.
    if (this.agents && parseKey(raw)==='enter' && !this.shellMode) {
      const expanded=this.getExpandedText()
      if (expanded.trimStart().startsWith('!')) {this.setText(expanded);return}
    }
    const menu=this.menu()
    if (menu) {
      const k=parseKey(raw)
      if (k==='escape') {this.commands=undefined;return}
      if (k==='up' || k==='down' || k==='pageUp' || k==='pageDown') {
        this.confirmQuit=false
        return menu.handleInput(raw)
      }
      if (k==='enter' || k==='tab') {
        if (this.confirmQuit && k==='enter') return
        this.setText(menu.getSelectedItem()!.value+' ')
        if (k==='tab') return
      }
    }
    super.handleInput(raw)
  }
  protected override renderTopBorder(width:number,hidden:number) {
    return hidden?super.renderTopBorder(width,hidden):' '.repeat(width)
  }
  protected override renderBottomBorder(width:number,hidden:number) {
    return hidden?super.renderBottomBorder(width,hidden):' '.repeat(width)
  }
  override render(width:number) {
    // A cursor says where typing goes. Without the keyboard this editor shows none, and the terminal's own cursor,
    // which an input method follows, stays wherever the focus is.
    const lines=this.focused?super.render(width):super.render(width).map(line=>blockCursor.reduce((text,mark)=>text.replaceAll(mark,''),line))
    const prompt=this.shellMode?warn(strong('$ ')):strong('❯ ')
    if (width>=5 && lines[1]?.startsWith('  ')) lines[1]=(this.focused?prompt:muted('› '))+lines[1].slice(2)
    // Leave pi-tui's real and simulated cursors in place. Only replace trailing padding.
    if (this.focused && !this.getText() && width>=12) {
      const hint=truncateToWidth(this.placeholder,width-4,'…')
      lines[1]=lines[1].slice(0,-(width-3))+muted(hint)+' '.repeat(width-3-visibleWidth(hint))
    }
    const indices=this.images.map(i=>i.index)
    const shade=this.focused?surface:subdued
    const shaded=lines.map(line=>shade(highlightImages(line,indices)))
    // Use Pi's below-editor placement while there is space. At the bottom
    // of the screen open upward so the IME cursor stays on the prompt.
    const menu=this.menu()
    if (menu) {
      const items=menu.render(width).map(line=>line.startsWith('› ')?
        selectedCommand(line,'',' '.repeat(Math.max(0,width-visibleWidth(line)))):line)
      if (this.fitsBelow?.(width,shaded.length+items.length)) shaded.push(...items)
      else shaded.unshift(...items)
    }
    return shaded
  }
}

/** One thread with its own draft and reading position, which survive switching to another participant. */
export function conversation(tui:TUI,cwd:string,parts:Parts) {
  // As in Pi's interactive mode, queue previews and status have their own
  // space above the editor. Only conversation content belongs to ScrollView.
  const log=new Container(), live=new Container(), stream=new Container()
  const waiting=new Container()
  // A turn in progress: what has been said so far, then the steps under way, then one line that shows it is alive.
  const liveText=markdown(''), commentary=new Text('',2,0), liveSteps=new Text('',4,0)
  const loader=new Loader(tui,plain,plain,'',{frames:[muted('•'),'•'],intervalMs:450})
  loader.setPaddingX(0)
  loader.stop()
  let lastText='', queued=0
  live.addChild(liveText)
  live.addChild(marked(muted('·'),commentary))
  live.addChild(liveSteps)
  // Saved messages end with a spacer. Live output needs the loader's own gap.
  let working=false, hasProgress=false, tip='', inlineStatus=''
  let detail=''
  // Pi updates editor focus and completion after the key listener. Check Esc at render time.
  function statusDetail() {
    const text=parts.canInterrupt?.()?[detail,'esc to interrupt'].filter(Boolean).join(' · '):detail
    return text?' ('+text+')':''
  }
  // A streaming answer takes the loader's place with the same trailing spacer as a saved reply.
  live.addChild(panel(()=>inlineStatus?['']:[]))
  const status=panel(width=>{
    if (!working) return []
    const rows=loader.render(width).slice(hasProgress?0:1,2)
    const line=rows.length-1
    rows[line]=rows[line].trimEnd()+statusDetail().split(/(esc)(?= to interrupt)/).map((part,i)=>i%2?strong(part):muted(part)).join('')
    const hint=parts.terminalHint?.(width-visibleWidth(rows[line])-3)
    if (hint) rows[line]+=muted(' · '+hint)
    if (tip && visibleWidth(tip)<=width) rows.push(tip)
    return [...rows,'']
  })
  stream.addChild(log)
  stream.addChild(live)
  const scroll=new ScrollView(stream,{follow:'end',primary:true,scrollbar:'hidden'})
  const composer=(agents?:Parts['agents'],literal=false)=>{
    const field=new Composer(tui,{borderColor:muted,selectList:listTheme},{paddingX:2})
    if (literal) {field.literal=true;return field}
    field.setAutocompleteMaxVisible(5)
    field.agents=agents
    const files=new CombinedAutocompleteProvider([],cwd)
    // Only a leading recipient is Fleet syntax. Leave inline @files and paths to Pi.
    field.setAutocompleteProvider(agents?{
      getSuggestions:(lines,line,col,options)=>field.shellMode || line===0 && /^@[a-z0-9-]*$/i.test(lines[0].slice(0,col))?
        Promise.resolve(null):files.getSuggestions(lines,line,col,options),
      applyCompletion:files.applyCompletion.bind(files),
      shouldTriggerFileCompletion:files.shouldTriggerFileCompletion.bind(files)
    }:files)
    return field
  }
  const editor=composer(parts.agents), shell=new LocalShell()
  // A choice waits where the person types: it takes the editor's place until it is settled or set aside.
  const asking=new Container(), heading=new Text('',0,0), hint=new Text('',2,0), edge=panel(w=>[warn(rule(w))])
  let asked:Choice|undefined, choices:SelectList|SearchPicker|undefined, answer:Composer|undefined, withdrawn=false
  // An answer set aside half written is kept with its question.
  const drafts=new Map<string,string>()
  editor.onSubmit=parts.submit
  editor.fitsBelow=(width,rows)=>rows+log.render(width).length+live.render(width).length+
    status.render(width).length+waiting.render(width).length+parts.hint.render(width).length<=tui.terminal.rows
  const dock=new VStack([
    {component:status},
    {component:waiting},
    {component:asking,visible:()=>!!asked},
    {component:editor,minSize:3,visible:()=>!asked && parts.editable()},
    {component:parts.hint}
  ])
  // Only a full transcript needs room for the first progress line and the
  // spinner to come and go without scrolling the last message back and forth.
  stream.addChild(panel(width=>{
    if (hasProgress || asked || !parts.editable() || editor.isShowingAutocomplete()) return []
    const remaining=tui.terminal.rows-log.render(width).length-(inlineStatus?live.render(width).length:0)
    return remaining<=0 || remaining<dock.render(width).length+2?['','']:[]
  }))
  const root=new HStack([
    {component:parts.side,basis:parts.sideWidth,shrink:0,visible:v=>v.width>=parts.splitAt},
    // Let Pi measure the transcript at its natural height and shrink only
    // the scroll view once the conversation reaches the terminal bottom.
    {component:new VStack([
      {component:scroll,minSize:1},
      {component:dock,shrink:0}
    ]),basis:0,grow:1}
  ])
  // Keep a finished message's component, so a refresh neither parses nor wraps it again.
  let shown=new Map<string,{block:Block,box:Container}>()
  const expanded=new Set<string>()
  return {root,editor,scroll,expanded,shell,
    get inlineStatus() {return inlineStatus && inlineStatus+statusDetail()},
    get showingLoader() {return working},
    get queued() {return queued},
    toggleSteps(width:number,active?:string) {
      // At the prompt target the newest turn. When reading back, target the first visible recap.
      let target=scroll.isFollowingEnd?active:undefined
      if (!target) {
        let y=0
        for (const {block,box} of shown.values()) {
          if (y>=scroll.scrollTop+scroll.viewportHeight) break
          y+=box.render(width).length
          if (y<=scroll.scrollTop || !block.foldableRun) continue
          target=block.foldableRun
          if (!scroll.isFollowingEnd) break
        }
      }
      target??=active
      if (target && !expanded.delete(target)) expanded.add(target)
    },
    /** The choice on screen. */
    get asked() {return asked},
    /** The list of choices, while one is shown. It takes the keyboard. */
    get choices() {return choices},
    highlight(index:number) {
      if (choices instanceof SelectList) choices.setSelectedIndex(index)
    },
    get filtering() {return choices instanceof SearchPicker && !!choices.getValue()},
    /** What takes the keyboard in the editor's place: a list to pick from or the field an answer is typed in. */
    get input() {return choices??answer},
    /** The field being typed in. */
    get field() {return answer??editor},
    /** Whether the answer on screen has lost its question. It stays until the person dismisses it. */
    get withdrawn() {return withdrawn},
    dismiss() {answer?.setText('')},
    /** Put away what is being answered, so that asking for it again finds the answer as it was left. */
    setAside() {
      if (asked && answer && !withdrawn) drafts.set(asked.id,answer.getText())
      answer?.setText('')
    },
    ask(choice?:Choice) {
      if (choice?.id===asked?.id) return
      // An answer being typed is never swapped for something else under the person's hands. It says that nobody is
      // waiting for it any more, and stays until they dismiss it.
      if (answer?.getText() && asked?.initial===undefined) {
        withdrawn=true
        heading.setText(warn('◆ ')+strong('This is no longer waiting for an answer'))
        hint.setText(muted('Nothing was sent · Enter or Esc to dismiss'))
        return
      }
      asked=choice
      choices=answer=undefined
      withdrawn=false
      asking.clear()
      if (!choice) return
      heading.setText(warn('◆ ')+strong(prose(choice.title)))
      hint.setText(muted(choice.hint))
      asking.addChild(edge)
      asking.addChild(heading)
      if (choice.detail) asking.addChild(new Text(prose(choice.detail),2,0))
      if (choice.items.length) {
        if (choice.search) choices=new SearchPicker(choice)
        else {
          choices=new SelectList(choice.items.map((item,i)=>({...item,label:(i+1)+'. '+prose(item.label)})),9,listTheme)
          choices.onSelect=item=>choice.pick(item.value)
        }
        asking.addChild(choices)
        asking.addChild(hint)
      } else {
        asking.addChild(hint)
        answer=composer(undefined,choice.initial!==undefined)
        answer.placeholder=choice.placeholder??(choice.initial!==undefined?'Thread name':'Type your answer')
        answer.setText(choice.initial??drafts.get(choice.id)??'')
        drafts.delete(choice.id)
        answer.onSubmit=text=>{if (text.trim()) choice.pick(text)}
        asking.addChild(answer)
      }
    },
    sync(blocks:Block[]) {
      const next=new Map<string,{block:Block,box:Container}>()
      const pending:Block[]=[]
      log.clear()
      for (const block of shell.merge(blocks)) {
        if (block.late) {pending.push(block);continue}
        const old=shown.get(block.id)
        if (old && isDeepStrictEqual(old.block,block)) {
          next.set(block.id,old)
          log.addChild(old.box)
          continue
        }
        const box=new Container()
        if (block.id==='welcome') box.addChild(welcome(block,tui))
        else if (block.shell) {
          box.addChild(new Text(warn(prose(block.head)),0,0))
          if (block.body) box.addChild(new Text(block.body,2,0))
          box.addChild(new Text((block.error?roles.bad:muted)('Local · '+block.shell),2,0))
        } else {
          const said=block.error?marked(roles.bad('■'),new Text(roles.bad(prose(block.body)),2,0)):
            block.markdown?markdown(prose(block.body)):
            block.mine?band(marked(strong('❯'),new Text(highlightImages(prose(block.body),block.images),2,0))):
            block.quiet?new Text(faint(block.body),4,0):new Text(prose(block.body),0,0)
          if (block.frame) box.addChild(framed(prose(block.head),said))
          else {
            if (block.head) box.addChild(new Text(muted(prose(block.head)),0,0))
            box.addChild(said)
          }
        }
        box.addChild(new Spacer(1))
        next.set(block.id,{block,box})
        log.addChild(box)
      }
      shown=next
      // Bound the preview even when a long paste or several follow-ups arrive.
      queued=pending.length
      waiting.clear()
      for (const block of pending.slice(-2))
        waiting.addChild(new TruncatedText(muted(block.head+' · ')+clean(block.body),2))
    },
    /** Draw everything again after the theme changed: a finished message keeps the colours it was drawn in. */
    restyle() {stream.invalidate()},
    /** Show a turn in progress: the reply so far, the steps under way, and one line that says what is happening now
     *  with whatever else is worth knowing after it. Nothing happening ends it. */
    setLive(now='',notes:string[]=[],{steps=[],text='',progress='',shortcut}:{
      steps?:string[],text?:string,progress?:string,shortcut?:[key:string,action:string]
    }={}) {
      // Markdown.setText invalidates Pi's render cache even for identical text.
      if (lastText!==text) {
        lastText=text
        liveText.setText(prose(text))
      }
      hasProgress=!!progress || steps.length>0
      commentary.setText(prose(progress))
      liveSteps.setText(steps.length?faint(steps.join('\n')):'')
      tip=shortcut?muted('  └ ')+strong(roles.tip('Tip:'))+muted(shortcut[0].startsWith('/')?' Use ':' Press ')+roles.ok(shortcut[0])+muted(' to '+shortcut[1]+'.'):''
      detail=notes.map(prose).join(' · ')
      const label=prose(now)
      inlineStatus=text && !hasProgress?label:''
      const showLoader=!!now && !inlineStatus
      if (showLoader) loader.setMessage(muted(label))
      if (showLoader===working) return
      working=showLoader
      if (working) loader.start()
      else loader.stop()
    }}
}
export type Conversation=ReturnType<typeof conversation>
