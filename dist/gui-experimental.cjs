"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const t=require("solid-js/web"),i=require("solid-js"),G=require("@opencode/plugin/gui"),Be=require("@opencode/plugin/rpc"),xe={type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:!1},N={type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:["auto","accept-edits","default","plan"]},codeModeEnabled:{type:"boolean"},starting:{type:"boolean"},acpSessionId:{anyOf:[{type:"string"},{type:"null"}]},connected:{type:"boolean"},busy:{type:"boolean"},modelCount:{type:"number"},relayedToolCount:{type:"number"},lastError:{anyOf:[{type:"string"},{type:"null"}]},cooldownUntil:{anyOf:[{type:"number"},{type:"null"}]}},required:["sessionID","mode","codeModeEnabled","starting","acpSessionId","connected","busy","modelCount","relayedToolCount","lastError","cooldownUntil"],additionalProperties:!1},Le=Be.Rpc.define({id:"antigravity-acp",methods:{getState:{input:xe,output:N},setMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:["auto","accept-edits","default","plan"]}},required:["sessionID","mode"],additionalProperties:!1},output:N},setCodeMode:{input:{type:"object",properties:{sessionID:{type:"string"},codeModeEnabled:{type:"boolean"}},required:["sessionID","codeModeEnabled"],additionalProperties:!1},output:N},resetSession:{input:xe,output:N},warmSession:{input:{type:"object",properties:{sessionID:{type:"string"}},additionalProperties:!1},output:N},reloadModels:{input:{type:"object",properties:{},additionalProperties:!1},output:{type:"object",properties:{modelCount:{type:"number"}},required:["modelCount"],additionalProperties:!1}},getUsage:{input:{type:"object",properties:{force:{type:"boolean"}},additionalProperties:!1},output:{type:"object",properties:{ok:{type:"boolean"},groups:{type:"array",items:{type:"object",properties:{name:{type:"string"},description:{anyOf:[{type:"string"},{type:"null"}]},buckets:{type:"array",items:{type:"object",properties:{id:{type:"string"},name:{type:"string"},window:{type:"string"},remainingFraction:{type:"number"},remainingPercent:{type:"number"},resetTime:{anyOf:[{type:"string"},{type:"null"}]},description:{anyOf:[{type:"string"},{type:"null"}]}},required:["id","name","window","remainingFraction","remainingPercent","resetTime","description"],additionalProperties:!1}}},required:["name","description","buckets"],additionalProperties:!1}},rawText:{type:"string"},error:{anyOf:[{type:"string"},{type:"null"}]},fetchedAt:{type:"number"}},required:["ok","groups","rawText","error","fetchedAt"],additionalProperties:!1}}},events:{}});var He=t.template("<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>ACP mode</span><span class=agy-sec-badge></span></div><div role=group class=agy-bridge-seg><button type=button class=agy-bridge-btn><span>Pure ACP</span></button><button type=button class=agy-bridge-btn><span>+ Code Mode</span></button></div><p class=agy-hint></p></div><div class=agy-actions>"),Ge=t.template("<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),Ne=t.template("<span class=agy-check-icon aria-hidden=true>"),Je=t.template("<button type=button class=agy-seg-btn><span>");const Ke="antigravity-acp",we=1e4,J={auto:"Auto","accept-edits":"Accept edits",default:"Ask",plan:"Plan"},ne=[{id:"auto",label:"Auto",detail:"Approves edits and shell commands automatically."},{id:"accept-edits",label:"Accept edits",detail:"Approves file edits; prompts before shell commands."},{id:"default",label:"Ask",detail:"Prompts before file edits and shell commands."},{id:"plan",label:"Plan",detail:"Creates a plan before executing changes."}];function oe(n){if(n instanceof Error)return n.message;if(typeof n=="string")return n;try{const v=JSON.stringify(n);return v===void 0?String(n):v}catch{return String(n)}}const Ve=`
.agy-pop {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px 4px 4px;
  box-sizing: border-box;
  color: var(--v2-text-text-base, #fafafa);
  font-family: var(--v2-font-family-sans, ui-sans-serif, system-ui, -apple-system, sans-serif);
  font-size: 13px;
  line-height: 18px;
  letter-spacing: -0.04px;
  font-variant-numeric: tabular-nums;
}

.agy-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-status-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.agy-dot {
  width: 7px;
  height: 7px;
  flex-shrink: 0;
  border-radius: 999px;
  background: var(--v2-text-text-faint, #777777);
}
.agy-dot[data-state="connected"] { background: var(--v2-state-fg-success, #4ade80); }
.agy-dot[data-state="busy"] {
  background: var(--v2-state-fg-info, #60a5fa);
  animation: agy-pulse 1.5s ease-in-out infinite;
}
.agy-dot[data-state="cooldown"] { background: var(--v2-state-fg-warning, #f59e0b); }
.agy-dot[data-state="error"] { background: var(--v2-state-fg-danger, #f87171); }

@keyframes agy-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.42; }
}
:root[data-motion="reduce"] .agy-dot[data-state="busy"] { animation: none; }
@media (prefers-reduced-motion: reduce) {
  .agy-dot[data-state="busy"] { animation: none; }
}

.agy-status-text {
  font-size: 12.5px;
  font-weight: 530;
  color: var(--v2-text-text-base, #fafafa);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agy-meta-chips {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.agy-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-muted, #aeaeae);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
}

.agy-alert {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 9px;
  border-radius: 7px;
  font-size: 12px;
  line-height: 16px;
  word-break: break-word;
  border: 0.5px solid var(--v2-state-border-danger, rgba(248, 113, 113, 0.3));
  background: var(--v2-state-bg-danger, rgba(127, 29, 29, 0.35));
  color: var(--v2-state-fg-danger, #fca5a5);
}
.agy-alert[data-tone="warning"] {
  border-color: var(--v2-state-border-warning, rgba(245, 158, 11, 0.35));
  background: var(--v2-state-bg-warning, rgba(120, 53, 15, 0.35));
  color: var(--v2-state-fg-warning, #fcd34d);
}
.agy-alert-icon {
  flex-shrink: 0;
  margin-top: 1px;
}
.agy-alert-body {
  min-width: 0;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.agy-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.agy-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.agy-sec-title {
  font-size: 11px;
  font-weight: 530;
  line-height: 15px;
  color: var(--v2-text-text-faint, #888888);
  user-select: none;
}

.agy-sec-badge {
  font-size: 11px;
  font-weight: 500;
  line-height: 15px;
  color: var(--v2-text-text-muted, #aeaeae);
}

.agy-mode-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
}

.agy-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-block-size: 30px;
  padding: 5px 9px;
  border-radius: 6px;
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
  background: var(--v2-background-bg-base, #161616);
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 480;
  line-height: 16px;
  text-align: left;
  cursor: pointer;
  transition: background-color 100ms ease, border-color 100ms ease, color 100ms ease;
}
.agy-seg-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-seg-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  border-color: var(--v2-border-border-strong, rgba(255, 255, 255, 0.2));
  color: var(--v2-text-text-base, #fafafa);
  font-weight: 540;
}
.agy-seg-btn[aria-pressed="true"] .agy-check-icon {
  color: var(--v2-state-fg-success, #4ade80);
}
.agy-seg-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-seg-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-bridge-seg {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 3px;
  padding: 3px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-bridge-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-block-size: 28px;
  padding: 4px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease;
}
.agy-bridge-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-bridge-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-base, #fafafa);
  box-shadow: var(--v2-elevation-elements, inset 0 0 0 0.5px rgba(255, 255, 255, 0.14));
  font-weight: 540;
}
.agy-bridge-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-bridge-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-hint {
  margin: 0;
  font-size: 11.5px;
  line-height: 15px;
  color: var(--v2-text-text-muted, #9a9a9a);
}

.agy-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  padding-top: 8px;
  border-top: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-action-btn {
  width: 100%;
  min-width: 0;
  justify-content: center;
}
`,We=G.Plugin.define({setup(n){n.add(G.Style,Ve);const v=()=>n.client.rpc(Le),Y=new Map,K=new Set,z=new Set,j=new Map,S=new Set;let V;const O=new Map,q=new Map,W=new Map,Q=new Map,T=new Map,R=e=>{const a=(W.get(e)??0)+1;return W.set(e,a),a},M=e=>{let a=Y.get(e);return a||(a=i.createSignal(void 0),Y.set(e,a)),a},k=e=>({...e?{location:{directory:e}}:{},signal:n.signal}),F=(e,a,s)=>{if(s!==void 0){const b=Q.get(e)??0;if(s<b)return;Q.set(e,s)}else Q.set(e,W.get(e)??0);const[c,u]=M(e),d=i.untrack(c);K.add(e),j.delete(e),u(a),d?.starting&&!a.starting&&!a.connected&&S.delete(e),a.starting||q.delete(e),a.starting&&!n.signal.aborted&&i.untrack(()=>Z(e,void 0))},U=(e,a,s=!1)=>{if(!e||n.signal.aborted)return Promise.resolve();if(!s){if(K.has(e)||z.has(e))return Promise.resolve();const d=j.get(e);if(d!==void 0&&Date.now()-d<we)return Promise.resolve()}const c=R(e);z.add(e);const u=v().getState({sessionID:e},k(a)).then(d=>{n.signal.aborted||F(e,d,c)}).catch(()=>{j.set(e,Date.now())}).finally(()=>{z.delete(e)});return T.set(e,u),u.finally(()=>{T.get(e)===u&&T.delete(e)}),u},Ce=(e,a)=>{if(!e||K.has(e)||z.has(e))return;const s=j.get(e);s!==void 0&&Date.now()-s<we||queueMicrotask(()=>{i.untrack(()=>U(e,a,!1))})},Se=(e,a)=>{if(!e||n.signal.aborted)return;if(S.has(e)){const c=i.untrack(()=>M(e)[0]());if(c?.connected||c?.starting)return;S.delete(e)}S.add(e);const s=R(e);v().warmSession({sessionID:e},k(a)).then(c=>{n.signal.aborted||(!c.starting&&!c.connected&&S.delete(e),F(e,c,s))}).catch(()=>{S.delete(e)})},Z=(e,a)=>{if(!e||n.signal.aborted||O.has(e))return;const s=q.get(e)??0;q.set(e,s+1);const c=Math.min(1500*Math.pow(2,s),12e3);O.set(e,setTimeout(()=>{if(O.delete(e),n.signal.aborted)return;if(!i.untrack(()=>M(e)[0]())?.starting){q.delete(e);return}const d=()=>U(e,a,!0),b=T.get(e);(b?b.then(d,d):d()).finally(()=>{if(n.signal.aborted)return;i.untrack(()=>M(e)[0]())?.starting&&i.untrack(()=>Z(e,a))})},c))};function ke(e){const a=i.createUniqueId(),[s,c]=i.createSignal(null),[u,d]=i.createSignal(!1),[b,B]=i.createSignal(!1),[x,f]=i.createSignal(null),[Ae,se]=i.createSignal(Date.now()),L=()=>e.session.id,X=()=>e.session.directory,w=()=>M(L())[0]();i.createEffect(()=>{const r=L(),o=X();i.untrack(()=>U(r,o,!0))}),i.createEffect(()=>{const r=w()?.cooldownUntil;if(!r||r<=Date.now())return;se(Date.now());const o=setInterval(()=>{const g=Date.now();se(g),g>=r&&clearInterval(o)},1e3);i.onCleanup(()=>clearInterval(o))});const I=()=>w()?.mode??"auto",$=()=>w()?.codeModeEnabled??!0,Pe=()=>ne.find(r=>r.id===I())??ne[0],D=()=>{const r=w()?.cooldownUntil;if(!r)return 0;const o=r-Ae();return o>0?Math.ceil(o/1e3):0},Me=()=>{const r=w();return r?.busy||r?.starting?"busy":D()>0?"cooldown":r?.lastError?"error":r?.connected?"connected":"idle"},$e=()=>{const r=w();if(r?.busy)return"Running";if(r?.starting)return"Starting...";const o=D();return o>0?`Cooldown · ${o}s`:r?.lastError?"Error":r?.connected?"Connected":"Standby"},Ee=()=>{const r=x();if(r)return{tone:"danger",text:r};const o=D(),g=w();if(o>0)return{tone:"warning",text:`Circuit breaker paused requests for ${o}s after upstream API error${g?.lastError?`: ${g.lastError}`:"."}`};if(g?.lastError)return{tone:"danger",text:g.lastError}},de=()=>{const r=w();return r?r.codeModeEnabled?r.relayedToolCount>0?`Code Mode (${r.relayedToolCount})`:"Code Mode":"Pure ACP":"Code Mode"},_e=async r=>{if(s()!==null||I()===r)return;const o=L(),g=X();f(null),c(r);const E=R(o);try{const C=await v().setMode({sessionID:o,mode:r},k(g));F(o,C,E)}catch(C){f(oe(C))}finally{c(null)}},le=async r=>{if(u()||$()===r)return;const o=L(),g=X();f(null),d(!0);const E=R(o);try{const C=await v().setCodeMode({sessionID:o,codeModeEnabled:r},k(g));F(o,C,E),n.toast.show({title:"ACP mode updated",description:r?"Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)":"Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",variant:"success"})}catch(C){f(oe(C))}finally{d(!1)}},ze=async()=>{if(b())return;const r=L(),o=X();f(null),B(!0);try{const g=await v().reloadModels({},k(o));U(r,o,!0),n.toast.show({title:"Antigravity models refreshed",description:`${g.modelCount} models available`,variant:"success"})}catch(g){f(oe(g))}finally{B(!1)}},ce=`${a}-mode`,ge=`${a}-mode-hint`,ue=`${a}-bridge`,ee=`${a}-bridge-hint`;return(()=>{var r=He(),o=r.firstChild,g=o.firstChild,E=g.firstChild,C=E.nextSibling,je=g.nextSibling,Oe=je.firstChild,te=o.nextSibling,pe=te.firstChild,qe=pe.firstChild,re=pe.nextSibling,be=re.nextSibling,fe=te.nextSibling,ye=fe.firstChild,ve=ye.firstChild,Te=ve.nextSibling,ae=ye.nextSibling,A=ae.firstChild,Re=A.firstChild,_=A.nextSibling,Fe=_.firstChild,me=ae.nextSibling,Ue=fe.nextSibling;return t.insert(C,$e),t.insert(Oe,de),t.insert(r,t.createComponent(i.Show,{get when(){return Ee()},children:l=>(()=>{var m=Ge(),P=m.firstChild,y=P.nextSibling;return t.insert(P,t.createComponent(n.ui.Icon,{get name(){return l().tone==="warning"?"warning":"circle-exclamation"},size:"small"})),t.insert(y,()=>l().text),t.effect(h=>{var p=l().tone,H=l().text;return p!==h.e&&t.setAttribute(m,"data-tone",h.e=p),H!==h.t&&t.setAttribute(m,"title",h.t=H),h},{e:void 0,t:void 0}),m})()}),te),t.setAttribute(qe,"id",ce),t.setAttribute(re,"aria-labelledby",ce),t.insert(re,t.createComponent(i.For,{each:ne,children:l=>{const m=()=>I()===l.id,P=()=>s()===l.id;return(()=>{var y=Je(),h=y.firstChild;return y.$$click=()=>{_e(l.id)},t.setAttribute(y,"aria-describedby",ge),t.insert(h,()=>l.label),t.insert(y,t.createComponent(i.Show,{get when(){return!P()},get fallback(){return t.createComponent(n.ui.Loader,{size:"small"})},get children(){return t.createComponent(i.Show,{get when(){return m()},get children(){var p=Ne();return t.insert(p,t.createComponent(n.ui.Icon,{name:"check-small",size:"small"})),p}})}}),null),t.effect(p=>{var H=m(),he=s()!==null;return H!==p.e&&t.setAttribute(y,"aria-pressed",p.e=H),he!==p.t&&(y.disabled=p.t=he),p},{e:void 0,t:void 0}),y})()}})),t.setAttribute(be,"id",ge),t.insert(be,()=>Pe().detail),t.setAttribute(ve,"id",ue),t.insert(Te,de),t.setAttribute(ae,"aria-labelledby",ue),A.$$click=()=>{le(!1)},t.setAttribute(A,"aria-describedby",ee),t.insert(A,t.createComponent(i.Show,{get when(){return t.memo(()=>!!u())()&&$()},get children(){return t.createComponent(n.ui.Loader,{size:"small"})}}),Re),_.$$click=()=>{le(!0)},t.setAttribute(_,"aria-describedby",ee),t.insert(_,t.createComponent(i.Show,{get when(){return t.memo(()=>!!u())()&&!$()},get children(){return t.createComponent(n.ui.Loader,{size:"small"})}}),Fe),t.setAttribute(me,"id",ee),t.insert(me,()=>$()?"Code Mode default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context).":"Pure ACP opt-out: mcpServers [], zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context)."),t.insert(Ue,t.createComponent(n.ui.Button,{size:"small",variant:"neutral",icon:"refresh",get busy(){return b()},class:"agy-action-btn",onClick:()=>{ze()},get children(){return`Models (${w()?.modelCount??9})`}})),t.effect(l=>{var m=Me(),P=!$(),y=u(),h=$(),p=u();return m!==l.e&&t.setAttribute(E,"data-state",l.e=m),P!==l.t&&t.setAttribute(A,"aria-pressed",l.t=P),y!==l.a&&(A.disabled=l.a=y),h!==l.o&&t.setAttribute(_,"aria-pressed",l.o=h),p!==l.i&&(_.disabled=l.i=p),l},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0}),r})()}n.add(G.ComposerPill,{id:"controls",order:-10,show(e){if(e.screen.composer.model()?.providerID!==Ke){V=void 0;return}const s=e.session.id,c=e.session.directory,[u]=i.untrack(()=>M(s));Ce(s,c),s!==V&&(V=s,i.untrack(()=>Se(s,c)));const d=u(),b=d?.mode??"auto",B=!!(d?.cooldownUntil&&d.cooldownUntil>Date.now());d?.starting&&i.untrack(()=>Z(s,c));let x=`ACP · ${J[b]}`,f;return d?.busy?(x=`ACP · ${J[b]} · Running`,f="success"):d?.starting?x=`ACP · ${J[b]} · Starting...`:B?(x="ACP · Cooldown",f="warning"):d?.lastError?(x=`ACP · ${J[b]} · Error`,f="danger"):d?.connected&&(x=`ACP · ${J[b]} · Connected`,f="success"),{icon:"brain",label:x,title:"Antigravity ACP",tone:f}},menu:e=>ke(e)});const ie=()=>{const e=n.sessions.current();if(!e)return;const a=e.directory??e.location?.directory;return{sessionID:e.id,directory:a}};return n.add(G.Command,()=>({id:"reset",title:"Antigravity ACP: Reset Session",section:"session",slash:{name:"agy-reset"},run:async()=>{const e=ie();if(!e)return;const a=R(e.sessionID),s=await v().resetSession({sessionID:e.sessionID},k(e.directory));F(e.sessionID,s,a),n.toast.show({title:"Antigravity ACP session reset",variant:"success"})}})),n.add(G.Command,()=>({id:"reload",title:"Antigravity ACP: Reload Models",section:"model",slash:{name:"agy-reload"},run:async()=>{const e=ie(),a=await v().reloadModels({},k(e?.directory));e&&U(e.sessionID,e.directory,!0),n.toast.show({title:"Antigravity models refreshed",description:`${a.modelCount} models available`,variant:"success"})}})),()=>{Y.clear(),K.clear(),z.clear(),j.clear(),S.clear(),V=void 0,W.clear(),Q.clear(),T.clear();for(const e of O.values())clearTimeout(e);O.clear(),q.clear()}}});t.delegateEvents(["click"]);exports.default=We;
