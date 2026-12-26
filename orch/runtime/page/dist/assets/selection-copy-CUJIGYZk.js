function e({relativePath:e,language:t,selection:a,selectedText:o}){if(!r(a))return null;let{startLine:c,endLine:l}=i(a);return`File: ${e}
${c===l?`Line: ${c}`:`Lines: ${c}-${l}`}

${n(o,s(t))}`}function t({relativePath:e,language:t,selection:r,selectedText:a}){let{startLine:o,endLine:c}=i(r);return`${e}:${o===c?`${o}`:`${o}-${c}`}
${n(a,s(t))}`}function n(e,t=``){let n=0;for(let t of e.matchAll(/`+/g))n=Math.max(n,t[0].length);let r="`".repeat(Math.max(3,n+1));return`${r}${t}
${e.replace(/\n$/,``)}
${r}`}function r(e){return e.startLineNumber!==e.endLineNumber&&o(e)>=e.startLineNumber}function i(e){return{startLine:e.startLineNumber,endLine:o(e)}}function a(e,t){if(t){let{startLine:n,endLine:r}=i(t);if(r>n&&e>=n&&e<=r)return{line:n,endLine:r}}return{line:e}}function o(e){return e.startLineNumber===e.endLineNumber?e.endLineNumber:e.endColumn===1?e.endLineNumber-1:e.endLineNumber}function s(e){switch(e){case`plaintext`:return``;case`typescript`:return`ts`;case`javascript`:return`js`;default:return e}}export{i as a,t as i,n,a as o,e as r,r as t};