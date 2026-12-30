/* Averent, browser side. startAverent runs once per page. */
function startAverent({ view, location, fetch, every, history }) {
const $ = (s, r = view) => r.querySelector(s), $$ = (s, r = view) => [...r.querySelectorAll(s)];
const root = document.documentElement, calm = matchMedia("(prefers-reduced-motion: reduce)").matches, PAGE = $("[data-page]")?.dataset.page ?? view.dataset?.page ?? document.body.dataset.page;
const EXPLORER = "https://robinhoodchain.blockscout.com", MCP = location.origin + "/mcp";
const SIG = "M4 50C16 14 30 4 31 22C32 44 14 58 21 41C32 17 47 31 44 42C52 25 60 27 58 40C66 23 74 29 71 41C83 12 95 3 90 23C85 42 78 47 93 38C111 27 120 31 113 42C131 31 154 37 206 20";

/** Builds nodes from data. Text from the chain is always set as text, never as HTML. */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v; else if (k.startsWith("on")) el.addEventListener(k.slice(2), v); else if (k === "value") el.value = v; else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(3)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}
const put = (el, ...kids) => el.replaceChildren(...kids.flat(3).filter((x) => x || x === 0));
const svg = (html) => { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstChild; };
const icon = (level) => svg(`<svg viewBox="0 0 20 20" class="${level}" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="3"><path d="${{ pass: "M3 11l4.5 5L17 4", warn: "M10 2v9M10 15v3", block: "M4 4l12 12M16 4L4 16" }[level]}"/></svg>`);
const mark = (c) => h("li", {}, icon(c.level), h("span", {}, h("span", { class: "vh" }, { pass: "Passed: ", warn: "Look closer: ", block: "Blocked: " }[c.level]), c.text));
const pen = () => svg(`<svg viewBox="0 0 210 64" aria-hidden="true"><path class="pen" pathLength="1" d="${SIG}"/></svg>`);
const ago = (ts) => { const s = Math.max(0, Date.now() / 1000 - ts); return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86400)} d ago`; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode */ } } };
const usd = (n) => (n === null || n === undefined ? "–" : n >= 1000 ? "$" + n.toLocaleString("en-US", { maximumFractionDigits: n >= 100000 ? 0 : 2 }) : n >= 1 ? "$" + n.toFixed(2) : n > 0 ? "$" + Number(n.toPrecision(4)) : "$0");
const big = (n) => (n === null || n === undefined ? "–" : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : usd(n));
const pct = (n) => (n === null || n === undefined ? "–" : `${n > 0 ? "+" : ""}${n.toFixed(2)}%`), dir = (n) => (n === null || n === undefined ? "" : n >= 0 ? "up" : "down");
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`, isAddr = (v) => /^0x[0-9a-fA-F]{40}$/.test(v), dots = () => h("span", { class: "dotdot" });
const outside = { target: "_blank", rel: "noopener" };

async function get(path, body) {
  let r;
  try { r = await fetch("/api" + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}); } catch { throw new Error("You seem to be offline. Check the connection and try again."); }
  const d = await r.json().catch(() => null);
  if (!r.ok || !d) throw new Error(d?.error ?? "The server did not answer. Try again in a moment.");
  return d;
}
async function copy(text, btn) {
  const was = btn.dataset.label ?? (btn.dataset.label = btn.textContent);
  try { await navigator.clipboard.writeText(text); btn.textContent = "Copied"; } catch { btn.textContent = "Select and copy"; }
  clearTimeout(btn._t); btn._t = setTimeout(() => { btn.textContent = was; }, 1800);
}

/* ---------- shared: menu, copy, keys, status ---------- */
$(".burger")?.addEventListener("click", (e) => { const open = $("#nav").classList.toggle("open"); e.currentTarget.setAttribute("aria-expanded", open); });
$$("[data-mcp]").forEach((el) => { el.textContent = el.dataset.mcp.replace("{url}", MCP); });
view.addEventListener("click", (e) => {
  const b = e.target.closest("[data-copy]");
  if (b) copy(b.dataset.copy ? b.dataset.copy.replace("{url}", MCP) : b.parentElement.querySelector("code").textContent, b);
  // The stamp you click grows into the window it opens.
  const s = e.target.closest(".stamp[href]"); if (s && !s.closest(".dock")) s.parentElement.style.viewTransitionName = "win";
});
view.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.("input,textarea,select,[contenteditable]")) return;
  const s = e.key.length === 1 && $(`.stamp[data-key="${CSS.escape(e.key.toLowerCase())}"]`); if (s) s.click();
});
let head = 0, headAt = 0;
async function status() {
  try {
    const s = await get("/status"), lamp = $(".live i"); lamp.classList.toggle("off", !s.rpc);
    if (s.block) { head = s.block; headAt = performance.now(); }
    if (s.token) { const c = $("#ca"); c.hidden = false; c.href = `https://ponsfamily.com/launchpad/${s.token.address}`; c.target = "_blank"; c.rel = "noopener"; c.replaceChildren(...(s.token.symbol ? [`$${s.token.symbol}`] : []), h("span", { class: "mono" }, short(s.token.address))); }
    return s;
  } catch { return null; }
}
const first = status(); every(() => { if (!document.hidden) status(); }, 20_000);
every(() => { if (head) $("#block").textContent = "Block " + Math.floor(head + Math.min(60, (performance.now() - headAt) / 1000) * 10).toLocaleString("en-US"); }, 200);

/* ---------- wallets (EIP-6963, plus the wallet's own browser on a phone) ---------- */
const wallet = (() => {
  const found = new Map(), hear = [], HEX = "0x1237";
  let now = null;
  addEventListener("eip6963:announceProvider", (e) => { if (e.detail?.info?.uuid) found.set(e.detail.info.rdns || e.detail.info.uuid, e.detail); });
  dispatchEvent(new Event("eip6963:requestProvider"));
  const list = () => {
    const l = [...found.entries()].map(([id, x]) => ({ id, name: x.info.name, icon: x.info.icon, provider: x.provider })), bitget = window.bitkeep?.ethereum;
    if (bitget && !l.some((x) => /bitget|bitkeep/i.test(x.name + x.id))) l.push({ id: "bitget", name: "Bitget Wallet", provider: bitget });
    if (!l.length && window.ethereum) l.push({ id: "browser", name: "Browser wallet", provider: window.ethereum });
    return l;
  };
  const set = (w) => { now = w; const b = $("#connect"); if (b) b.textContent = w ? short(w.address) : "Connect wallet"; hear.forEach((f) => f(w)); };
  const use = (x, address) => { set({ provider: x.provider, address, id: x.id }); store.set("averent-wallet", x.id); if (!x.provider._averent) { x.provider._averent = true; x.provider.on?.("accountsChanged", (a) => set(a[0] ? { provider: x.provider, address: a[0], id: x.id } : null)); } return now; };
  const open = async (x) => { const [a] = await x.provider.request({ method: "eth_requestAccounts" }); if (!a) throw new Error("The wallet did not share an address."); return use(x, a); };
  const box = (...kids) => { const p = $("#picker"); p.replaceChildren(h("div", {}, ...kids, h("button", { class: "btn white small", type: "button", style: "margin-top:12px", onclick: () => p.replaceChildren() }, "Close"))); };
  setTimeout(async () => { // reconnects quietly when the wallet still remembers this site
    const x = list().find((y) => y.id === store.get("averent-wallet")); if (!x || now) return;
    const [a] = await x.provider.request({ method: "eth_accounts" }).catch(() => []); if (a && !now) use(x, a);
  }, 350);
  return {
    get now() { return now; },
    on(f) { hear.push(f); },
    async need() {
      if (now) return now;
      const l = list();
      if (!l.length) {
        const phone = /Android|iPhone|iPad/i.test(navigator.userAgent);
        box(h("b", {}, "No wallet found"), h("p", { style: "margin:8px 0 12px" }, phone ? "Open this page in the browser inside your wallet app, for example Bitget Wallet." : "Install Bitget Wallet, MetaMask or Rabby, then reload this page."), h("button", { class: "btn small", type: "button", onclick: (e) => copy(location.href, e.currentTarget) }, "Copy this address"));
        throw new Error("");
      }
      if (l.length === 1) return open(l[0]);
      return new Promise((ok, no) => box(h("b", {}, "Choose a wallet"), h("div", { class: "wallets" }, l.map((x) => h("button", { class: "btn white", type: "button", onclick: () => { $("#picker").replaceChildren(); open(x).then(ok, no); } }, /^data:image\//.test(x.icon ?? "") && h("img", { src: x.icon.trim(), alt: "" }), x.name)))));
    },
    async chain(provider) {
      if (Number(await provider.request({ method: "eth_chainId" })) === 4663) return;
      try { await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: HEX }] }); } catch (e) {
        if (e.code === 4001) throw e;
        await provider.request({ method: "wallet_addEthereumChain", params: [{ chainId: HEX, chainName: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["https://rpc.mainnet.chain.robinhood.com"], blockExplorerUrls: [EXPLORER] }] });
      }
      if (Number(await provider.request({ method: "eth_chainId" })) !== 4663) throw new Error("Switch your wallet to Robinhood Chain, then try again.");
    },
    drop() { store.set("averent-wallet", null); set(null); },
    say(e) { return e?.code === 4001 || /reject|denied|cancel/i.test(e?.message ?? "") ? "You closed the request in your wallet. Nothing was sent." : e?.message ?? ""; },
  };
})();
$("#connect")?.addEventListener("click", async () => {
  if (wallet.now) { $("#picker").replaceChildren(h("div", {}, h("b", {}, "Connected"), h("p", { class: "mono", style: "overflow-wrap:anywhere;margin:8px 0 12px" }, wallet.now.address), h("a", { class: "btn small", href: "/wallet" }, "Open wallet"), h("button", { class: "btn white small", type: "button", style: "margin-top:10px", onclick: () => { wallet.drop(); $("#picker").replaceChildren(); } }, "Disconnect"))); return; }
  try { await wallet.need(); $("#picker").replaceChildren(); } catch (e) { const m = wallet.say(e); if (m) $("#picker").replaceChildren(h("div", {}, h("p", { class: "err", style: "margin:0" }, m))); }
});

/* ---------- moving background: an engraving made of dots ---------- */
(() => {
  const c = $("#dots") ?? document.getElementById("dots"); if (!c) return;
  if (c._stop) c._stop();
  const x = c.getContext("2d"), desk = root.dataset.desk, dark = desk === "ink" || desk === "deep";
  const tone = dark ? ["rgba(183,196,255,.5)", "rgba(255,223,61,.85)", "rgba(255,176,203,.8)"] : ["rgba(27,42,216,.3)", "rgba(27,42,216,.62)", desk === "pink" ? "rgba(196,20,63,.5)" : "rgba(255,120,165,.75)"];
  // Each page has its own pattern: [rings, waves, petals, speed]
  const P = { home: [1, 0.55, 9, 1], terminal: [0.2, 1, 4, 0.6], markets: [0, 1.2, 3, 0.9], swap: [0.7, 0.6, 2, 0.9], basket: [1, 0.2, 5, 0.6], send: [0.1, 1.3, 3, 1.3], check: [1.2, 0, 8, 0.6], afterhours: [0.6, 0.8, 1, 0.45], radar: [1.5, 0, 0, 1.5], wallet: [0.4, 0.9, 6, 0.5], agents: [0.9, 0.3, 6, 0.8] }[PAGE] ?? [0.3, 0.8, 4, 0.5];
  let w, ht, G, live = true, last = 0, mx = -999, my = -999;
  const size = () => { const d = Math.min(devicePixelRatio || 1, 1.5); w = innerWidth; ht = innerHeight; c.width = w * d; c.height = ht * d; x.setTransform(d, 0, 0, d, 0, 0); G = w > 1700 ? 15 : 13; };
  const draw = (t) => {
    x.clearRect(0, 0, w, ht);
    const cx = w * (PAGE === "home" ? 0.73 : 0.5), cy = ht * (PAGE === "home" ? 0.6 : 0.5), paths = [new Path2D(), new Path2D(), new Path2D()], sy = scrollY * 0.12;
    for (let j = G / 2; j < ht; j += G) for (let i = G / 2; i < w; i += G) {
      const dx = i - cx, dy = j - cy + sy, r = Math.sqrt(dx * dx + dy * dy), a = Math.atan2(dy, dx);
      const u = i / 150, q = (j + sy) / 150;
      let v = P[0] * Math.sin(r / 34 - t * 0.8 * P[3] + (P[2] ? 1.6 * Math.sin(P[2] * a + t * 0.18) : 0)) + P[1] * Math.sin(u * 1.4 + 2 * Math.sin(q * 0.9 + t * 0.16) + t * 0.3 * P[3]) * Math.cos(q * 1.7 - u * 0.5 + t * 0.12);
      v = v / (P[0] + P[1]);
      const m = (i - mx) * (i - mx) + (j - my) * (j - my); if (m < 26000) v += (1 - m / 26000) * 0.9;
      if (PAGE === "home" && i < w * 0.46) v -= 0.3;
      if (v < -0.35) continue;
      const s = 0.8 + (v + 0.35) * 2.5, k = v > 0.86 ? 1 : v < -0.22 && P[0] > 0.5 ? 2 : 0;
      paths[k].rect(i - s / 2, j - s / 2, s, s);
    }
    paths.forEach((p, k) => { x.fillStyle = tone[k]; x.fill(p); });
  };
  const frame = (ms) => { if (!live) return; requestAnimationFrame(frame); if (document.hidden || ms - last < 45) return; last = ms; draw(ms / 1000 + 20); };
  size(); draw(20);
  const move = (e) => { mx = e.clientX; my = e.clientY; }, resize = () => { size(); draw(last / 1000 + 20); };
  addEventListener("resize", resize); if (!calm) { addEventListener("pointermove", move, { passive: true }); requestAnimationFrame(frame); }
  c._stop = () => { live = false; removeEventListener("resize", resize); removeEventListener("pointermove", move); };
})();

/* ---------- slips ---------- */
const slipBody = (d) => [h("h3", {}, d.title), d.details?.length || d.lines?.length ? h("dl", { class: "rows" }, (d.details ?? d.lines).map((l) => h("div", {}, h("dt", {}, l.label), h("dd", {}, l.href ? h("a", { href: l.href, ...outside }, /^0x[0-9a-fA-F]{40}$/.test(l.value) ? short(l.value) : l.value) : l.value)))) : null, h("ul", { class: "marks" }, d.checks.map(mark))];

/** A slip that can be signed where it stands. onNext runs when an approval is confirmed and the next step can be printed. */
function slip(data, { onNext, big } = {}) {
  const box = h("article", { class: "slip" + (calm ? "" : " printing"), "aria-label": data.title });
  if (data.verdict === "block" || !data.signingUrl) { box.append(...slipBody(data), h("div", { class: "sigline" }, h("span", { class: "seal block" }, "Blocked")), h("p", { class: "foot", style: "margin-top:0" }, "Nothing to sign. Change the request and try again.")); return box; }
  const id = data.slipId; let d = null, state = "waiting", busy = false, msg = "", drawn = false;
  const paint = () => {
    const w = wallet.now, mine = !w || !d || w.address.toLowerCase() === d.from.toLowerCase(), on = state === "sent" || state === "confirmed";
    const line = h("div", { class: "sigline" + (on && !drawn ? " signed" : "") }, pen()); if (drawn) $(".pen", line).classList.add("done"); if (on) drawn = true;
    if (state === "confirmed") line.append(h("span", { class: "seal pass" }, "Confirmed")); if (state === "failed") line.append(h("span", { class: "seal block" }, "Failed"));
    const foot = [];
    if (state === "waiting") foot.push(h("button", { class: "btn ink", type: "button", disabled: busy, onclick: sign }, busy ? "Check your wallet" : w ? "Sign in your wallet" : "Connect wallet to sign"),
      !mine && h("p", { class: "err" }, `This slip is made out to ${short(d.from)}. Switch your wallet to that account.`), h("p", { class: "foot" }, "Valid for 30 minutes. Your wallet shows the same details before you confirm."));
    else if (state === "expired") foot.push(h("p", { class: "foot" }, "This slip has expired. Ask again to print a new one."));
    else { foot.push(h("p", {}, { sent: "Signed. Waiting for Robinhood Chain…", confirmed: data.next ? "Approved. Printing the next slip." : "Done. It is confirmed on Robinhood Chain.", failed: "It did not go through. Only the network fee was used." }[state])); if (d?.txHash) foot.push(h("a", { class: "btn white", style: "margin-top:12px", href: `${EXPLORER}/tx/${d.txHash}`, ...outside }, "See it on the explorer")); }
    box.replaceChildren(...slipBody(data), line, ...foot.filter(Boolean), h("p", { class: "err", role: "alert" }, msg));
  };
  async function load() { d = await get("/slips/" + id); state = d.status; }
  async function sign() {
    msg = "";
    try {
      const w = await wallet.need(); if (!d) await load();
      if (w.address.toLowerCase() !== d.from.toLowerCase()) return paint();
      busy = true; paint(); await wallet.chain(w.provider);
      const again = await get(`/slips/${id}/check`); if (!again.ok) throw new Error(again.check.text);
      const tx = { from: d.from, to: d.to, value: "0x" + BigInt(d.value).toString(16), data: d.data }; if (d.gas) tx.gas = "0x" + ((BigInt(d.gas) * 13n) / 10n).toString(16);
      const hash = await w.provider.request({ method: "eth_sendTransaction", params: [tx] });
      state = "sent"; d.txHash = hash; paint();
      for (let i = 0; i < 40; i++) { const r = await get(`/slips/${id}/sent`, { hash }).catch(() => ({ status: "pending" })); if (r.status !== "pending") break; await wait(1000); }
      follow();
    } catch (e) { busy = false; msg = wallet.say(e); paint(); }
  }
  async function follow() { for (let i = 0; i < 90; i++) { const n = await get("/slips/" + id).catch(() => null); if (n && ["confirmed", "failed"].includes(n.status)) { d = n; state = n.status; paint(); if (state === "confirmed" && data.next && onNext) { await wait(900); onNext(); } return; } await wait(1500); } }
  wallet.on(() => { if (box.isConnected && state === "waiting" && !busy) paint(); });
  box.sign = sign; box.start = async () => { try { await load(); paint(); if (state === "sent") follow(); } catch (e) { msg = e.message; paint(); } };
  if (big) box.classList.remove("printing"); paint(); return box;
}
/** Form pages: prepares a slip and prints it into a slot on the page. */
async function print(slot, form, tool, args) {
  const err = $(".err", form), btn = $("button.btn:not([type=button])", form), label = btn.textContent; err.textContent = "";
  try {
    const w = await wallet.need(); btn.disabled = true; btn.textContent = "Checking";
    slot.replaceChildren(slip(await get("/prepare", { tool, wallet: w.address, args }), { onNext: () => print(slot, form, tool, args) }));
    slot.firstChild.scrollIntoView({ block: "nearest", behavior: calm ? "auto" : "smooth" });
  } catch (e) { err.textContent = wallet.say(e); } finally { btn.disabled = false; btn.textContent = label; }
}

/* ---------- charts and cards ---------- */
function chart(points, { height = 320, light } = {}) {
  const box = h("div", {}), W = 900; if (points.length < 2) return h("p", { class: "quiet", style: "padding:40px 0" }, "The chart is not available right now.");
  const v = points.map((p) => p[1]), lo = Math.min(...v), hi = Math.max(...v), pad = (hi - lo || hi * 0.01) * 0.08, X = (i) => (i / (v.length - 1)) * W, Y = (n) => 8 + (1 - (n - lo + pad) / (hi - lo + pad * 2)) * (height - 16);
  const d = v.map((n, i) => `${i ? "L" : "M"}${X(i).toFixed(1)} ${Y(n).toFixed(1)}`).join(""), ink = light ? "#ffdf3d" : "#1b2ad8", tip = h("p", { style: "min-height:1.5em", class: light ? "" : "quiet" });
  const s = svg(`<svg class="chart" style="height:${height}px" viewBox="0 0 ${W} ${height}" preserveAspectRatio="none" role="img" aria-label="Price from ${usd(v[0])} to ${usd(v.at(-1))}"><defs><pattern id="hp${light ? 1 : 0}" width="7" height="7" patternUnits="userSpaceOnUse"><path d="M0 3.500h7" stroke="${ink}" stroke-width="1" opacity=".5"/></pattern></defs><path d="${d}L${W} ${height}L0 ${height}Z" fill="url(#hp${light ? 1 : 0})"/><path d="${d}" fill="none" stroke="${ink}" stroke-width="3" vector-effect="non-scaling-stroke"/><line y1="0" y2="${height}" stroke="${light ? "#fff" : "#0c1140"}" stroke-width="1.5" vector-effect="non-scaling-stroke" visibility="hidden"/></svg>`);
  const line = s.querySelector("line"), rest = `Low ${usd(lo)}, high ${usd(hi)}`; tip.textContent = rest;
  s.addEventListener("pointermove", (e) => { const b = s.getBoundingClientRect(), i = Math.max(0, Math.min(v.length - 1, Math.round(((e.clientX - b.left) / b.width) * (v.length - 1)))); line.setAttribute("x1", X(i)); line.setAttribute("x2", X(i)); line.setAttribute("visibility", "visible"); tip.textContent = `${usd(v[i])} on ${new Date(points[i][0] * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`; });
  s.addEventListener("pointerleave", () => { line.setAttribute("visibility", "hidden"); tip.textContent = rest; });
  box.append(s, tip); return box;
}
const verdictWord = { clear: ["pass", "Clear"], review: ["warn", "Look closer"], high: ["block", "Known ticker, different contract"] };
const scanCard = (d) => h("div", { class: "slip" + (calm ? "" : " printing") }, h("h3", {}, `${d.name ?? "Token"} (${d.symbol ?? "?"})`, " ", h("span", { class: verdictWord[d.level][0] }, verdictWord[d.level][1])), h("ul", { class: "marks", style: "margin-top:0" }, d.signals.map((x) => mark({ level: x.good ? "pass" : d.level === "high" ? "block" : "warn", text: x.text }))), h("p", { class: "foot" }, h("a", { href: "/check?q=" + d.address }, "Open the full check")));
const cellOf = (c) => (typeof c === "string" ? c : c.href ? h("a", { href: c.href }, c.t) : h("span", { class: c.tone ?? "" }, c.t));

/* ---------- one conversation, used by the terminal and by the machine on the home page ---------- */
const talk = { list: [], async ask(text) { const a = await get("/terminal", { text, wallet: wallet.now?.address, history: talk.list.slice(-6) }); talk.list.push({ me: true, t: text.slice(0, 400) }, { me: false, t: (a.say ?? a.cards.find((c) => c.type === "text")?.text ?? a.ran ?? "").slice(0, 400) || "done" }); return a; } };

/* ---------- pages ---------- */
const pages = {
  home() {
    const crt = $("#crt"), input = $("#mt"), key = $("#key"), lamps = $$("#lamps li"), box = $("#machine");
    let demo = true, current = null, turn = 0;
    const lamp = (i, cls) => { lamps.forEach((l, k) => { l.className = k === i ? cls : ""; }); };
    const line = (cls, text) => { const p = h("div", { class: cls }, text); crt.append(p); while (crt.children.length > 16) crt.firstChild.remove(); return p; };
    const type = async (el, text, ms = 26) => { if (calm) { el.textContent = text; return; } for (let i = 1; i <= text.length; i++) { el.textContent = text.slice(0, i); await wait(ms); } };
    const SHOW = [
      { ask: "buy $20 of NVDA", say: "Best pool found. 0.4% from Robinhood's price.", slip: { title: "Swap 0.01365 ETH for about 0.1489 NVDA", details: [{ label: "Pay", value: "0.01365 ETH" }, { label: "Receive at least", value: "0.1474 NVDA" }], checks: [{ level: "pass", text: "Simulated, and it goes through." }, { level: "pass", text: "Official NVDA contract." }] }, ok: true },
      { ask: "send 1 ETH to 0x8b3E…41d7", say: "Caught it. That address copies one you know.", slip: { title: "Send 1 ETH to 0x8b3E…41d7", details: [{ label: "Send", value: "1 ETH" }, { label: "To", value: "0x8b3E…41d7" }], checks: [{ level: "block", text: "Looks like a saved address, but is a different one." }] }, ok: false },
      { ask: "$60 of NVDA + TSLA + GLD", say: "Three assets, one signature.", slip: { title: "Buy 3 assets with 0.041 ETH", details: [{ label: "NVDA", value: "33.3%" }, { label: "TSLA", value: "33.3%" }, { label: "GLD", value: "33.4%" }], checks: [{ level: "pass", text: "Price impact is low on every asset." }] }, ok: true },
    ];
    // What is about to be signed, written on the screen of the machine.
    const facts = (d) => { line("ti", d.title); (d.details ?? []).slice(0, 3).forEach((l) => crt.append(h("div", { class: "ro" }, l.label, h("b", {}, isAddr(l.value) ? short(l.value) : l.value)))); [...d.checks].sort((x, y) => "bwp".indexOf(x.level[0]) - "bwp".indexOf(y.level[0])).slice(0, 2).forEach((c) => crt.append(h("div", { class: "ck" }, icon(c.level), c.text))); };
    async function show() {
      let i = 0; box.classList.add("on"); await wait(calm ? 0 : 700);
      while (demo) {
        const s = SHOW[i++ % SHOW.length], me = ++turn, ok = () => demo && me === turn;
        crt.replaceChildren(); line("ex", "Example"); lamp(0, "go");
        await type(line("me", ""), s.ask, 42); if (!ok()) return; await wait(300); lamp(1, "go");
        const o = line(s.ok ? "ok" : "no", ""); await type(o, s.say, 18); if (!ok()) return;
        await wait(260); if (!ok()) return; facts(s.slip); lamp(2, s.ok ? "yes" : "bad"); await wait(1900); if (!ok()) return;
        if (s.ok) { key.classList.add("down"); await wait(170); key.classList.remove("down"); await wait(350); if (!ok()) return; line("ok", "Signed in your own wallet."); }
        if (calm) return; await wait(3600); while (demo && document.hidden) await wait(500);
      }
    }
    const stop = () => { if (!demo) return; demo = false; turn++; crt.replaceChildren(); lamp(-1, ""); line("", "Ready. Type a request and press Enter."); };
    input.addEventListener("focus", stop);
    async function ask(text) {
      stop(); const me = ++turn; line("me", text); lamp(0, "go"); current = null; const w = line("", ""); w.append("Working", dots());
      setTimeout(() => { if (me === turn && w.isConnected) lamp(1, "go"); }, 700);
      try {
        const a = await talk.ask(text); if (me !== turn) return; w.remove(); lamp(2, "yes");
        if (a.say) line("ok", a.say);
        for (const c of a.cards) {
          if (c.type === "slip") { const no = c.data.verdict === "block"; if (no) lamp(2, "bad"); current = no ? null : { href: "/s/" + c.data.slipId }; facts(c.data); line(no ? "no" : "ok", no ? "Blocked. The reason is shown above." : "Ready. Press Sign to continue."); }
          else if (c.type === "text") c.text.split("\n").slice(0, 4).forEach((t) => line(c.tone === "bad" ? "no" : c.tone === "warn" ? "me" : "", t));
          else if (c.type === "asset") line("ok", `${c.data.symbol} ${usd(c.data.price)}  ${pct(c.data.change24h)}`);
          else if (c.type === "table") c.rows.slice(0, 5).forEach((r) => line("", r.map((x) => (typeof x === "string" ? x : x.t)).slice(0, 3).join("  ")));
          else if (c.type === "scan") { line("ok", `${c.data.symbol}: ${verdictWord[c.data.level][1]}`); (c.data.signals ?? []).slice(0, 4).forEach((x) => crt.append(h("div", { class: "ck" }, icon(x.good ? "pass" : "warn"), x.text))); }
          else if (c.type === "wallet") c.data.holdings.slice(0, 6).forEach((x) => line("", `${x.amount} ${x.token}${x.usd !== null ? "  " + usd(x.usd) : ""}`));
          else if (c.type === "open") location.href = c.href;
          else if (c.type === "chips" && c.items.includes("connect wallet")) wallet.need().then(() => { $("#picker").replaceChildren(); ask(text); }, () => {});
        }
      } catch (e) { if (me === turn) { w.remove(); lamp(2, "bad"); line("no", e.message); } }
    }
    $("#mini").addEventListener("submit", (e) => { e.preventDefault(); const t = input.value.trim(); if (t) { input.value = ""; ask(t); } });
    key.addEventListener("click", () => { if (current?.href) location.href = current.href; else { stop(); line("", "Nothing to sign yet. Try: buy $20 of NVDA"); input.focus(); } });
    show();
    get("/markets").then(({ markets }) => { const rows = markets.filter((m) => m.price !== null), one = () => rows.map((m) => h("li", {}, h("a", { href: "/asset?t=" + m.symbol }, h("b", {}, m.symbol), usd(m.price), h("span", { class: dir(m.change24h) }, pct(m.change24h))))); if (rows.length) { const copyOf = one(); copyOf.forEach((l) => { l.setAttribute("aria-hidden", "true"); $("a", l).tabIndex = -1; }); $("#tape").replaceChildren(...one(), ...copyOf); } else $(".tape").hidden = true; }, () => { $(".tape").hidden = true; });
  },

  terminal() {
    const log = $("#log"), form = $("#ask"), input = $("#q"), slips = $("#slips"), past = []; let at = 0, busy = false;
    const add = (...n) => { log.append(...n); log.scrollTop = log.scrollHeight; };
    const TRY = ["price NVDA", "buy $20 of TSLA", "buy $50 of NVDA + MSFT + GLD", "gaps", "check PONS", "swap 0.01 ETH to USDG", "wallet", "help"];
    const empty = () => slips.replaceChildren(h("p", { class: "quiet", style: "color:#5e5000" }, "Ask for a swap, a basket or a transfer, and the slip is printed here."));
    empty(); $("#sugg").append(...TRY.map((t) => h("button", { type: "button", onclick: () => run(t) }, t)));
    add(h("p", { class: "hi" }, "What would you like to do?"), h("p", { class: "say" }, "Ask in your own words, in any language, or type a command."), h("div", { class: "chips" }, ["price NVDA", "buy $20 of TSLA", "markets", "help"].map((t) => h("button", { type: "button", onclick: () => run(t) }, t))));
    async function run(text) {
      if (busy) return; text = text.trim(); if (!text) return; past.push(text); at = past.length;
      if (/^(clear|cls)$/i.test(text)) { log.replaceChildren(); return; }
      if (/^connect( wallet)?$/i.test(text)) { try { await wallet.need(); $("#picker").replaceChildren(); add(h("p", { class: "good" }, "Connected " + short(wallet.now.address))); } catch (e) { add(h("p", { class: "bad" }, wallet.say(e) || "No wallet connected yet.")); } return; }
      busy = true; const w = h("p", {}, "Working", dots()); add(h("p", { class: "me" }, text), w);
      try { const a = await talk.ask(text); w.remove(); if (a.say) add(h("p", { class: "say" }, a.say)); if (a.by === "ai" && a.ran) add(h("p", { class: "me", style: "opacity:.75" }, a.ran)); a.cards.forEach((c) => card(c, a.ran ?? text)); }
      catch (e) { w.remove(); add(h("p", { class: "bad" }, e.message)); }
      busy = false; if (matchMedia("(hover:hover)").matches) input.focus({ preventScroll: true });
    }
    function card(c, again) {
      if (c.type === "text") add(h("p", { class: "say " + (c.tone ?? "") }, c.text));
      else if (c.type === "slip") { const s = slip(c.data, { onNext: () => run(again) }), wide = matchMedia("(min-width:901px)").matches; if (wide) { if (!$(".slip", slips)) slips.replaceChildren(); slips.prepend(h("div", { style: "margin-bottom:18px" }, s)); $(".traycol").scrollTop = 0; add(h("p", { class: c.data.verdict === "block" ? "bad" : "good" }, c.data.verdict === "block" ? "Blocked. The slip on the right says why." : `Printed: ${c.data.title}. Sign it on the right.`)); } else add(s); }
      else if (c.type === "table") add(h("div", { class: "scroll" }, c.title && h("h3", {}, c.title), h("table", {}, h("tbody", {}, h("tr", {}, c.head.map((x) => h("th", {}, x))), c.rows.map((r) => h("tr", {}, r.map((x) => h("td", {}, cellOf(x)))))))));
      else if (c.type === "asset") add(h("div", { class: "spark" }, h("p", {}, h("a", { href: "/asset?t=" + c.data.symbol }, `${c.data.name} (${c.data.symbol})`)), h("p", { class: "big" }, usd(c.data.price), " ", h("span", { style: "font-size:22px", class: dir(c.data.change24h) }, pct(c.data.change24h))), c.data.chart.length > 1 && chart(c.data.chart, { height: 120, light: true }), c.data.official && h("p", {}, `Robinhood's own price is ${usd(c.data.official)}, a gap of ${pct(c.data.gapPct)}.`), h("div", { class: "chips", style: "margin-top:10px" }, c.data.symbol !== "ETH" && h("button", { type: "button", onclick: () => run(`buy $20 of ${c.data.symbol}`) }, `buy $20 of ${c.data.symbol}`))));
      else if (c.type === "scan") add(scanCard(c.data));
      else if (c.type === "wallet") add(h("div", { class: "scroll" }, h("h3", {}, c.data.totalUsd !== null ? `${short(c.data.wallet)} holds ${usd(c.data.totalUsd)}` : short(c.data.wallet)), h("table", {}, h("tbody", {}, c.data.holdings.map((r) => h("tr", {}, h("td", {}, r.token), h("td", {}, r.amount), h("td", {}, usd(r.usd))))))));
      else if (c.type === "chips") add(h("div", { class: "chips" }, c.items.map((t) => h("button", { type: "button", onclick: () => run(t).then(() => { if (t === "connect wallet" && wallet.now) run(again); }) }, t))));
      else if (c.type === "open") add(h("p", { class: "say" }, h("a", /^https/.test(c.href) ? { href: c.href, ...outside } : { href: c.href }, "Open " + c.label)));
    }
    form.addEventListener("submit", (e) => { e.preventDefault(); const t = input.value; if (busy || !t.trim()) return; input.value = ""; run(t); });
    input.addEventListener("keydown", (e) => { if (e.key === "ArrowUp" && past.length) { e.preventDefault(); at = Math.max(0, at - 1); input.value = past[at] ?? ""; } else if (e.key === "ArrowDown" && past.length) { e.preventDefault(); at = Math.min(past.length, at + 1); input.value = past[at] ?? ""; } });
    const q = new URLSearchParams(location.search).get("q"); if (q) { input.value = q.slice(0, 300); input.focus(); } else if (matchMedia("(hover:hover)").matches) input.focus({ preventScroll: true });
  },

  markets() {
    const COL = [["Asset", "symbol"], ["Price", "price"], ["24h", "change24h"], ["Volume 24h", "volume24h"], ["Liquidity", "liquidity"], ["Gap to Robinhood", "gapPct"]]; let rows = [], kind = "", sort = "liquidity", down = true;
    const draw = () => {
      const q = $("#find").value.trim().toLowerCase(), list = rows.filter((r) => (!kind || r.kind === kind) && (!q || (r.symbol + " " + r.name).toLowerCase().includes(q))).sort((a, b) => { const x = a[sort], y = b[sort]; if (x === null) return 1; if (y === null) return -1; return (x < y ? -1 : x > y ? 1 : 0) * (down ? -1 : 1); });
      $("#mh").replaceChildren(...COL.map(([t, k], i) => h("th", { class: i ? "r" : "", "aria-sort": k === sort ? (down ? "descending" : "ascending") : null }, h("button", { type: "button", onclick: () => { if (sort === k) down = !down; else { sort = k; down = k !== "symbol"; } draw(); } }, t))), h("th", {}));
      $("#mb").replaceChildren(...(list.length ? list.map((r) => h("tr", {}, h("td", {}, h("a", { href: "/asset?t=" + r.symbol }, h("b", {}, r.symbol), h("small", {}, r.name))), h("td", { class: "r pr" }, usd(r.price)), h("td", { class: "r " + dir(r.change24h) }, pct(r.change24h)), h("td", { class: "r" }, big(r.volume24h)), h("td", { class: "r" }, big(r.liquidity)),
        h("td", { class: "r" }, r.gapPct === null ? "–" : [pct(r.gapPct), h("span", { class: "gapbar", "aria-hidden": "true" }, h("i", { style: `background:${r.gapPct >= 0 ? "var(--ink)" : "var(--block)"};${r.gapPct >= 0 ? "left" : "right"}:50%;width:${Math.min(50, Math.abs(r.gapPct) * 16)}%` }))]), h("td", { class: "r" }, r.symbol === "ETH" ? h("a", { class: "btn small white", href: "/swap?from=ETH&to=USDG" }, "Swap") : r.payWith === null ? h("span", { class: "quiet nopool" }, "No pool yet") : h("a", { class: "btn small", href: (r.payWith === "USDG" ? "/swap?from=USDG&to=" : "/swap?to=") + r.symbol }, "Buy")))) : [h("tr", {}, h("td", { colspan: 7, class: "quiet", style: "padding:36px 0" }, rows.length ? "Nothing matches. Try another name." : "Reading prices…"))]));
    };
    const load = async () => { try { const d = await get("/markets"); rows = d.markets; $("#barnote").textContent = `Prices from ${ago(d.ts)}`; draw(); } catch (e) { if (!rows.length) $("#mb").replaceChildren(h("tr", {}, h("td", { colspan: 7, class: "err" }, e.message))); } };
    $$("#tabs button").forEach((b) => b.addEventListener("click", () => { kind = b.dataset.k; $$("#tabs button").forEach((o) => o.setAttribute("aria-pressed", o === b)); draw(); }));
    $("#find").addEventListener("input", draw); draw(); load(); every(() => { if (!document.hidden) load(); }, 30_000);
  },

  asset() {
    const box = $("#asset"), side = $("#buy"), t = (new URLSearchParams(location.search).get("t") ?? "NVDA").toUpperCase(); let range = "7d";
    const load = async () => {
      try {
        const a = await get(`/asset?t=${encodeURIComponent(t)}&range=${range}`), first = a.chart[0]?.[1], move = first ? (a.chart.at(-1)[1] / first - 1) * 100 : null;
        document.title = `${a.symbol} ${usd(a.price)} | Averent`; $("#barnote").textContent = a.halted ? "Halted on its exchange" : "";
        put(box, h("h1", {}, `${a.name}, ${a.symbol}`), h("p", { class: "price", style: "margin-top:12px" }, usd(a.price)), h("p", { style: "font-size:20px;margin-top:8px" }, h("span", { class: dir(a.change24h) }, pct(a.change24h)), " in 24 hours", move !== null && [", ", h("span", { class: dir(move) }, pct(move)), ` in this chart`]),
          chart(a.chart), h("div", { class: "tabs", style: "margin-top:10px" }, ["24h", "7d", "30d"].map((r) => h("button", { type: "button", "aria-pressed": r === range, onclick: () => { range = r; load(); } }, { "24h": "24 hours", "7d": "7 days", "30d": "30 days" }[r]))),
          h("dl", { class: "facts" }, [["Robinhood's price", usd(a.official)], ["Gap", pct(a.gapPct)], ["Volume 24h", big(a.volume24h)], ["Liquidity", big(a.liquidity)]].map(([x, y]) => h("div", {}, h("dt", {}, x), h("dd", {}, y)))), a.symbol !== "ETH" && h("p", { class: "quiet", style: "margin-top:20px;overflow-wrap:anywhere" }, "Contract ", h("a", { href: `${EXPLORER}/token/${a.address}`, ...outside }, h("code", {}, a.address))));
        if (side.children.length) return;
        side.append(...(a.closed ? [h("h2", { style: "font-size:30px" }, `${a.symbol} price and chart`), h("p", {}, "Stock tokens are open in selected countries only. From your country you can swap crypto, send and use every other tool."), h("a", { class: "btn white", href: "/swap" }, "Go to swap")]
          : a.symbol === "ETH" ? [h("h2", { style: "font-size:30px" }, "Swap ETH"), h("a", { class: "btn ink", href: "/swap?from=ETH&to=USDG" }, "To USDG")]
          : a.payWith === null ? [h("h2", { style: "font-size:30px" }, "No pool yet"), h("p", {}, `The Buy button for ${a.symbol} appears here once it has a pool.`), h("a", { class: "btn white", href: "/markets" }, "See all markets")]
          : [h("h2", { style: "font-size:30px" }, `Buy ${a.symbol}`), h("p", {}, a.payWith === "USDG" ? `Pick an amount and the terminal prints the slip. ${a.symbol} trades against USDG, so you pay with USDG.` : "Pick an amount and the terminal prints the slip."), ...[10, 25, 50, 100].map((n) => h("a", { class: "btn white", href: `/terminal?q=${encodeURIComponent(`buy $${n} of ${a.symbol}${a.payWith === "USDG" ? " with USDG" : ""}`)}` }, `$${n}`)), h("a", { class: "btn ink", href: (a.payWith === "USDG" ? "/swap?from=USDG&to=" : "/swap?to=") + a.symbol }, "Another amount"), a.payWith !== "USDG" && h("a", { href: "/basket?add=" + a.symbol }, "Add it to a basket")].filter(Boolean)));
      } catch (e) { box.replaceChildren(h("p", { class: "err" }, e.message), h("p", { style: "margin-top:14px" }, h("a", { href: "/markets" }, "See all markets"))); }
    };
    load(); every(() => { if (!document.hidden) load(); }, 45_000);
  },

  async swap() {
    const q = new URLSearchParams(location.search), form = $("#swap"), a = $("#sa"), f = $("#sf"), t = $("#st"), out = $("#so"), route = $("#route"), side = $("#side"); let turn = 0, timer;
    const idle = () => side.replaceChildren(h("div", { class: "idle" }, svg(`<svg viewBox="0 0 200 130" fill="none" stroke="#1b2ad8" stroke-width="3" aria-hidden="true"><path d="M20 92h160v34H20zM46 92V20h108v72" fill="#fff"/><path d="M62 40h76M62 56h76M62 72h40" stroke="#c5cdf6"/><path d="M38 108h124" stroke-width="7"/></svg>`), h("p", {}, "Your slip is printed here, with every check on it.")));
    idle();
    const fill = (names) => { const from = f.value || (q.get("from") ?? "ETH").toUpperCase(), to = t.value || (q.get("to") ?? "USDG").toUpperCase(); for (const [s, v] of [[f, from], [t, to]]) { s.replaceChildren(...names.map((n) => h("option", { value: n }, n))); s.value = names.includes(v) ? v : names[0]; } };
    fill([...new Set(["ETH", "USDG", "PONS", (q.get("from") ?? "ETH").toUpperCase(), (q.get("to") ?? "USDG").toUpperCase()])].filter((x) => /^[A-Z]{1,6}$/.test(x)));
    const args = () => ({ from_token: f.value, to_token: $("#sx").value.trim() || t.value, amount: a.value.trim() });
    const quote = () => { clearTimeout(timer); const me = ++turn; route.textContent = ""; route.className = "quiet"; const x = args(); if (!(Number(x.amount) > 0) || x.from_token === x.to_token) { out.textContent = "–"; return; } out.textContent = "…"; timer = setTimeout(async () => { try { const d = await get(`/quote?${new URLSearchParams({ from: x.from_token, to: x.to_token, amount: x.amount })}`); if (me === turn && d.useUsdg) { out.textContent = "–"; route.replaceChildren("Best price is with USDG. ", h("button", { class: "btn small", type: "button", style: "margin-left:8px", onclick: () => { const u = d.useUsdg; if (u.from === "USDG") { f.value = "USDG"; a.value = u.amount; } else { t.value = "USDG"; $("#sx").value = ""; } quote(); idle(); } }, d.useUsdg.from === "USDG" ? "Pay with USDG" : "Receive USDG")); return; } if (me === turn) { out.textContent = d.out.replace(/ \S+$/, ""); route.textContent = `${d.route}. ${d.priceImpactPct === null ? "" : `Price impact ${d.priceImpactPct}%. `}${d.averentFeePct ? `Fee ${d.averentFeePct}%, already included.` : ""}`; } } catch (e) { if (me === turn) { out.textContent = "–"; route.textContent = e.message; } } }, 380); };
    [a, f, t, $("#sx")].forEach((el) => el.addEventListener("input", () => { quote(); if ($(".slip", side)) idle(); }));
    $("#flip").addEventListener("click", () => { [f.value, t.value] = [t.value, f.value]; $("#sx").value = ""; quote(); idle(); });
    form.addEventListener("submit", (e) => { e.preventDefault(); const s = Number($("#ss").value); print(side, form, "prepare_swap", { ...args(), slippage_pct: s >= 0.05 && s <= 25 ? s : 1 }); });
    quote();
    try { const { markets } = await get("/markets"); fill(["ETH", "USDG", "PONS", ...markets.filter((m) => m.kind !== "crypto").map((m) => m.symbol)]); } catch { /* the short list stays */ }
  },

  async basket() {
    const mix = $("#mix"), legs = $("#legs"), form = $("#bform"), COLORS = ["#1b2ad8", "#ffdf3d", "#ffb0cb", "#fff", "#0c1266", "#8df0c4", "#dfe5ff", "#ff8c5a"], LIGHT = ["#fff", "#0c1140", "#0c1140", "#0c1140", "#fff", "#0c1140", "#0c1140", "#0c1140"];
    const PRE = { "Seven giants": ["AAPL", "AMZN", "GOOGL", "META", "MSFT", "NVDA", "TSLA"], "AI chips": ["NVDA", "AMD", "AVGO", "TSM", "MU"], "Index and gold": ["SPY", "QQQ", "GLD"], "Crypto stocks": ["COIN", "MSTR", "CRCL"], "Space and data": ["SPCX", "PLTR", "TSLA"] };
    let parts = [], names = ["USDG", "PONS", ...new Set(Object.values(PRE).flat())], eth = null, uid = 0; const add1 = (new URLSearchParams(location.search).get("add") ?? "").toUpperCase();
    const even = () => { const n = parts.length, base = Math.floor(100 / n); parts.forEach((p, i) => { p.w = base + (i < 100 - base * n ? 1 : 0); }); };
    const load = (list) => { parts = list.map((s) => ({ s, w: 0, id: uid++ })); even(); draw(); };
    const sum = () => parts.reduce((s, p) => s + p.w, 0);
    const sizes = () => { let x = 0; [...mix.querySelectorAll("div")].forEach((d, i) => { d.style.flex = `${parts[i].w} 0 0`; d.querySelector("small").textContent = parts[i].w + "%"; d.style.paddingInline = parts[i].w < 7 ? "3px" : ""; d.querySelector("b").style.writingMode = parts[i].w < 9 ? "vertical-rl" : ""; }); [...mix.querySelectorAll("button")].forEach((b, i) => { x += parts[i].w; b.style.left = x + "%"; b.setAttribute("aria-valuenow", x); }); $$("#legs input").forEach((el, i) => { if (el !== document.activeElement) el.value = parts[i].w; }); note(); };
    const note = () => { const v = Number($("#ba").value), s = sum(); $("#bu").textContent = s !== 100 ? `The weights add up to ${s}%. They should add up to 100%.` : eth && v > 0 ? `About ${usd(v * eth)}, split over ${parts.length} assets.` : `Split over ${parts.length} assets.`; };
    const shift = (i, by) => { const a = parts[i], b = parts[i + 1], d = Math.max(1 - a.w, Math.min(b.w - 1, by)); a.w += d; b.w -= d; sizes(); };
    function draw() {
      mix.replaceChildren(...parts.map((p, i) => h("div", { style: `background:${COLORS[i]};color:${LIGHT[i]}` }, h("b", {}, p.s), h("small", {}, ""))), ...parts.slice(0, -1).map((_, i) => h("button", { type: "button", role: "slider", "aria-label": `Divider between ${parts[i].s} and ${parts[i + 1].s}`, "aria-valuemin": 0, "aria-valuemax": 100,
        onkeydown: (e) => { const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key]; if (d) { e.preventDefault(); shift(i, d); } },
        onpointerdown: (e) => { const el = e.currentTarget; el.setPointerCapture(e.pointerId); const box = mix.getBoundingClientRect(); const go = (m) => { const left = parts.slice(0, i).reduce((s, p) => s + p.w, 0); shift(i, Math.round(((m.clientX - box.left) / box.width) * sum()) - left - parts[i].w); }; el.addEventListener("pointermove", go); el.addEventListener("pointerup", () => el.removeEventListener("pointermove", go), { once: true }); } })));
      legs.replaceChildren(...parts.map((p, i) => h("li", {}, h("i", { style: `background:${COLORS[i]}` }), h("b", {}, p.s), h("span", { style: "display:flex;align-items:center;gap:6px" }, h("input", { class: "fld", type: "text", inputmode: "numeric", value: p.w, "aria-label": `Weight of ${p.s} in percent`, oninput: (e) => { const n = Math.max(0, Math.min(100, Math.round(Number(e.target.value) || 0))); p.w = n; sizes(); } }), "%"), h("button", { class: "btn white small", type: "button", disabled: parts.length <= 2, "aria-label": `Remove ${p.s}`, onclick: () => { parts.splice(i, 1); even(); draw(); } }, "Remove"))));
      const sel = $("#add"); sel.replaceChildren(h("option", { value: "" }, parts.length >= 8 ? "Eight is the maximum" : "Choose…"), ...names.filter((n) => !parts.some((p) => p.s === n)).map((n) => h("option", { value: n }, n))); sel.disabled = parts.length >= 8; sizes();
    }
    $("#add").addEventListener("change", (e) => { if (e.target.value) { parts.push({ s: e.target.value, w: 0, id: uid++ }); even(); draw(); } });
    $("#even").addEventListener("click", () => { even(); draw(); }); $("#ba").addEventListener("input", note);
    $("#presets").append(...Object.entries(PRE).map(([n, l]) => h("button", { type: "button", onclick: () => load(l) }, n)));
    form.addEventListener("submit", (e) => { e.preventDefault(); if (sum() !== 100) { $(".err", form).textContent = `The weights add up to ${sum()}%. Change them, or press Split evenly.`; return; } const live = parts.filter((p) => p.w > 0); print($("#side"), form, "prepare_basket", { amount_eth: $("#ba").value.trim(), assets: live.map((p) => ({ token: p.s, weight: p.w })) }); });
    load(/^[A-Z]{1,6}$/.test(add1) && !PRE["Index and gold"].includes(add1) ? [add1, "SPY", "GLD"] : ["NVDA", "TSLA", "SPY", "GLD"]);
    try { const { markets } = await get("/markets"); names = ["USDG", "PONS", ...markets.filter((m) => m.kind !== "crypto").map((m) => m.symbol)]; eth = markets.find((m) => m.symbol === "ETH")?.price ?? null; draw(); } catch { /* presets still work */ }
  },

  send() {
    const form = $("#send"), to = $("#ta"), quad = $("#quad"); $("#tt").append(...["ETH", "USDG", "WETH", "PONS", "NVDA", "TSLA", "AAPL", "MSFT", "AMZN", "GOOGL", "META", "SPY", "QQQ", "GLD"].map((x) => h("option", { value: x }, x)));
    to.addEventListener("input", () => { const v = to.value.trim(); quad.replaceChildren(...(v.match(/^0x|.{1,4}/g) ?? []).slice(0, 12).map((x) => h("span", {}, x))); });
    form.addEventListener("submit", (e) => { e.preventDefault(); const v = to.value.trim(); if (!isAddr(v)) { $(".err", form).textContent = "The address is 0x followed by 40 characters. Paste it in full."; return; } print($("#side"), form, "prepare_transfer", { to: v, amount: $("#tn").value.trim(), token: $("#tt").value }); });
  },

  check() {
    const form = $("#check"), t = $("#ct"), out = $("#out");
    const go = async () => {
      const text = t.value.trim(); if (!text) return t.focus(); out.replaceChildren(h("p", { class: "quiet" }, "Checking", dots()));
      try {
        const d = await get("/check", { text });
        if (d.kind === "token") { const [c, w] = verdictWord[d.level]; put(out, h("p", { class: "verdict " + c }, w), h("h2", { style: "font-size:34px;margin-bottom:12px" }, `${d.name} (${d.symbol})`), h("div", { class: "two", style: "margin-top:0" }, h("ul", { class: "marks", style: "font-size:18.5px;margin:0" }, d.signals.map((x) => mark({ level: x.good ? "pass" : d.level === "high" ? "block" : "warn", text: x.text }))), h("dl", { class: "rows" }, [["Contract", h("a", { href: `${EXPLORER}/token/${d.address}`, ...outside }, short(d.address))], ["Supply", d.supply], ["Pons", d.launchStatus ?? "Not a Pons launch"]].map(([a, b]) => h("div", {}, h("dt", {}, a), h("dd", {}, b))))), d.level !== "high" && h("div", { class: "acts" }, h("a", { class: "btn", href: d.stock ? "/asset?t=" + d.symbol : "/swap?token=" + d.address }, d.stock ? "See the price" : "Swap into it"))); }
        else if (d.kind === "transaction") out.replaceChildren(h("p", { class: "verdict " + (d.status === "failed" ? "block" : d.status === "succeeded" ? "pass" : "warn") }, { succeeded: "Succeeded", failed: "Failed" }[d.status] ?? "Waiting"), h("p", { style: "font-size:20px;white-space:pre-line;max-width:44em" }, d.text), h("div", { class: "acts" }, h("a", { class: "btn white", href: d.explorer, ...outside }, "See it on the explorer")));
        else out.replaceChildren(h("p", { class: "verdict " + (d.clean ? "pass" : "block") }, d.clean ? "All clear" : "Confirm it first"), h("ul", { class: "marks", style: "font-size:19px" }, (d.clean ? [{ level: "pass", text: "No hidden instructions, pressure or invisible characters." }] : d.findings.map((x) => ({ level: "block", text: x }))).map(mark), d.addresses.map((x) => mark({ level: "warn", text: `Mentions ${x}. Confirm it with the person you know, another way.` }))));
      } catch (e) { out.replaceChildren(h("p", { class: "err", role: "alert" }, e.message)); }
    };
    form.addEventListener("submit", (e) => { e.preventDefault(); go(); }); $$("[data-try]").forEach((b) => b.addEventListener("click", () => { t.value = b.dataset.try; go(); }));
    t.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); go(); } });
    const q = new URLSearchParams(location.search), s = q.get("q") ?? q.get("token"); if (s) { t.value = s; go(); }
  },

  afterhours() {
    const HOLIDAYS = new Set(["2026-12-25", "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24"]);
    const ny = (d) => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value])); return { day: `${p.year}-${p.month}-${p.day}`, wd: p.weekday, min: +p.hour * 60 + +p.minute, sec: +p.second }; };
    const open = (n) => !["Sat", "Sun"].includes(n.wd) && !HOLIDAYS.has(n.day) && n.min >= 570 && n.min < 960;
    let next = 0;
    const tick = () => {
      const now = new Date(), n = ny(now), is = open(n);
      if (now.getTime() >= next) { let t = Math.floor(now.getTime() / 60000) * 60000; for (let i = 0; i < 12000; i++) { t += 60000; if (open(ny(new Date(t))) !== is) break; if (!is && i > 60 && ny(new Date(t)).min < 540) { t += 14 * 60000; } } next = t; }
      const s = Math.max(0, Math.floor((next - now) / 1000)), p = (x) => String(x).padStart(2, "0"), hrs = Math.floor(s / 3600);
      $("#clock").replaceChildren(h("div", {}, "New York exchange", h("b", { style: `color:${is ? "#8df0c4" : "#ffdf3d"}` }, is ? "Open" : "Closed")), h("div", {}, is ? "Closes in" : "Opens in", h("b", {}, `${hrs}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`)), h("div", {}, "On chain", h("b", { style: "color:#8df0c4" }, "Open")));
    };
    tick(); every(tick, 1000);
    const list = $("#gaps"), load = async () => {
      try {
        const { markets, ts } = await get("/markets"), g = markets.filter((m) => m.gapPct !== null).sort((a, b) => b.gapPct - a.gapPct), top = Math.max(1, ...g.map((m) => Math.abs(m.gapPct))); $("#barnote").textContent = `Prices from ${ago(ts)}`;
        list.replaceChildren(...(g.length ? g.map((m) => { const w = (Math.abs(m.gapPct) / top) * 40, up = m.gapPct >= 0; return h("li", {}, h("a", { href: "/asset?t=" + m.symbol }, m.symbol), h("div", { class: "g" }, h("i", { class: up ? "" : "lo", style: `${up ? "left" : "right"}:50%;width:${w}%` }), h("small", { style: `${up ? "right" : "left"}:calc(50% + 10px)` }, `${usd(m.price)} on chain, ${usd(m.official)} at Robinhood`)), h("span", { style: `color:${up ? "#8df0c4" : "#ffb0cb"}` }, pct(m.gapPct))); }) : [h("li", { style: "display:block;padding:24px 0" }, "Robinhood's prices are loading. They refresh every ten minutes.")]));
      } catch (e) { if (!list.children.length) list.replaceChildren(h("li", { style: "display:block" }, e.message)); }
    };
    load(); every(() => { if (!document.hidden) load(); }, 30_000);
  },

  radar() {
    const list = $("#list"), s = { v: "", q: "" }; let timer;
    const load = async () => {
      if (!list.children.length) list.replaceChildren(h("p", {}, "Reading Pons", dots()));
      try {
        const { launches: rows, synced } = await get(`/launches?limit=48${s.v ? "&version=" + s.v : ""}${s.q ? "&search=" + encodeURIComponent(s.q) : ""}`);
        if (!rows.length) return list.replaceChildren(h("p", { class: "quiet" }, synced ? "Nothing matches. Try another name." : "The list is still filling. Check back in a minute."));
        list.replaceChildren(...rows.map((r) => h("article", { class: "tick " + r.version }, h("header", {}, h("span", {}, r.status ?? ""), h("span", {}, ago(r.ts))), h("div", { class: "b" }, h("h3", {}, r.name || "Unnamed"), h("p", { class: "quiet" }, `${r.symbol || "no ticker"}, paired with ${r.pairSymbol ?? "a token"}`), r.version === "v2" && r.progressPct != null && [h("div", { class: "prog" }, h("i", { style: `width:${Math.min(100, r.progressPct)}%` })), h("p", { class: "quiet", style: "font-size:15.5px;margin-top:4px" }, `${r.progressPct}% of the curve`)], r.twins > 0 && h("p", { class: "warn", style: "font-size:15.5px;margin-top:6px" }, `${r.twins} other${r.twins > 1 ? "s" : ""} with this ticker`)), h("footer", {}, h("a", { href: "/check?q=" + r.token }, "Check"), h("a", { href: "/swap?token=" + r.token }, "Swap")))));
      } catch (e) { if (list.children.length < 2) list.replaceChildren(h("p", { class: "err" }, e.message)); }
    };
    $$("#tabs button").forEach((b) => b.addEventListener("click", () => { s.v = b.dataset.v; $$("#tabs button").forEach((o) => o.setAttribute("aria-pressed", o === b)); load(); }));
    $("#find").addEventListener("input", (e) => { clearTimeout(timer); timer = setTimeout(() => { s.q = e.target.value.trim(); load(); }, 350); });
    load(); every(() => { if (!document.hidden) load(); }, 20_000);
  },

  wallet() {
    const form = $("#look"), a = $("#wa"), hold = $("#hold"), perm = $("#perm"), perms = $("#perms"); let who = null;
    const look = async (address) => {
      hold.replaceChildren(h("p", { class: "quiet" }, "Reading balances", dots()));
      try {
        const d = await get("/wallet?address=" + encodeURIComponent(address)); who = d.wallet;
        put(hold, h("p", { class: "quiet" }, "Total"), h("p", { class: "sum" }, d.totalUsd === null ? "–" : usd(d.totalUsd)), d.paused && h("p", { class: "note" }, "This wallet is paused. ", h("a", { href: "/pause" }, "Resume it")), h("ul", { class: "lines", style: "margin-top:20px;border-top:2px solid var(--text)" }, d.holdings.map((r) => h("li", {}, h("b", {}, r.token), h("span", { class: "r" }, r.amount, h("small", {}, usd(r.usd)))))));
        show();
      } catch (e) { hold.replaceChildren(h("p", { class: "err", role: "alert" }, e.message)); }
    };
    const show = async () => {
      if (!who) return perms.replaceChildren(h("p", { class: "quiet" }, "Read a wallet first.")); const token = $("#pt").value.trim(); perms.replaceChildren(h("p", { class: "quiet" }, "Reading permissions", dots()));
      try {
        const d = await get(`/allowances?address=${who}&token=${encodeURIComponent(token)}`);
        perms.replaceChildren(h("ul", { class: "lines" }, d.allowances.map((x) => h("li", {}, h("span", {}, h("b", {}, x.name), h("small", {}, x.active ? `May spend ${x.amount} ${d.token.symbol}` : "No access")), x.active && h("button", { class: "btn small", type: "button", onclick: async (e) => { const b = e.currentTarget; b.disabled = true; try { const w = await wallet.need(); perms.append(slip(await get("/prepare", { tool: "prepare_revoke", wallet: w.address, args: { token, spender: x.spender } }))); perms.lastChild.scrollIntoView({ block: "nearest" }); } catch (er) { perms.append(h("p", { class: "err" }, wallet.say(er))); b.disabled = false; } } }, "Take back")))));
      } catch (e) { perms.replaceChildren(h("p", { class: "err", role: "alert" }, e.message)); }
    };
    form.addEventListener("submit", (e) => { e.preventDefault(); look(a.value.trim()); }); perm.addEventListener("submit", (e) => { e.preventDefault(); show(); });
    const own = (w) => { if (w && !a.value) { a.value = w.address; look(w.address); } }; wallet.on(own); own(wallet.now);
    hold.append(h("p", {}, "Paste an address, or connect your wallet to see what it holds."), h("button", { class: "btn", type: "button", style: "margin-top:16px", onclick: () => wallet.need().then(() => $("#picker").replaceChildren(), () => {}) }, "Connect wallet")); perms.append(h("p", { class: "quiet" }, "Read a wallet first."));
  },

  agents() {
    const box = $("#setup"); let step = 1, url = MCP, app = "Claude"; const stepsEth = [0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5], s = { on: true, i: 4, strict: false, wallet: "", to: "" };
    const apps = { Claude: [["Open Settings, then Connectors, then Add custom connector. Name it Averent and paste this address:", () => url]], "Claude Code": [["Run this in your terminal:", () => `claude mcp add --transport http averent "${url}"`]], ChatGPT: [["Open Settings, then Apps and connectors, then Advanced settings, and turn on Developer mode. Create a connector with no authentication and this address:", () => url]], Cursor: [["Add this to ~/.cursor/mcp.json:", () => JSON.stringify({ mcpServers: { averent: { url } } }, null, 2)]], "VS Code": [["Add this to .vscode/mcp.json:", () => JSON.stringify({ servers: { averent: { type: "http", url } } }, null, 2)]], Other: [["Use this address in any app that accepts a remote MCP server:", () => url]] };
    const list = () => s.to.split(/[\s,]+/).filter(Boolean);
    const make = () => { const q = new URLSearchParams(); if (isAddr(s.wallet)) q.set("wallet", s.wallet); if (s.on) q.set("max", stepsEth[s.i]); if (s.strict) q.set("strict", "1"); const to = list().filter(isAddr); if (to.length) q.set("to", to.join(",")); const t = q.toString().replaceAll("%2C", ","); return MCP + (t ? "?" + t : ""); };
    const top = () => h("ol", { class: "stp" }, ["Limits", "Connect", "Try it"].map((t, i) => h("li", { "aria-current": step === i + 1 ? "step" : null, class: step > i + 1 ? "done" : null }, t)));
    const line = (t) => h("div", { class: "copyline" }, h("code", {}, t), h("button", { class: "btn small", type: "button", "data-copy": "" }, "Copy"));
    const back = (n) => h("button", { class: "btn white", type: "button", onclick: () => go(n) }, "Back"), go = (n) => { step = n; draw(); box.scrollIntoView({ block: "nearest" }); };
    function draw() {
      if (step === 1) {
        if (wallet.now && !s.wallet) s.wallet = wallet.now.address;
        const out = h("output", {}, ""), err = h("p", { class: "err", role: "alert" }), upd = () => { out.textContent = s.on ? `${stepsEth[s.i]} ETH` : "No maximum"; };
        const range = h("input", { type: "range", min: 0, max: stepsEth.length, value: s.on ? s.i : stepsEth.length, "aria-label": "Maximum per transaction", oninput: (e) => { const n = +e.target.value; s.on = n < stepsEth.length; if (s.on) s.i = n; upd(); } }); upd();
        box.replaceChildren(top(), h("div", { class: "f" }, h("b", {}, "Maximum per transaction", out), h("small", {}, "Tokens are measured by what they are worth in ETH."), range), h("label", { class: "f sw" }, h("span", {}, h("b", {}, "Strict mode"), h("small", {}, "Turns warnings about tokens and unknown contracts into blocks.")), h("input", { type: "checkbox", checked: s.strict, onchange: (e) => { s.strict = e.target.checked; } })),
          h("div", { class: "f" }, h("label", { for: "aw" }, h("b", {}, "Your wallet address"), h("small", {}, "Optional. Your AI then knows which wallet to use.")), h("input", { class: "fld", id: "aw", value: s.wallet, placeholder: "0x…", autocomplete: "off", spellcheck: "false", oninput: (e) => { s.wallet = e.target.value.trim(); } })), h("div", { class: "f" }, h("label", { for: "at" }, h("b", {}, "Send only to"), h("small", {}, "Optional. Transfers to any other address are blocked. Separate addresses with commas.")), h("input", { class: "fld", id: "at", value: s.to, placeholder: "0x…, 0x…", autocomplete: "off", spellcheck: "false", oninput: (e) => { s.to = e.target.value; } })), err,
          h("div", { class: "acts" }, h("button", { class: "btn ink", type: "button", onclick: () => { if (s.wallet && !isAddr(s.wallet) || !list().every(isAddr)) { err.textContent = "One of the addresses is not complete. It is 0x followed by 40 characters."; return; } url = make(); go(2); } }, "Continue"), h("button", { class: "btn white", type: "button", onclick: () => { url = MCP; go(2); } }, "Skip limits")));
      } else if (step === 2) {
        const how = h("div"), fill = () => how.replaceChildren(...apps[app].flatMap(([t, f]) => [h("p", { style: "margin-top:20px" }, t), line(f())])); fill();
        const tabs = h("div", { class: "tabs" }, Object.keys(apps).map((a) => h("button", { type: "button", "aria-pressed": a === app, onclick: (e) => { app = a; $$("button", tabs).forEach((b) => b.setAttribute("aria-pressed", b === e.currentTarget)); fill(); } }, a)));
        box.replaceChildren(top(), tabs, how, h("div", { class: "acts" }, h("button", { class: "btn ink", type: "button", onclick: () => go(3) }, "It is connected"), back(1)));
      } else box.replaceChildren(top(), h("h2", { style: "font-size:32px;margin-bottom:8px" }, "Say one of these to your AI"), ...["Use Averent to check what my wallet holds.", "Which stock tokens moved the most today? Show the gap to Robinhood's price.", "Prepare a basket of 0.02 ETH: half NVDA, half GLD."].map(line), h("div", { class: "acts" }, back(2), h("a", { class: "btn white", href: "/docs#limits" }, "Read about limits")));
    }
    draw();
  },

  activity() {
    const list = $("#feed"), more = $("#more"), W = { pass: "Passed", warn: "Look closer", block: "Blocked" }; let v = "", rows = [];
    const draw = () => list.replaceChildren(...(rows.length ? rows.map((d) => h("li", {}, h("span", { class: `v ${d.verdict}` }, W[d.verdict]), h("div", {}, h("b", {}, d.title), h("small", {}, `${d.wallet} to ${d.target}`), d.reason && h("small", {}, d.reason), d.tx_hash && h("small", {}, h("a", { href: `${EXPLORER}/tx/${d.tx_hash}`, ...outside }, "Signed, see it on chain"))), h("time", {}, ago(d.created_at)))) : [h("li", { style: "display:block" }, h("p", { class: "quiet", style: "padding:20px 0" }, "Nothing here yet. Entries appear the moment somebody asks for a slip."))]));
    const load = async (older) => { try { const d = await get(`/decisions?verdict=${v}${older && rows.length ? "&before=" + rows.at(-1).id : ""}`); rows = older ? rows.concat(d.decisions) : d.decisions.concat(rows.filter((r) => d.decisions.length && r.id < d.decisions.at(-1).id)); if (older || rows.length <= 25) more.hidden = d.decisions.length < 25; for (const k of ["pass", "warn", "block", "onchain"]) $(`[data-n=${k}]`).textContent = d.counts[k].toLocaleString("en-US"); draw(); } catch (e) { if (!rows.length) list.replaceChildren(h("li", { style: "display:block" }, h("p", { class: "err" }, e.message))); } };
    $$("#tabs button").forEach((b) => b.addEventListener("click", () => { v = b.dataset.v; rows = []; $$("#tabs button").forEach((o) => o.setAttribute("aria-pressed", o === b)); load(); })); more.addEventListener("click", () => load(true)); load(); every(() => { if (!document.hidden) load(); }, 10_000);
  },

  pause() {
    const box = $("#pause");
    const render = async () => { const w = wallet.now, { paused } = await get("/pause?address=" + w.address); box.replaceChildren(h("dl", { class: "rows" }, [["Wallet", short(w.address)], ["Status", paused ? "Paused" : "Active"]].map(([a, b]) => h("div", {}, h("dt", {}, a), h("dd", {}, b)))), h("div", { class: "acts" }, h("button", { class: "btn ink", type: "button", onclick: (e) => act(paused ? "resume" : "pause", e.currentTarget) }, paused ? "Resume this wallet" : "Pause this wallet")), h("p", { class: "err", role: "alert" })); };
    const act = async (action, btn) => { btn.disabled = true; try { const w = wallet.now, issued = new Date().toISOString(), address = (await get("/wallet?address=" + w.address)).wallet, message = `Averent (${location.host})\n\nAction: ${action} this wallet\nWallet: ${address}\nIssued: ${issued}\n\nThis signature is free and moves no funds.`; const signature = await w.provider.request({ method: "personal_sign", params: ["0x" + [...new TextEncoder().encode(message)].map((b) => b.toString(16).padStart(2, "0")).join(""), w.address] }); await get("/pause", { wallet: address, action, issued, signature }); await render(); } catch (e) { btn.disabled = false; $(".err", box).textContent = wallet.say(e); } };
    $("#pc").addEventListener("click", async () => { try { await wallet.need(); $("#picker").replaceChildren(); await render(); } catch (e) { $(".err", box).textContent = wallet.say(e); } });
    wallet.on((w) => { if (w) render().catch(() => {}); });
  },

  async sign() {
    const id = location.pathname.split("/").pop(), box = $("#slip");
    try { const d = await get("/slips/" + id), s = slip({ verdict: d.verdict, title: d.title, signingUrl: "/s/" + id, slipId: id, details: d.lines, checks: d.checks, next: d.then }, { big: true }); box.replaceChildren(s); s.start(); }
    catch (e) { box.replaceChildren(h("div", { class: "in" }, h("h1", { style: "font-size:40px" }, "This slip does not open"), h("p", { style: "margin:12px 0 20px" }, e.message), h("a", { class: "btn", href: "/terminal" }, "Print a new one"))); }
  },

  async status() {
    const box = $("#stat"), load = async () => { const s = await status(); box.replaceChildren(...(s ? [["Robinhood Chain", s.rpc ? "Working" : "Not answering"], ["Latest block", s.block?.toLocaleString("en-US") ?? "Unknown"], ["Block age", s.blockAgeSeconds === null ? "Unknown" : `${s.blockAgeSeconds} s`], ["Launch index", s.launchIndexBlock && s.block ? (s.block - s.launchIndexBlock < 9000 ? "Up to date" : `${(s.block - s.launchIndexBlock).toLocaleString("en-US")} blocks behind`) : "Starting"], ["Swap fee", `${s.feePct}%`]] : [["Server", "Not answering"]]).map(([a, b]) => h("div", {}, h("dt", {}, a), h("dd", {}, b)))); };
    load(); every(() => { if (!document.hidden) load(); }, 12_000);
  },
};
// /swap?token=0x… fills in a token that is not on the list.
if (PAGE === "swap") { const t = new URLSearchParams(location.search).get("token"); if (t && isAddr(t)) { $("#sx").value = t; $("details").open = true; } }
pages[PAGE]?.();
void first; void history;
}
if (!window.AVERENT_PREVIEW) startAverent({ view: document, location, fetch: (...a) => fetch(...a), every: (f, ms) => setInterval(f, ms), history });
