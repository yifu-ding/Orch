function e(e){return i(r(e,6),2,6)}function t(e){return i((e.length===0?0:r(e,13))+1,4,14)}function n(e){let t=e.endsWith(`
`)?e.length-1:e.length,n=1;for(let r=e.indexOf(`
`);r!==-1&&r<t;r=e.indexOf(`
`,r+1))n+=1;return n}function r(e,t){if(e.length===0)return 1;let n=Math.min(e.length,65536),r=1;for(let i=0;i<n;i+=1)if(e.charCodeAt(i)===10&&(r+=1)>=t)return r;return r}function i(e,t,n){return Math.min(Math.max(e,t),n)}export{e as n,t as r,n as t};