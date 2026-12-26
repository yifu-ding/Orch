import{a as e,c as t,i as n,r,s as i}from"./markdown-code-highlight-DAh6MtSl.js";import{IG as a,LG as o}from"./index-CkzuWeqp.js";var s=[`yaml`,`toml`];function c(a){let{raw:o,body:s}=a;if(i(o)!==`\r
`||s.includes(`
`)&&r(s)!==`\r
`)return{body:s,join:e=>t(o,e)};let c=e(s);return{body:c,join:r=>r===c?`${o}${s}`:t(o,n(e(r),`\r
`))}}function l(e){let{bom:t,text:n}=a(e);return t?{body:n,join:t=>o(e,t)}:null}function u(e){return e?.raw.replace(/^\uFEFF?(?:---|\+\+\+)[ \t]*\r?\n/,``).replace(/(?:^|\r?\n)(?:---|\+\+\+)[ \t]*(?:\r?\n)?$/,``).trim()??``}export{u as i,l as n,c as r,s as t};