import{o as e}from"./rolldown-runtime-CRPlNszT.js";import{EWt as t,Sq as n,bq as r,gq as i,mq as a,wq as o,yq as s}from"./index-GVRCK9Qs.js";import{t as c}from"./plugin-panel-design-tokens-D_4IkLkS.js";var l=e(t(),1),u=[`https://cdn.jsdelivr.net`,`https://unpkg.com`,`https://cdnjs.cloudflare.com`,`https://esm.sh`,`https://fonts.googleapis.com`,`https://fonts.gstatic.com`],d=`'unsafe-inline' data: blob: ${u.join(` `)}`,f=`data: blob: ${u.join(` `)}`,p=`'unsafe-inline' data: blob:`,m=`data: blob:`,h=/^[A-Za-z0-9+/=_-]{16,128}$/;function g(e){let t=e.allowExternalOrigins?d:e.scriptNonce&&h.test(e.scriptNonce)?`'nonce-${e.scriptNonce}'`:`'none'`,n=e.allowExternalOrigins?d:p,r=e.allowExternalOrigins?f:m;return[`default-src 'none'`,`script-src ${t}`,`style-src ${n}`,`font-src ${r}`,`img-src ${r}`,`connect-src 'none'`,`frame-src 'none'`,`child-src 'none'`,`worker-src 'none'`,`object-src 'none'`,`media-src 'none'`,`manifest-src 'none'`,`form-action 'none'`]}var _=[...g({allowExternalOrigins:!0}),`base-uri 'none'`].join(`; `);[...g({allowExternalOrigins:!0}),`base-uri about:`].join(`; `);var v=[`--muted-foreground`,`--border`,`--chart-1`],y=[...v,`--chart-2`,`--chart-3`,`--chart-4`,`--chart-5`],b=new Set([`--background`,...y]),x=[255,255,255,1],S=[0,0,0,1];function C([e,t,n]){return[Math.round(e),Math.round(t),Math.round(n),1]}function w(e,t,n,r){let a=i(x,t)>=i(S,t)?x:S,o=a,c=0;for(let l=0;l<=100;l+=2)for(let u of[a,t]){let a=l===0?e:C(s(u,e,l));if(i(a,t)<n)continue;let d=Math.min(...r.map(e=>i(a,e)));if(d>=1.2)return a;d>c&&(o=a,c=d)}return o}function T(e){let t=a(e[`--background`]);if(!t||t[3]!==1)return e;let o={...e},s=[];for(let c of y){let l=a(e[c]);if(!l)continue;let u=r(l,t),d=C(u),f=c===`--muted-foreground`||c===`--border`?4.5:3,p=v.includes(c),m=w(d,t,f,p?s:[]);c===`--border`?o[`--diagram-line`]=n(m):(m!==d||i(u,t)<f)&&(o[c]=n(m)),p&&s.push(m)}return o}var E=`
:where(
  svg :is(.lifeline, .actor-line, .connector, [marker-start], [marker-end]),
  svg:has(marker, [stroke-dasharray][stroke*="--chart-1"], [stroke-dasharray][stroke*="--muted-foreground"]) :is(line, path, polyline)
):where([stroke*="--border"]) { stroke: var(--diagram-line) }`,D=/^--[a-z0-9-]+$/;function O(e){let t=[`color-scheme:${e.colorScheme===`dark`?`dark`:`light`}`],n=e.colorScheme===`dark`?T(e.tokens):e.tokens;for(let[e,r]of Object.entries(n)){let n=r.replaceAll(/[{}<>;\\]/g,``).trim();D.test(e)&&n.length>0&&t.push(`${e}:${n}`)}let r=e.colorScheme===`dark`&&n[`--diagram-line`]?E:``;return`:root{${t.join(`;`)}}${r}`}var k=`<base href="about:srcdoc">`,A=`orca-chat-visual:`,j=`orca-visual-size`,M=`orca-visual-open-link`,N=`orca-visual-theme`,P=`orca-visual-ping`,F=`orca-visual-pong`,I=`orca-visual-reader-scroll`,L=5e3,R=4e3,z=2048,B=[...c,`--chart-1`,`--chart-2`,`--chart-3`,`--chart-4`,`--chart-5`],V=`html{background:var(--background);color:var(--foreground);font-family:var(--font-sans);font-size:14px;line-height:1.5}html:not(.orca-visual-capped){scrollbar-width:none}html:not(.orca-visual-capped)::-webkit-scrollbar{display:none}body{margin:0}code,pre,kbd,samp{font-family:var(--font-mono)}`;function H(){let e=new Uint8Array(16);return crypto.getRandomValues(e),Array.from(e,e=>e.toString(16).padStart(2,`0`)).join(``)}function U(e){let t=e.theme.colorScheme===`dark`?`dark`:`light`,n=e.allowExternalOrigins===!0,r=n?null:H(),i=n?_:function(e){return[...g({allowExternalOrigins:!1,scriptNonce:e}),`base-uri 'none'`].join(`; `)}(r??void 0),a=r?`<script nonce="${r}">`:`<script>`;return`<!doctype html>
<html class="${t}">
<head>
<meta charset="utf-8">
${k}
<meta http-equiv="Content-Security-Policy" content="${i}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style id="orca-visual-theme">${O(e.theme)}</style>
<style>${V}</style>
${a}${function(e){return`(function () {
'use strict'
var cs = document.currentScript
if (cs) { cs.removeAttribute('nonce'); try { cs.nonce = '' } catch (_) {} }
var cspMeta = document.querySelector('meta[http-equiv="Content-Security-Policy"]')
if (cspMeta && cspMeta.parentNode) cspMeta.parentNode.removeChild(cspMeta)
var C = ${JSON.stringify({channel:e,size:j,link:M,theme:N,ping:P,pong:F,scroll:I,maxHeight:R})}
var host = window.parent
function send(message) {
  message.channel = C.channel
  try { host.postMessage(message, '*') } catch (_) {}
}
// Containment: a visual is a document, never a browsing context. The host also refuses navigation.
if (window.navigation && typeof window.navigation.addEventListener === 'function') {
  window.navigation.addEventListener('navigate', function (event) {
    if (!event.hashChange && event.cancelable) event.preventDefault()
  })
}
// Keep open configurable for visual declarations; the iframe sandbox blocks popups.
try { window.open = function () { return null } } catch (_) {}
// Remove WebRTC constructors from this window's top realm (isolated visuals also block child scripts via nonce CSP).
var rtcNames = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection']
for (var r = 0; r < rtcNames.length; r++) {
  try { Object.defineProperty(window, rtcNames[r], { value: undefined, writable: false, configurable: false }) } catch (_) {}
}
document.addEventListener('click', function (event) {
  var node = event.target
  while (node && node.nodeType !== 1) node = node.parentNode
  var anchor = node && node.closest ? node.closest('a[href]') : null
  if (!anchor) return
  var href = anchor.getAttribute('href') || ''
  if (href.charAt(0) === '#') return
  event.preventDefault()
  if (!event.isTrusted) return
  var url
  try { url = new URL(href, document.baseURI) } catch (_) { return }
  if (url.protocol === 'http:' || url.protocol === 'https:') send({ type: C.link, url: url.href })
}, true)
document.addEventListener('submit', function (event) { event.preventDefault() }, true)
// Only the host window may restyle the visual, or ask whether this document still runs the shell.
var themeStyle = document.getElementById('orca-visual-theme')
window.addEventListener('message', function (event) {
  var data = event.data
  if (event.source !== host || !data || data.channel !== C.channel) return
  if (data.type === C.ping) return send({ type: C.pong, id: data.id })
  if (data.type !== C.theme || typeof data.css !== 'string' || !themeStyle) return
  themeStyle.textContent = data.css
  document.documentElement.classList.toggle('dark', data.colorScheme === 'dark')
  measure(true)
})
function wheelCanLeaveVisual(event) {
  var path = event.composedPath()
  for (var i = 0; i < path.length; i++) {
    var node = path[i]
    if (node.nodeType !== 1) continue
    var style = window.getComputedStyle(node), overflow = style.overflowY
    if (node !== document.scrollingElement && overflow !== 'auto' && overflow !== 'scroll' && overflow !== 'overlay') continue
    if (style.overscrollBehaviorY === 'contain' || style.overscrollBehaviorY === 'none') return false
    if (overflow === 'hidden' || overflow === 'clip') continue
    var remaining = node.scrollHeight - node.clientHeight
    var top = /flex/.test(style.display) && style.flexDirection === 'column-reverse' ? -remaining : 0
    if (remaining > 0 && (event.deltaY < 0 ? node.scrollTop > top + 1 : node.scrollTop < top + remaining - 1)) return false
  }
  return true
}
window.addEventListener('wheel', function (event) {
  if (event.ctrlKey || !event.deltaY || !wheelCanLeaveVisual(event)) return
  setTimeout(function () {
    if (!event.defaultPrevented) send({ type: C.scroll, input: 'wheel', deltaY: event.deltaY })
  }, 0)
}, { capture: true, passive: true })
window.addEventListener('touchmove', function () { send({ type: C.scroll, input: 'touch' }) }, { capture: true, passive: true })
// The transcript never hears a press here; like a press on chat text, it makes the view the reader's.
window.addEventListener('pointerdown', function (event) { if (event.isTrusted) send({ type: C.scroll, input: 'press' }) }, { capture: true, passive: true })
// Promote inlined data:/blob: lazy images so below-fold stacked images decode without scrolling.
function promoteEagerImages() {
  var imgs = document.querySelectorAll('img[loading]')
  for (var i = 0; i < imgs.length; i++) {
    var img = imgs[i], src = (img.getAttribute('src') || '').trim(), srcset = img.getAttribute('srcset') || ''
    if (/^(?:data|blob):/i.test(src) || /(?:^|[\\s,])(?:data|blob):/i.test(srcset)) { img.loading = 'eager'; img.removeAttribute('loading') }
  }
}
// Height: report the document's own height whenever layout changes; the host fits the frame.
var reported = -1, pending = false
function measure(force) {
  pending = false
  promoteEagerImages()
  if (window.innerWidth === 0) return window.addEventListener('resize', schedule, { once: true })
  var docEl = document.documentElement, body = document.body, height = docEl.getBoundingClientRect().height
  // Handle html { height: 100% } overflow without looping on a viewport-height body's own padding/border/margin.
  if (docEl.scrollHeight > docEl.clientHeight) {
    var skip = false
    if (body) {
      var bs = window.getComputedStyle(body), box = body.getBoundingClientRect().height
      var chrome = (parseFloat(bs.paddingTop) || 0) + (parseFloat(bs.paddingBottom) || 0) + (parseFloat(bs.borderTopWidth) || 0) + (parseFloat(bs.borderBottomWidth) || 0)
      var margin = (parseFloat(bs.marginTop) || 0) + (parseFloat(bs.marginBottom) || 0)
      skip = (chrome > 0 || margin > 0) && Math.abs((bs.boxSizing === 'border-box' ? box : box - chrome) - docEl.clientHeight) <= 1 && docEl.scrollHeight <= box + margin + 1
    }
    if (!skip) height = Math.max(height, docEl.scrollHeight)
  }
  if (body && body.scrollHeight > body.clientHeight) height = Math.max(height, body.getBoundingClientRect().height + (body.scrollHeight - body.clientHeight))
  height = Math.ceil(height)
  if (height > C.maxHeight) docEl.classList.add('orca-visual-capped')
  if ((force === true || height !== reported) && height > 0) { reported = height; send({ type: C.size, height: height }) }
}
function schedule() {
  if (pending) return
  pending = true
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(function () { measure(false) })
  else setTimeout(function () { measure(false) }, 16)
}
if (typeof ResizeObserver === 'function') {
  var observer = new ResizeObserver(schedule)
  observer.observe(document.documentElement)
  document.addEventListener('DOMContentLoaded', function () { if (document.body) observer.observe(document.body) })
}
// Content that overflows a fixed-size body changes no observed box, so watch the content too.
if (typeof MutationObserver === 'function') {
  document.addEventListener('DOMContentLoaded', function () { if (document.body) new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true }) })
}
document.addEventListener('load', schedule, true)
document.addEventListener('error', schedule, true)
document.addEventListener('DOMContentLoaded', schedule)
window.addEventListener('load', schedule)
if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedule)
})()`}(e.channel)}<\/script>
</head>
${e.html}`}function W(e,t){if(typeof e!=`object`||!e||!(`channel`in e)||e.channel!==t||!(`type`in e))return null;if(e.type===`orca-visual-size`){let t=`height`in e?e.height:void 0;return typeof t==`number`&&Number.isFinite(t)&&t>0?{kind:`size`,height:t}:null}if(e.type===`orca-visual-reader-scroll`){let t=`input`in e?e.input:void 0;if(t===`touch`||t===`press`)return{kind:`reader-scroll`,input:t};let n=`deltaY`in e?e.deltaY:void 0;return t===`wheel`&&typeof n==`number`&&Number.isFinite(n)&&n!==0?{kind:`reader-scroll`,input:t,deltaY:n}:null}if(e.type===`orca-visual-open-link`){let t=`url`in e?e.url:void 0;if(typeof t!=`string`||t.length>z)return null;try{let e=new URL(t);return e.protocol===`http:`||e.protocol===`https:`?{kind:`open-link`,url:e.href}:null}catch{}}return null}function G(e,t){if(typeof e!=`object`||!e||!(`channel`in e)||!(`type`in e)||e.channel!==t||e.type!==`orca-visual-pong`)return null;let n=`id`in e?e.id:void 0;return typeof n==`number`&&Number.isSafeInteger(n)?n:null}function K(e){return Math.min(R,Math.max(80,Math.round(e)))}function q(e,t){return{type:P,channel:t,id:e}}function J(e,t){return{type:N,channel:t,css:O(e),colorScheme:e.colorScheme}}var Y={"--background":[`--chat-canvas`,`--background`],"--foreground":[`--chat-foreground`,`--foreground`],"--font-mono":[`--chat-code-font-family`,`--font-mono`]};function X(e){let t=e??document.documentElement,n=getComputedStyle(t),r=function(e){let t=e?.closest(`[data-native-chat-scheme]`)?.getAttribute(`data-native-chat-scheme`);return t===`light`||t===`dark`?t:document.documentElement.classList.contains(`dark`)?`dark`:`light`}(e),i={};for(let e of B)if(e===`--font-sans`)i[e]=n.fontFamily;else for(let t of Y[e]??[e]){let s=n.getPropertyValue(t).trim();if(s.length>0){let t=r===`dark`&&b.has(e)&&!a(s)?o(s):null;i[e]=t?`rgba(${t.join(`,`)})`:s;break}}return{colorScheme:r,tokens:i}}function Z(e){let[t,n]=l.useState(()=>X(e.current));return l.useEffect(()=>{let t=``,r=()=>{let r=X(e.current),i=function(e){return JSON.stringify(e)}(r);i!==t&&(t=i,n(r))};r();let i=new MutationObserver(r),a=new Set([document.documentElement]);for(let t of[`.native-chat-appearance`,`[data-native-chat-scheme]`]){let n=e.current?.closest(t);n&&a.add(n)}for(let e of a)i.observe(e,{attributes:!0,attributeFilter:[`class`,`style`,`data-native-chat-scheme`]});return()=>i.disconnect()},[e]),t}export{U as a,J as c,G as d,L as i,H as l,Z as n,K as o,A as r,q as s,X as t,W as u};