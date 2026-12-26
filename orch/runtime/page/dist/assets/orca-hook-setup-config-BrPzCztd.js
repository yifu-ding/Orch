import{grt as e}from"./index-GVRCK9Qs.js";function t(e){return(e?.defaultTabs??[]).map((e,t)=>{let n=e.command?.trim();if(!n)return null;let r=e.title?` ${e.title}`:``;return`# defaultTabs[${t+1}]${r}
${n}`}).filter(e=>e!==null)}function n(e,t){return[e,...t].filter(Boolean).join(`

`)}function r(e){return n(e?.scripts?.setup?.trim(),t(e))}function i(e,t){return e&&t?`setup-and-default-tabs`:t?`default-tabs`:`setup`}function a(r,a){let o=r?.hookSettings?.scripts?.setup?.trim(),s=e(r?.hookSettings?.commandSourcePolicy,{hasLocalScript:!!o});if(s===`local-only`)return o?{source:`local`,command:o,kind:`setup`}:null;let c=a?.scripts?.setup?.trim(),l=t(a),u=l.length>0,d=n(c,l);return s===`run-both`&&o?d?{source:`both`,command:`${d}

${o}`,kind:i(!0,u)}:{source:`local`,command:o,kind:`setup`}:d?{source:`yaml`,command:d,kind:i(!!c,u)}:null}function o(e,t){return!e||t===`ask`?null:t===`run-by-default`?`run`:`skip`}export{a as n,r,o as t};