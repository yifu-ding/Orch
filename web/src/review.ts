export type Point={x:number;y:number}
export type Mark=Point & {width:number;height:number;image:string}
export type Anchor={path:string;first?:number;last?:number;quote:string;mark?:Mark;mode:string}
export type Note=Anchor & {text:string;id:string}

export function relative(path:string,src:string){
  try{
    const url=new URL(src,'https://workspace.invalid/'+path.replace(/^\//,''))
    if(!src||url.origin!=='https://workspace.invalid')return ''
    return decodeURIComponent(url.pathname.slice(1))
  }catch{return ''}
}
export function position(rect:DOMRect,x:number,y:number):Point{
  const clamp=(n:number)=>Math.min(1,Math.max(0,n))
  return {x:clamp((x-rect.left)/rect.width),y:clamp((y-rect.top)/rect.height)}
}
export function bounds(a:Point,b:Point,image:string):Mark{
  return {image,x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width:Math.abs(b.x-a.x),height:Math.abs(b.y-a.y)}
}
export function locationOf(a:Anchor){
  const m=a.mark
  const line=a.first?' lines '+a.first+(a.last!==a.first?'–'+a.last:''):''
  const coords=m?' · '+m.image+' '+(m.width||m.height?'box':'pin')+' '+[m.x,m.y,m.width,m.height].map(n=>n.toFixed(4)).join(', '):''
  return a.path+' · '+a.mode+line+coords
}
export function batch(notes:Note[]){
  return [...new Set(notes.map(n=>n.path))].map(path=>notes.filter(n=>n.path===path).map(n=>
    [locationOf(n),'> '+n.quote.replaceAll('\n','\n> '),n.text].join('\n')).join('\n\n')).join('\n\n')
}
// Ported from Orca editor/markdown-preview/review/markdown-preview-block-model.ts
type PositionNode={position?:{start:{line:number};end:{line:number}}}
export function getMarkdownPreviewBlockRange(node?:PositionNode){
  const startLine=node?.position?.start?.line
  const endLine=node?.position?.end?.line
  if(!Number.isInteger(startLine)||!Number.isInteger(endLine))return null
  if(typeof startLine!=='number'||typeof endLine!=='number'||startLine<1)return null
  return {startLine,endLine:Math.max(startLine,endLine)}
}

export function csvRows(text:string){
  const rows:string[][]=[]
  let row:string[]=[],field='',quoted=false
  for(let i=0;i<text.length;i++){
    const ch=text[i]
    if(ch==='"'){
      if(quoted&&text[i+1]==='"'){field+='"';i++}
      else quoted=!quoted
    }else if(!quoted&&(ch===','||ch==='\n')){
      row.push(field);field=''
      if(ch==='\n'){rows.push(row);row=[]}
    }else if(ch!=='\r')field+=ch
  }
  if(row.length||field)rows.push([...row,field])
  return rows
}

export function selectedText(container?:Element|null){
  const selection=window.getSelection()
  if(!container||!selection?.rangeCount||selection.isCollapsed)return ''
  return container.contains(selection.getRangeAt(0).commonAncestorContainer)?selection.toString():''
}
