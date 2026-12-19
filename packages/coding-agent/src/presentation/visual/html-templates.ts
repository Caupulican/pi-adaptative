/**
 * Offline self-contained HTML visualization generators with zero CDN dependencies.
 * Enforces WCAG AA contrast, prefers-reduced-motion, strict HTML escaping, and loopback-only review actions.
 */

export type HtmlChartKind = "bar" | "line" | "area" | "scatter" | "heatmap" | "sankey" | "treemap" | "architecture";

export interface CoworkReviewConfig {
	readonly endpoint: string;
	readonly token?: string;
	readonly artifactId?: string;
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

/** Safe JSON serialization for embedding inside an inline script element. */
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
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
		const host = parsed.hostname.toLowerCase();
		return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
	} catch {
		return false;
	}
}

const BASE_CSS = `
:root {
  --bg: #0f141a;
  --panel: #161d26;
  --border: #2e3948;
  --text: #eef2f6;
  --muted: #a6b4c4;
  --accent: #58a6ff;
  --ok: #3fb950;
  --warn: #d29922;
  --bad: #f85149;
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.45 ui-sans-serif, system-ui, -apple-system, sans-serif; }
main { max-width: 1040px; margin: 0 auto; padding: 24px 20px 36px; }
header h1 { margin: 0 0 4px; font-size: 22px; font-weight: 650; }
header p { margin: 0 0 18px; color: var(--muted); }
.card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px; position: relative; }
svg { display: block; width: 100%; height: auto; }
.tip { position: fixed; pointer-events: none; background: #090d12; color: var(--text); border: 1px solid var(--accent); border-radius: 6px; padding: 6px 10px; font-size: 12px; opacity: 0; transform: translate(-50%, -120%); transition: opacity 120ms ease; z-index: 20; }
.tip.on { opacity: 1; }
.cowork { margin-top: 16px; background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 12px 16px; display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.cowork input { flex: 1 1 220px; background: #0c1015; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 7px 10px; font: inherit; }
.cowork button { border: 1px solid var(--border); background: #202a36; color: var(--text); border-radius: 6px; padding: 7px 12px; font: inherit; font-weight: 600; cursor: pointer; }
.cowork button.accept { border-color: var(--ok); color: var(--ok); }
.cowork button.block { border-color: var(--bad); color: var(--bad); }
.cowork button:focus-visible, .cowork input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.status { color: var(--muted); font-size: 12px; }
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { transition: none !important; animation: none !important; } }
`;

const CLIENT_SCRIPT = `
const cfg = JSON.parse(document.getElementById("viz-data").textContent);
const svg = document.getElementById("viz-svg");
const tip = document.getElementById("viz-tip");
const NS = "http://www.w3.org/2000/svg";
const PALETTE = ["#58a6ff", "#3fb950", "#d29922", "#c297ff", "#f85149", "#39c5cf"];
function el(tag, attrs, text) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, String(v));
  if (text !== undefined) node.textContent = String(text);
  return node;
}
function showTip(ev, text) {
  tip.textContent = text;
  tip.style.left = ev.clientX + "px";
  tip.style.top = ev.clientY + "px";
  tip.classList.add("on");
}
function hideTip() { tip.classList.remove("on"); }
function num(v) { return Number.isFinite(Number(v)) ? Number(v) : 0; }
function fmt(v) { return (Math.round(num(v) * 100) / 100) + (cfg.unit || ""); }
function bindTip(node, text) {
  node.addEventListener("mousemove", (e) => showTip(e, text));
  node.addEventListener("mouseleave", hideTip);
  node.setAttribute("tabindex", "0");
  node.addEventListener("focus", () => {
    const r = node.getBoundingClientRect();
    showTip({ clientX: r.left + r.width / 2, clientY: r.top }, text);
  });
  node.addEventListener("blur", hideTip);
}
const W = 960, H = 460;
svg.setAttribute("viewBox", "0 0 " + W + " " + H);
const d = cfg.data || {};
if (cfg.kind === "bar") {
  const items = Array.isArray(d.items) ? d.items : [];
  const max = Math.max(1, ...items.map((x) => Math.abs(num(x.value))));
  const bw = items.length ? Math.max(16, (W - 100) / items.length - 12) : 40;
  items.forEach((item, i) => {
    const v = num(item.value);
    const h = Math.max(2, (Math.abs(v) / max) * (H - 96));
    const x = 60 + i * ((W - 100) / Math.max(1, items.length)) + 6;
    const y = H - 52 - h;
    const r = el("rect", { x, y, width: bw, height: h, rx: 4, fill: PALETTE[i % PALETTE.length] });
    bindTip(r, String(item.label ?? "") + ": " + fmt(v));
    svg.appendChild(r);
    svg.appendChild(el("text", { x: x + bw / 2, y: H - 30, fill: "#a6b4c4", "font-size": 12, "text-anchor": "middle" }, String(item.label ?? "").slice(0, 14)));
    svg.appendChild(el("text", { x: x + bw / 2, y: y - 6, fill: "#eef2f6", "font-size": 11, "text-anchor": "middle" }, fmt(v)));
  });
} else if (cfg.kind === "line" || cfg.kind === "area") {
  const vals = Array.isArray(d.values) ? d.values.map(num) : [];
  const labels = Array.isArray(d.labels) ? d.labels : vals.map((_, i) => String(i + 1));
  const min = vals.length ? Math.min(...vals) : 0;
  const max = vals.length ? Math.max(...vals) : 1;
  const span = max - min || 1;
  const pts = vals.map((v, i) => [60 + (vals.length <= 1 ? 0 : (i / (vals.length - 1)) * (W - 96)), H - 52 - ((v - min) / span) * (H - 96)]);
  if (pts.length) {
    const path = pts.map((p, i) => (i === 0 ? "M" : "L") + p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ");
    if (cfg.kind === "area") {
      const area = path + " L" + pts[pts.length - 1][0].toFixed(1) + "," + (H - 52) + " L" + pts[0][0].toFixed(1) + "," + (H - 52) + " Z";
      svg.appendChild(el("path", { d: area, fill: "#58a6ff", "fill-opacity": 0.2 }));
    }
    svg.appendChild(el("path", { d: path, fill: "none", stroke: "#58a6ff", "stroke-width": 2.5 }));
    pts.forEach((p, i) => {
      const c = el("circle", { cx: p[0], cy: p[1], r: 4.5, fill: "#eef2f6", stroke: "#58a6ff", "stroke-width": 2 });
      bindTip(c, String(labels[i] ?? i) + ": " + fmt(vals[i]));
      svg.appendChild(c);
    });
  }
} else if (cfg.kind === "scatter") {
  const pts = Array.isArray(d.points) ? d.points : [];
  const xs = pts.map((p) => num(p.x)), ys = pts.map((p) => num(p.y));
  const minX = xs.length ? Math.min(...xs) : 0, maxX = xs.length ? Math.max(...xs) : 1;
  const minY = ys.length ? Math.min(...ys) : 0, maxY = ys.length ? Math.max(...ys) : 1;
  const sx = maxX - minX || 1, sy = maxY - minY || 1;
  svg.appendChild(el("line", { x1: 60, y1: H - 52, x2: W - 36, y2: H - 52, stroke: "#2e3948" }));
  svg.appendChild(el("line", { x1: 60, y1: 36, x2: 60, y2: H - 52, stroke: "#2e3948" }));
  pts.forEach((p, i) => {
    const cx = 60 + ((num(p.x) - minX) / sx) * (W - 96);
    const cy = H - 52 - ((num(p.y) - minY) / sy) * (H - 96);
    const c = el("circle", { cx, cy, r: 6, fill: PALETTE[i % PALETTE.length], "fill-opacity": 0.85 });
    bindTip(c, String(p.label ?? "point") + " (" + num(p.x) + ", " + num(p.y) + ")");
    svg.appendChild(c);
  });
} else if (cfg.kind === "heatmap") {
  const rows = Array.isArray(d.rows) ? d.rows : [];
  const cols = Array.isArray(d.cols) ? d.cols : [];
  const mat = Array.isArray(d.matrix) ? d.matrix : [];
  const flat = mat.flat().map(num);
  const min = flat.length ? Math.min(...flat) : 0, max = flat.length ? Math.max(...flat) : 1, span = max - min || 1;
  const cw = cols.length ? (W - 140) / cols.length : 40;
  const ch = rows.length ? (H - 90) / rows.length : 40;
  rows.forEach((rn, r) => {
    svg.appendChild(el("text", { x: 112, y: 52 + r * ch + ch / 2 + 4, fill: "#a6b4c4", "font-size": 12, "text-anchor": "end" }, String(rn).slice(0, 14)));
    cols.forEach((cn, c) => {
      const v = num(mat[r] && mat[r][c]);
      const t = Math.max(0, Math.min(1, (v - min) / span));
      const rect = el("rect", { x: 120 + c * cw, y: 52 + r * ch, width: Math.max(4, cw - 3), height: Math.max(4, ch - 3), rx: 4, fill: "#58a6ff", "fill-opacity": (0.15 + 0.85 * t).toFixed(2) });
      bindTip(rect, String(rn) + " / " + String(cn) + ": " + fmt(v));
      svg.appendChild(rect);
      svg.appendChild(el("text", { x: 120 + c * cw + cw / 2, y: 52 + r * ch + ch / 2 + 4, fill: "#eef2f6", "font-size": 11, "text-anchor": "middle" }, fmt(v)));
    });
  });
  cols.forEach((cn, c) => svg.appendChild(el("text", { x: 120 + c * cw + cw / 2, y: 40, fill: "#a6b4c4", "font-size": 12, "text-anchor": "middle" }, String(cn).slice(0, 12))));
} else if (cfg.kind === "sankey") {
  const links = Array.isArray(d.links) ? d.links : [];
  const srcSet = [...new Set(links.map((l) => String(l.from)))];
  const dstSet = [...new Set(links.map((l) => String(l.to)))];
  const sum = links.reduce((a, l) => a + Math.max(0, num(l.value)), 0) || 1;
  const posL = new Map(), posR = new Map();
  let yL = 40, yR = 40;
  srcSet.forEach((s, i) => {
    const h = Math.max(24, (links.filter((l) => String(l.from) === s).reduce((a, l) => a + Math.max(0, num(l.value)), 0) / sum) * (H - 100));
    posL.set(s, { y: yL, h });
    svg.appendChild(el("rect", { x: 40, y: yL, width: 22, height: h, rx: 4, fill: PALETTE[i % PALETTE.length] }));
    svg.appendChild(el("text", { x: 70, y: yL + h / 2 + 4, fill: "#eef2f6", "font-size": 12 }, s));
    yL += h + 14;
  });
  dstSet.forEach((t, i) => {
    const h = Math.max(24, (links.filter((l) => String(l.to) === t).reduce((a, l) => a + Math.max(0, num(l.value)), 0) / sum) * (H - 100));
    posR.set(t, { y: yR, h });
    svg.appendChild(el("rect", { x: W - 62, y: yR, width: 22, height: h, rx: 4, fill: PALETTE[(i + 2) % PALETTE.length] }));
    svg.appendChild(el("text", { x: W - 70, y: yR + h / 2 + 4, fill: "#eef2f6", "font-size": 12, "text-anchor": "end" }, t));
    yR += h + 14;
  });
  links.forEach((l, i) => {
    const a = posL.get(String(l.from)), b = posR.get(String(l.to));
    if (!a || !b) return;
    const sw = Math.max(2, (Math.max(0, num(l.value)) / sum) * 120);
    const p = el("path", { d: "M62," + (a.y + a.h / 2) + " C" + (W / 2) + "," + (a.y + a.h / 2) + " " + (W / 2) + "," + (b.y + b.h / 2) + " " + (W - 62) + "," + (b.y + b.h / 2), fill: "none", stroke: PALETTE[i % PALETTE.length], "stroke-width": sw, "stroke-opacity": 0.45 });
    bindTip(p, String(l.from) + " → " + String(l.to) + ": " + fmt(l.value));
    svg.appendChild(p);
  });
} else if (cfg.kind === "treemap") {
  const items = (Array.isArray(d.items) ? d.items : []).slice().sort((a, b) => num(b.value) - num(a.value));
  const total = items.reduce((a, x) => a + Math.max(0, num(x.value)), 0) || 1;
  let x = 24, y = 24, remW = W - 48, remH = H - 48;
  items.forEach((item, i) => {
    const frac = Math.max(0, num(item.value)) / total;
    const horiz = remW >= remH;
    const w = horiz ? Math.max(20, remW * Math.min(1, frac * 1.45)) : remW;
    const h = horiz ? remH : Math.max(20, remH * Math.min(1, frac * 1.45));
    const rect = el("rect", { x, y, width: Math.max(8, w - 4), height: Math.max(8, h - 4), rx: 6, fill: PALETTE[i % PALETTE.length], "fill-opacity": 0.78 });
    bindTip(rect, String(item.label ?? "") + ": " + fmt(item.value));
    svg.appendChild(rect);
    if (w > 60 && h > 30) svg.appendChild(el("text", { x: x + 10, y: y + 22, fill: "#090d12", "font-size": 12, "font-weight": 700 }, String(item.label ?? "").slice(0, 18)));
    if (horiz) { x += w; remW = Math.max(0, remW - w); } else { y += h; remH = Math.max(0, remH - h); }
  });
} else if (cfg.kind === "architecture") {
  const layers = Array.isArray(d.layers) ? d.layers : [];
  const nodes = Array.isArray(d.nodes) ? d.nodes : [];
  const rowCount = Math.max(1, layers.length);
  const rh = (H - 48) / rowCount;
  layers.forEach((layer, r) => {
    const y = 24 + r * rh;
    svg.appendChild(el("rect", { x: 24, y, width: W - 48, height: rh - 12, rx: 8, fill: "#111821", stroke: "#2e3948" }));
    svg.appendChild(el("text", { x: 38, y: y + 20, fill: "#a6b4c4", "font-size": 11, "font-weight": 700 }, String(layer.title ?? layer.id).toUpperCase()));
    const members = nodes.filter((n) => n.layer === layer.id);
    const nw = members.length ? Math.min(200, (W - 96) / members.length - 12) : 140;
    members.forEach((n, c) => {
      const x = 38 + c * (nw + 12);
      const box = el("rect", { x, y: y + 28, width: nw, height: Math.max(28, rh - 52), rx: 6, fill: "#1c2633", stroke: PALETTE[r % PALETTE.length] });
      bindTip(box, String(n.label ?? n.id) + (n.note ? " — " + String(n.note) : ""));
      svg.appendChild(box);
      svg.appendChild(el("text", { x: x + nw / 2, y: y + 28 + Math.max(28, rh - 52) / 2 + 4, fill: "#eef2f6", "font-size": 12, "text-anchor": "middle" }, String(n.label ?? n.id).slice(0, 22)));
    });
  });
}
if (cfg.cowork && cfg.cowork.endpoint) {
  const status = document.getElementById("cw-status");
  const comment = document.getElementById("cw-comment");
  document.querySelectorAll("[data-verdict]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const verdict = btn.getAttribute("data-verdict");
      status.textContent = "Sending " + verdict + "...";
      try {
        const res = await fetch(cfg.cowork.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", ...(cfg.cowork.token ? { "x-preview-token": cfg.cowork.token } : {}) },
          body: JSON.stringify({ verdict, comment: comment.value.trim(), artifactId: cfg.cowork.artifactId || "" }),
        });
        status.textContent = res.ok ? "Recorded: " + verdict : "Server returned " + res.status;
      } catch (err) {
        status.textContent = "Failed: " + (err && err.message ? err.message : String(err));
      }
    });
  });
}
`;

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
				}
			: undefined,
	};
	const coworkBar = cowork
		? `<section class="cowork" aria-label="Cowork review actions">
  <input id="cw-comment" type="text" placeholder="Optional review note..." aria-label="Review note">
  <button type="button" class="accept" data-verdict="accept">Accept</button>
  <button type="button" class="block" data-verdict="block">Block</button>
  <button type="button" data-verdict="comment">Comment</button>
  <span id="cw-status" class="status" role="status" aria-live="polite"></span>
</section>`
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
<main>
<header><h1>${safeTitle}</h1>${safeSubtitle}</header>
<section class="card"><svg id="viz-svg" role="img" aria-label="${safeTitle}"></svg></section>
${coworkBar}
</main>
<div id="viz-tip" class="tip" role="tooltip"></div>
<script id="viz-data" type="application/json">${safeInlineJson(payload)}</script>
<script>${CLIENT_SCRIPT}</script>
</body>
</html>
`;
}
