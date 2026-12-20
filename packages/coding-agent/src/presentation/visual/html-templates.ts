/**
 * Offline self-contained HTML visualization generators with zero CDN dependencies.
 * Enforces WCAG AA contrast, prefers-reduced-motion, strict HTML escaping, and loopback-only review actions.
 */

export type HtmlChartKind =
	| "bar"
	| "grouped_bar"
	| "sparkline"
	| "line"
	| "area"
	| "scatter"
	| "heatmap"
	| "table"
	| "sankey"
	| "treemap"
	| "architecture";

export interface CoworkReviewConfig {
	readonly endpoint: string;
	readonly token?: string;
	readonly artifactId?: string;
	readonly repoRoot?: string;
	readonly file?: string;
}

export interface HtmlVisualizationSpec {
	readonly kind: HtmlChartKind;
	readonly title: string;
	readonly subtitle?: string;
	readonly unit?: string;
	readonly data: Record<string, unknown>;
	readonly coworkReview?: CoworkReviewConfig;
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
};

/** Escapes all untrusted text before inserting into HTML markup or attributes. */
export function escapeHtml(value: string): string {
	return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]!);
}

function safeInlineJson(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/&/g, "\\u0026")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

/** Returns true only for HTTP loopback review endpoints (localhost, 127.0.0.1, ::1). */
export function isLoopbackReviewEndpoint(rawUrl: string): boolean {
	try {
		const { protocol, hostname } = new URL(rawUrl);
		if (protocol !== "http:" && protocol !== "https:") return false;
		const host = hostname.toLowerCase();
		return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
	} catch {
		return false;
	}
}

const BASE_CSS = `:root{--bg:#0f141a;--panel:#161d26;--border:#2e3948;--text:#eef2f6;--muted:#a6b4c4;--accent:#58a6ff;--ok:#3fb950;--warn:#d29922;--bad:#f85149}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif}main{max-width:1040px;margin:0 auto;padding:24px 20px 36px}header h1{margin:0 0 4px;font-size:22px;font-weight:650}header p{margin:0 0 18px;color:var(--muted)}
.card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:16px;position:relative}svg{display:block;width:100%;height:auto}
.tip{position:fixed;pointer-events:none;background:#090d12;color:var(--text);border:1px solid var(--accent);border-radius:6px;padding:6px 10px;font-size:12px;opacity:0;transform:translate(-50%,-120%);transition:opacity 120ms ease;z-index:20}.tip.on{opacity:1}
.cowork{margin-top:16px;background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px 16px;display:flex;flex-wrap:wrap;gap:10px;align-items:center}.cowork input{flex:1 1 220px;background:#0c1015;color:var(--text);border:1px solid var(--border);border-radius:6px;padding:7px 10px;font:inherit}.cowork button{border:1px solid var(--border);background:#202a36;color:var(--text);border-radius:6px;padding:7px 12px;font:inherit;font-weight:600;cursor:pointer}.cowork button.accept{border-color:var(--ok);color:var(--ok)}.cowork button.block{border-color:var(--bad);color:var(--bad)}.cowork button:focus-visible,.cowork input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.status{color:var(--muted);font-size:12px}
table.viz-table{width:100%;border-collapse:collapse;font-size:13px}table.viz-table th,table.viz-table td{border:1px solid var(--border);padding:8px 10px;text-align:left}table.viz-table th{background:#1c2633;color:var(--text);font-weight:600}table.viz-table tr:nth-child(even) td{background:#121820}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{transition:none!important;animation:none!important}}`;

const CLIENT_SCRIPT = `const cfg=JSON.parse(document.getElementById("viz-data").textContent),svg=document.getElementById("viz-svg"),tip=document.getElementById("viz-tip");
const NS="http://www.w3.org/2000/svg",PALETTE=["#58a6ff","#3fb950","#d29922","#c297ff","#f85149","#39c5cf"],W=960,H=460,d=cfg.data||{};
const arr=(v)=>Array.isArray(v)?v:[],cut=(v,n)=>String(v??"").slice(0,n),num=(v)=>Number.isFinite(Number(v))?Number(v):0,fmt=(v)=>Math.round(num(v)*100)/100+(cfg.unit||"");
const bounds=(v)=>{const mn=v.length?Math.min(...v):0,mx=v.length?Math.max(...v):1;return[mn,mx,mx-mn||1];};
const linePath=(pts)=>pts.map((p,i)=>(i?"L":"M")+p[0].toFixed(1)+","+p[1].toFixed(1)).join(" ");
const el=(tag,attrs,text)=>{const n=document.createElementNS(NS,tag);for(const[k,v]of Object.entries(attrs||{}))n.setAttribute(k,String(v));if(text!==undefined)n.textContent=String(text);return n;};
const txt=(x,y,s,size,fill="#a6b4c4",anchor,weight,parent=svg)=>parent.appendChild(el("text",{x,y,fill,"font-size":size,...(anchor?{"text-anchor":anchor}:{}),...(weight?{"font-weight":weight}:{})},s));
const showTip=(e,t)=>{tip.textContent=t;tip.style.left=e.clientX+"px";tip.style.top=e.clientY+"px";tip.classList.add("on");},hideTip=()=>tip.classList.remove("on");
const bindTip=(n,t)=>{n.setAttribute("tabindex","0");n.addEventListener("mousemove",(e)=>showTip(e,t));n.addEventListener("mouseleave",hideTip);n.addEventListener("focus",()=>{const r=n.getBoundingClientRect();showTip({clientX:r.left+r.width/2,clientY:r.top},t);});n.addEventListener("blur",hideTip);};
svg.setAttribute("viewBox","0 0 "+W+" "+H);
if(cfg.kind==="bar"){
  const items=arr(d.items),max=Math.max(1,...items.map((x)=>Math.abs(num(x.value)))),bw=items.length?Math.max(16,(W-100)/items.length-12):40;
  items.forEach((it,i)=>{const v=num(it.value),h=Math.max(2,(Math.abs(v)/max)*(H-96)),x=60+i*((W-100)/Math.max(1,items.length))+6,y=H-52-h;const r=el("rect",{x,y,width:bw,height:h,rx:4,fill:PALETTE[i%PALETTE.length]});bindTip(r,String(it.label??"")+": "+fmt(v));svg.appendChild(r);txt(x+bw/2,H-30,cut(it.label,14),12,"#a6b4c4","middle");txt(x+bw/2,y-6,fmt(v),11,"#eef2f6","middle");});
}else if(cfg.kind==="grouped_bar"){
  const labels=arr(d.labels),series=arr(d.series),max=Math.max(1,...series.flatMap((s)=>arr(s.values).map((v)=>Math.abs(num(v)))));
  const gw=(W-100)/Math.max(1,labels.length),sc=Math.max(1,series.length),bw=Math.max(6,(gw-16)/sc-3);
  series.forEach((s,si)=>{const lx=60+si*130;svg.appendChild(el("rect",{x:lx,y:12,width:10,height:10,rx:2,fill:PALETTE[si%PALETTE.length]}));txt(lx+16,21,cut(s.name??"S"+(si+1),16),11);});
  labels.forEach((lbl,gi)=>{const gx=60+gi*gw+8;series.forEach((s,si)=>{const v=num(arr(s.values)[gi]),h=Math.max(2,(Math.abs(v)/max)*(H-108)),r=el("rect",{x:gx+si*(bw+3),y:H-52-h,width:bw,height:h,rx:3,fill:PALETTE[si%PALETTE.length]});bindTip(r,String(lbl)+" / "+String(s.name??si)+": "+fmt(v));svg.appendChild(r);});txt(gx+(sc*(bw+3))/2,H-30,cut(lbl,14),12,"#a6b4c4","middle");});
}else if(cfg.kind==="sparkline"){
  const vals=arr(d.values).map(num),[min,max,span]=bounds(vals);svg.setAttribute("viewBox","0 0 "+W+" 180");
  const pts=vals.map((v,i)=>[40+(vals.length<=1?0:(i/(vals.length-1))*(W-80)),140-((v-min)/span)*100]);
  if(pts.length){svg.appendChild(el("path",{d:linePath(pts),fill:"none",stroke:"#58a6ff","stroke-width":2.5}));const last=pts[pts.length-1],dot=el("circle",{cx:last[0],cy:last[1],r:5,fill:"#3fb950"});bindTip(dot,"last: "+fmt(vals[vals.length-1]));svg.appendChild(dot);txt(40,24,"min "+fmt(min)+" · max "+fmt(max)+" · last "+fmt(vals[vals.length-1]),12);}
}else if(cfg.kind==="table"){
  svg.style.display="none";const headers=arr(d.headers),rows=arr(d.rows),tbl=document.createElement("table"),tbody=document.createElement("tbody");tbl.className="viz-table";
  const mkRow=(tag,cells)=>{const tr=document.createElement("tr");arr(cells).forEach((v)=>{const c=document.createElement(tag);c.textContent=String(v??"");tr.appendChild(c);});return tr;};
  if(headers.length){const th=document.createElement("thead");th.appendChild(mkRow("th",headers));tbl.appendChild(th);}rows.forEach((r)=>tbody.appendChild(mkRow("td",r)));tbl.appendChild(tbody);svg.parentNode.appendChild(tbl);
}else if(cfg.kind==="line"||cfg.kind==="area"){
  const vals=arr(d.values).map(num),labels=Array.isArray(d.labels)?d.labels:vals.map((_,i)=>String(i+1)),[min,,span]=bounds(vals);
  const pts=vals.map((v,i)=>[60+(vals.length<=1?0:(i/(vals.length-1))*(W-96)),H-52-((v-min)/span)*(H-96)]);
  if(pts.length){const p=linePath(pts);if(cfg.kind==="area")svg.appendChild(el("path",{d:p+" L"+pts[pts.length-1][0].toFixed(1)+","+(H-52)+" L"+pts[0][0].toFixed(1)+","+(H-52)+" Z",fill:"#58a6ff","fill-opacity":0.2}));svg.appendChild(el("path",{d:p,fill:"none",stroke:"#58a6ff","stroke-width":2.5}));pts.forEach((pt,i)=>{const c=el("circle",{cx:pt[0],cy:pt[1],r:4.5,fill:"#eef2f6",stroke:"#58a6ff","stroke-width":2});bindTip(c,String(labels[i]??i)+": "+fmt(vals[i]));svg.appendChild(c);});}
}else if(cfg.kind==="scatter"){
  const pts=arr(d.points),[minX,,sx]=bounds(pts.map((p)=>num(p.x))),[minY,,sy]=bounds(pts.map((p)=>num(p.y)));
  svg.appendChild(el("line",{x1:60,y1:H-52,x2:W-36,y2:H-52,stroke:"#2e3948"}));svg.appendChild(el("line",{x1:60,y1:36,x2:60,y2:H-52,stroke:"#2e3948"}));
  pts.forEach((p,i)=>{const c=el("circle",{cx:60+((num(p.x)-minX)/sx)*(W-96),cy:H-52-((num(p.y)-minY)/sy)*(H-96),r:6,fill:PALETTE[i%PALETTE.length],"fill-opacity":0.85});bindTip(c,String(p.label??"point")+" ("+num(p.x)+", "+num(p.y)+")");svg.appendChild(c);});
}else if(cfg.kind==="heatmap"){
  const rows=arr(d.rows),cols=arr(d.cols),mat=arr(d.matrix),[min,,span]=bounds(mat.flat().map(num)),cw=cols.length?(W-140)/cols.length:40,ch=rows.length?(H-90)/rows.length:40;
  rows.forEach((rn,r)=>{txt(112,52+r*ch+ch/2+4,cut(rn,14),12,"#a6b4c4","end");cols.forEach((cn,c)=>{const v=num(mat[r]&&mat[r][c]),t=Math.max(0,Math.min(1,(v-min)/span)),rect=el("rect",{x:120+c*cw,y:52+r*ch,width:Math.max(4,cw-3),height:Math.max(4,ch-3),rx:4,fill:"#58a6ff","fill-opacity":(0.15+0.85*t).toFixed(2)});bindTip(rect,String(rn)+" / "+String(cn)+": "+fmt(v));svg.appendChild(rect);txt(120+c*cw+cw/2,52+r*ch+ch/2+4,fmt(v),11,"#eef2f6","middle");});});
  cols.forEach((cn,c)=>txt(120+c*cw+cw/2,40,cut(cn,12),12,"#a6b4c4","middle"));
}else if(cfg.kind==="sankey"){
  const links=arr(d.links),sum=links.reduce((a,l)=>a+Math.max(0,num(l.value)),0)||1;
  const place=(k,x,tx,anchor,sh)=>{const m=new Map();let y=40;[...new Set(links.map((l)=>String(l[k])))].forEach((nm,i)=>{const h=Math.max(24,(links.filter((l)=>String(l[k])===nm).reduce((a,l)=>a+Math.max(0,num(l.value)),0)/sum)*(H-100));m.set(nm,{y,h});svg.appendChild(el("rect",{x,y,width:22,height:h,rx:4,fill:PALETTE[(i+sh)%PALETTE.length]}));txt(tx,y+h/2+4,nm,12,"#eef2f6",anchor);y+=h+14;});return m;};
  const posL=place("from",40,70,"",0),posR=place("to",W-62,W-70,"end",2);
  links.forEach((l,i)=>{const a=posL.get(String(l.from)),b=posR.get(String(l.to));if(!a||!b)return;const p=el("path",{d:"M62,"+(a.y+a.h/2)+" C"+W/2+","+(a.y+a.h/2)+" "+W/2+","+(b.y+b.h/2)+" "+(W-62)+","+(b.y+b.h/2),fill:"none",stroke:PALETTE[i%PALETTE.length],"stroke-width":Math.max(2,(Math.max(0,num(l.value))/sum)*120),"stroke-opacity":0.45});bindTip(p,String(l.from)+" → "+String(l.to)+": "+fmt(l.value));svg.appendChild(p);});
}else if(cfg.kind==="treemap"){
  const items=arr(d.items).slice().sort((a,b)=>num(b.value)-num(a.value)),total=items.reduce((a,x)=>a+Math.max(0,num(x.value)),0)||1;
  let x=24,y=24,remW=W-48,remH=H-48;
  items.forEach((it,i)=>{const f=Math.max(0,num(it.value))/total,hz=remW>=remH,w=hz?Math.max(20,remW*Math.min(1,f*1.45)):remW,h=hz?remH:Math.max(20,remH*Math.min(1,f*1.45));const r=el("rect",{x,y,width:Math.max(8,w-4),height:Math.max(8,h-4),rx:6,fill:PALETTE[i%PALETTE.length],"fill-opacity":0.78});bindTip(r,String(it.label??"")+": "+fmt(it.value));svg.appendChild(r);if(w>60&&h>30)txt(x+10,y+22,cut(it.label,18),12,"#090d12","",700);if(hz){x+=w;remW=Math.max(0,remW-w);}else{y+=h;remH=Math.max(0,remH-h);}});
}else if(cfg.kind==="architecture"){
  const rawLayers=arr(d.layers),nodes=arr(d.nodes),edges=arr(d.edges),defs=el("defs"),mk=el("marker",{id:"cw-arrow",viewBox:"0 0 10 10",refX:9,refY:5,markerWidth:7,markerHeight:7,orient:"auto-start-reverse"});
  mk.appendChild(el("path",{d:"M 0 0 L 10 5 L 0 10 z",fill:"#a6b4c4"}));defs.appendChild(mk);svg.appendChild(defs);
  const layers=rawLayers.length?rawLayers:[{id:"__default",title:"COMPONENTS"}],pos=new Map(),rh=(H-48)/Math.max(1,layers.length),edgeLayer=el("g");
  layers.forEach((layer,r)=>{const y=24+r*rh;svg.appendChild(el("rect",{x:24,y,width:W-48,height:rh-12,rx:8,fill:"#111821",stroke:"#2e3948"}));txt(38,y+20,String(layer.title??layer.id).toUpperCase(),11,"#a6b4c4","",700);const members=rawLayers.length?nodes.filter((n)=>n.layer===layer.id||(!n.layer&&r===0)):nodes,nw=members.length?Math.min(200,(W-96)/members.length-12):140,nh=Math.max(28,rh-52);members.forEach((n,c)=>{const x=38+c*(nw+12),ny=y+28,box=el("rect",{x,y:ny,width:nw,height:nh,rx:6,fill:"#1c2633",stroke:PALETTE[r%PALETTE.length]});bindTip(box,String(n.label??n.id)+(n.note?" — "+String(n.note):""));svg.appendChild(box);txt(x+nw/2,ny+nh/2+4,cut(n.label??n.id,22),12,"#eef2f6","middle");pos.set(String(n.id),{x,y:ny,w:nw,h:nh,cx:x+nw/2,cy:ny+nh/2});});});
  edges.forEach((edge)=>{const a=pos.get(String(edge.from)),b=pos.get(String(edge.to));if(!a||!b)return;const y1=a.cy<b.cy?a.y+a.h:a.cy>b.cy?a.y:a.cy,y2=a.cy<b.cy?b.y:a.cy>b.cy?b.y+b.h:b.cy;edgeLayer.appendChild(el("line",{x1:a.cx,y1,x2:b.cx,y2,stroke:"#a6b4c4","stroke-width":1.6,"marker-end":"url(#cw-arrow)",...(edge.dashed?{"stroke-dasharray":"5 4"}:{})}));if(edge.label)txt((a.cx+b.cx)/2,(y1+y2)/2-4,cut(edge.label,18),10,"#eef2f6","middle","",edgeLayer);});
  svg.appendChild(edgeLayer);
}
if(cfg.cowork&&cfg.cowork.endpoint){
  const status=document.getElementById("cw-status"),comment=document.getElementById("cw-comment");
  document.querySelectorAll("[data-verdict]").forEach((btn)=>btn.addEventListener("click",async()=>{const verdict=btn.getAttribute("data-verdict"),text=comment.value.trim();status.textContent="Sending "+verdict+"...";try{const res=await fetch(cfg.cowork.endpoint,{method:"POST",headers:{"content-type":"application/json",...(cfg.cowork.token?{"x-pi-cowork-token":cfg.cowork.token}:{})},body:JSON.stringify({verdict,repoRoot:cfg.cowork.repoRoot||"",file:cfg.cowork.file||undefined,reason:verdict==="block"?text:undefined,note:verdict!=="block"?text:undefined})});status.textContent=res.ok?"Recorded: "+verdict:"Server returned "+res.status;}catch(err){status.textContent="Failed: "+(err&&err.message?err.message:String(err));}}));
}`;

/** Generates a complete offline interactive HTML page with optional loopback cowork review controls. */
export function renderInteractiveHtml(spec: HtmlVisualizationSpec): string {
	const safeTitle = escapeHtml(spec.title);
	const safeSubtitle = spec.subtitle ? `<p>${escapeHtml(spec.subtitle)}</p>` : "";
	const cowork =
		spec.coworkReview && isLoopbackReviewEndpoint(spec.coworkReview.endpoint) ? spec.coworkReview : undefined;
	const payload = {
		kind: spec.kind,
		unit: spec.unit ?? "",
		data: spec.data,
		cowork: cowork
			? {
					endpoint: cowork.endpoint,
					token: cowork.token ?? "",
					artifactId: cowork.artifactId ?? "",
					repoRoot: cowork.repoRoot ?? "",
					file: cowork.file,
				}
			: undefined,
	};
	const coworkBar = cowork
		? `<section class="cowork" aria-label="Cowork review actions"><input id="cw-comment" type="text" placeholder="Optional review note..." aria-label="Review note"><button type="button" class="accept" data-verdict="accept">Accept</button><button type="button" class="block" data-verdict="block">Block</button><button type="button" data-verdict="comment">Comment</button><span id="cw-status" class="status" role="status" aria-live="polite"></span></section>`
		: "";
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src http://127.0.0.1:* http://localhost:* http://[::1]:* https://127.0.0.1:* https://localhost:*">
<title>${safeTitle}</title>
<style>${BASE_CSS}</style>
</head>
<body>
<main><header><h1>${safeTitle}</h1>${safeSubtitle}</header><section class="card"><svg id="viz-svg" role="img" aria-label="${safeTitle}"></svg></section>${coworkBar}</main>
<div id="viz-tip" class="tip" role="tooltip"></div>
<script id="viz-data" type="application/json">${safeInlineJson(payload)}</script>
<script>${CLIENT_SCRIPT}</script>
</body>
</html>
`;
}
