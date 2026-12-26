import {useContext,useMemo,useRef,useState,type PointerEvent} from 'react'
import {Minus,Plus,Move,MapPin,BoxSelect} from 'lucide-react'
import Markdown,{type Components} from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize from 'rehype-sanitize'
import {Button} from './Button'
import {UI} from './api'
import {selectedText,bounds,csvRows,getMarkdownPreviewBlockRange,position,relative,type Anchor,type Mark,type Note,type Point} from './review'

export const raw=(path:string)=>'/api/file-raw?path='+encodeURIComponent(path)
type Review={path:string;notes:Note[];comment:(a:Anchor)=>void}
export function Figure({image,path,notes,comment,first,alt}:{image:string;first?:number;alt?:string}&Review){
  const [zoom,scale]=useState(1),[mode,pick]=useState('pan'),[offset,pan]=useState({x:0,y:0})
  const [box,draw]=useState<Mark>()
  const start=useRef<{anchor:Point;delta:Point}|null>(null)
  const point=(e:PointerEvent<HTMLSpanElement>)=>position(e.currentTarget.getBoundingClientRect(),e.clientX,e.clientY)
  const marks=notes.filter(n=>n.mark?.image===image&&n.path===path&&n.first===first)
  function mark(m:Mark,i:number){
    return <span className="mark" key={i} style={{left:m.x*100+'%',top:m.y*100+'%',width:m.width*100+'%',height:m.height*100+'%'}}>
      <b>{i+1}</b></span>
  }
  return <span className="figure">
    <span className="bar">
      <Button icon={Minus} label="Zoom out" onClick={()=>scale(Math.max(.5,zoom/1.25))}/>
      <Button icon={Plus} label="Zoom in" onClick={()=>scale(Math.min(10,zoom*1.25))}/>
      <Button icon={Move} label="Pan image" active={mode==='pan'} onClick={()=>pick('pan')}/>
      <Button icon={MapPin} label="Place pin" active={mode==='pin'} onClick={()=>pick('pin')}/>
      <Button icon={BoxSelect} label="Draw box" active={mode==='box'} onClick={()=>pick('box')}/>
      <Button word="Fit" label="Reset zoom" onClick={()=>{scale(1);pan({x:0,y:0})}}/>
    </span>
    <span className="canvas">
      <span className="plane" style={{transform:`translate(${offset.x}px,${offset.y}px) scale(${zoom})`,cursor:mode==='pan'?'grab':'crosshair'}}
        onPointerDown={e=>{
          start.current={anchor:point(e),delta:{x:e.clientX-offset.x,y:e.clientY-offset.y}}
          e.currentTarget.setPointerCapture?.(e.pointerId)
        }}
        onPointerMove={e=>{
          if(!start.current)return
          const {anchor,delta}=start.current
          if(mode==='pan')pan({x:e.clientX-delta.x,y:e.clientY-delta.y})
          if(mode==='box')draw(bounds(anchor,point(e),image))
        }}
        onPointerCancel={()=>{start.current=null;draw(undefined)}}
        onPointerUp={e=>{
          if(!start.current)return
          const {anchor}=start.current
          start.current=null;draw(undefined)
          if(mode!=='pan')comment({path,first,last:first,quote:alt||image,mode:'Figure',
            mark:bounds(anchor,mode==='pin'?anchor:point(e),image)})
        }}>
        <img draggable={false} alt={alt||image} src={raw(image)}/>
        {marks.map((n,i)=>mark(n.mark!,i))}{box&&mark(box,marks.length)}
      </span>
    </span>
    {marks.map((m,i)=><small key={m.id}>{i+1}. {m.text}</small>)}
  </span>
}

export function MarkdownReview({text,path,notes,comment}:Review&{text:string}){
  const ui=useContext(UI)
  const components=useMemo(()=>{
    const lines=text.split('\n')
    const blocks:Components={
      img:({node,alt,src})=>{
        const image=relative(path,String(src||''))
        return image?<Figure {...{image,path,alt,notes,comment}} first={node?.position?.start.line}/>:<span>{alt}</span>
      },
      a:({href,children})=>{
        const local=relative(path,href||'')
        return local?<a href={'?review='+encodeURIComponent(local)} onClick={e=>{e.preventDefault();ui.file(local)}}>{children}</a>:
          <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
      }
    }
    for(const Tag of ['p','li','pre','table','h1','h2','h3','blockquote'] as const){
      const renderer:Components['p']=({node,children})=>{
        const rail=useRef<HTMLSpanElement>(null)
        const range=getMarkdownPreviewBlockRange(node)
        if(!range)return <Tag>{children}</Tag>
        const {startLine:first,endLine:last}=range
        const button=<span ref={rail} className="rail" onMouseDown={e=>e.preventDefault()}>
          <Button icon={Plus} label={'Comment on lines '+first+'–'+last} onClick={()=>comment({path,first,last,
            mode:'Markdown',quote:selectedText(rail.current?.parentElement)||lines.slice(first-1,last).join('\n')})}/>
        </span>
        return Tag==='li'?<li className="blockNote">{children}{button}</li>:
          <div className="blockNote"><Tag>{children}</Tag>{button}</div>
      }
      Object.assign(blocks,{[Tag]:renderer})
    }
    return blocks
  },[text,path,notes,comment,ui.file])
  return <div className="markdown"><Markdown components={components} remarkPlugins={[remarkGfm]}
    rehypePlugins={[rehypeRaw,rehypeSanitize]}>{text}</Markdown></div>
}
export function Lines({text,path,comment,mode}:{text:string;path:string;mode:string;comment:Review['comment']}){
  const [start,select]=useState<number>()
  const lines=text.split('\n')
  return <div className="lines">
    {start!=null&&<div className="bar">From line {start+1} · choose end
      <Button word="Cancel" label="Cancel range" onClick={()=>select(undefined)}/></div>}
    {lines.map((line,i)=><div className="sourceLine" data-prefix={mode==='Diff'?line[0]:''} key={i}>
      <label><input type="radio" name={'range'+path} checked={start===i} onChange={()=>select(i)}/>{i+1}</label>
      <code>{line}</code>
      <Button icon={Plus} label={'Comment through line '+(i+1)} onClick={()=>{
        const first=Math.min(start??i,i)+1,last=Math.max(start??i,i)+1
        comment({path,first,last,mode,quote:lines.slice(first-1,last).join('\n')});select(undefined)
      }}/>
    </div>)}
  </div>
}
export function CSV({text}:{text:string}){
  const rows=useMemo(()=>csvRows(text),[text]),[page,go]=useState(0)
  return <>
    <table><tbody>{rows.slice(page*50,page*50+50).map((row,i)=><tr key={i}>{row.map((cell,j)=><td key={j}>{cell}</td>)}</tr>)}</tbody></table>
    <div className="bar"><Button word="Back" label="Previous rows" disabled={!page} onClick={()=>go(page-1)}/>
      <Button word="Next" label="Next rows" disabled={(page+1)*50>=rows.length} onClick={()=>go(page+1)}/></div>
  </>
}
