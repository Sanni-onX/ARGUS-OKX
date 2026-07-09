/* ARGUS mission control client */
"use strict";

const feed = document.getElementById("feed");
const input = document.getElementById("input");
const composer = document.getElementById("composer");
const sendBtn = document.getElementById("send-btn");
const newSessionBtn = document.getElementById("new-session-btn");
const connPill = document.getElementById("conn-pill");
const hbBtn = document.getElementById("heartbeat-btn");

let ws = null;
let currentTurn = null;
let hello = { model: "?", fastModel: "?", spendCapUsdt: 0 };
let pollMinutes = 2;
let sentinelRunning = false;
let lastSenseAt = null;
let counters = { senses: 0, wakes: 0, cost: 0 };

// ---------------------------------------------------------------- utilities
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

/** Tiny markdown renderer (headers, bold, code, lists, tables) on escaped text. */
function renderMd(raw) {
  const esc = escapeHtml(raw);
  const lines = esc.split("\n");
  const out = [];
  let inCode = false, inList = false, inTable = false;
  const closeList = () => { if (inList) { out.push("</ul>"); inList = false; } };
  const closeTable = () => { if (inTable) { out.push("</table>"); inTable = false; } };

  for (const line of lines) {
    if (line.startsWith("```")) {
      closeList(); closeTable();
      out.push(inCode ? "</code></pre>" : "<pre><code>");
      inCode = !inCode;
      continue;
    }
    if (inCode) { out.push(line + "\n"); continue; }

    let l = line
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/`([^`]+)`/g, "<code>$1</code>");

    const h = l.match(/^(#{1,3})\s+(.*)$/);
    if (h) { closeList(); closeTable(); out.push(`<h${h[1].length}>${h[2]}</h${h[1].length}>`); continue; }

    if (/^\s*\|.*\|\s*$/.test(l)) {
      if (/^\s*\|[\s:|-]+\|\s*$/.test(l)) continue;
      const cells = l.trim().slice(1, -1).split("|").map((c) => c.trim());
      if (!inTable) { closeList(); out.push("<table>"); inTable = true;
        out.push("<tr>" + cells.map((c) => `<th>${c}</th>`).join("") + "</tr>");
      } else {
        out.push("<tr>" + cells.map((c) => `<td>${c}</td>`).join("") + "</tr>");
      }
      continue;
    }
    closeTable();

    const li = l.match(/^\s*[-*]\s+(.*)$/);
    if (li) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push(`<li>${li[1]}</li>`);
      continue;
    }
    closeList();

    if (l.trim() === "") continue;
    out.push(`<p>${l}</p>`);
  }
  closeList(); closeTable();
  if (inCode) out.push("</code></pre>");
  return out.join("");
}

const fmtTime = (iso) => new Date(iso ?? Date.now()).toLocaleTimeString();
const scrollDown = () => { feed.scrollTop = feed.scrollHeight; };

// ---------------------------------------------------------------- feed
function addEntry(className, html) {
  const div = document.createElement("div");
  div.className = `feed-entry ${className}`;
  div.innerHTML = html;
  feed.appendChild(div);
  scrollDown();
  return div;
}

function addCommand(text) {
  addEntry("op-cmd", `<span class="t">${fmtTime()}</span> <span class="sign">›</span> ${escapeHtml(text)}`);
}

function addSense(msg) {
  const cls = "sense" + (msg.bodyOk ? "" : " down");
  addEntry(cls,
    `<span class="t">${fmtTime(msg.at)}</span> ◌ ${escapeHtml(msg.notes.join(" · "))}` +
    (msg.wakes ? ` <span class="wake-flag">→ waking brain (${msg.wakes})</span>` : ` <span class="free">$0</span>`));
  const senseEntries = feed.querySelectorAll(".feed-entry.sense");
  if (senseEntries.length > 40) senseEntries[0].remove();
}

function beginTurn(source, model, reasons) {
  const badge = source === "heartbeat" ? "wake" : "operator turn";
  const modelShort = (model ?? hello.model).replace("claude-", "");
  const reasonsHtml = (reasons ?? [])
    .map((r) => `<div class="tool-line">◈ ${escapeHtml(r)}</div>`)
    .join("");
  const wrapper = addEntry("turn" + (source === "heartbeat" ? " hb" : ""),
    `<div class="turn-head">
       <span class="who">◉ argus</span>
       <span class="badge">${badge}</span>
       <span class="badge model">${escapeHtml(modelShort)}</span>
       <span class="t">${fmtTime()}</span>
     </div>
     ${reasonsHtml}
     <div class="turn-body"><span class="thinking">working</span></div>`);
  currentTurn = { wrapper, body: wrapper.querySelector(".turn-body"), source, sawContent: false };
}

function ensureTurn(source) {
  if (!currentTurn || currentTurn.source !== source) beginTurn(source);
  if (!currentTurn.sawContent) {
    currentTurn.body.innerHTML = "";
    currentTurn.sawContent = true;
  }
  return currentTurn;
}

// ---------------------------------------------------------------- websocket
function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws`);

  ws.onopen = () => setConn("connected", "on");
  ws.onclose = () => {
    setConn("offline", "off");
    setTimeout(connect, 2000);
  };

  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    switch (msg.type) {
      case "hello":
        hello = msg;
        pollMinutes = msg.heartbeat.everyMinutes;
        setSentinelUi(msg.heartbeat.running);
        if (msg.busy) setConn(msg.busy === "heartbeat" ? "wake running…" : "thinking…", "busy");
        refreshSidebar();
        break;
      case "sense":
        counters.senses++;
        lastSenseAt = msg.at;
        document.getElementById("mon-last").textContent =
          `${fmtTime(msg.at)} — ${msg.notes.join(" · ")}`;
        document.getElementById("mon-dot").className = "dot " + (msg.bodyOk ? "on" : "err");
        addSense(msg);
        updateCounters();
        break;
      case "turn_start":
        if (msg.source === "heartbeat") counters.wakes++;
        setConn(msg.source === "heartbeat" ? "wake running…" : "thinking…", "busy");
        beginTurn(msg.source, msg.model, msg.reasons);
        updateCounters();
        break;
      case "text": {
        const t = ensureTurn(msg.source);
        const div = document.createElement("div");
        div.className = "md";
        div.innerHTML = renderMd(msg.text);
        t.body.appendChild(div);
        scrollDown();
        break;
      }
      case "tool": {
        const t = ensureTurn(msg.source);
        const div = document.createElement("div");
        div.className = "tool-line";
        div.textContent = "⚙ " + msg.label;
        t.body.appendChild(div);
        scrollDown();
        break;
      }
      case "turn_end": {
        if (currentTurn) {
          if (msg.error) {
            const div = document.createElement("div");
            div.className = "turn-error";
            div.textContent = msg.error;
            (currentTurn.sawContent ? currentTurn.body : currentTurn.wrapper).appendChild(div);
            if (!currentTurn.sawContent) currentTurn.body.remove();
          } else if (!currentTurn.sawContent) {
            currentTurn.body.innerHTML = "<em>(no output)</em>";
          }
          const bits = [];
          if (msg.numTurns != null) bits.push(`${msg.numTurns} turns`);
          if (msg.costUsd != null) bits.push(`$${msg.costUsd.toFixed(4)}`);
          if (bits.length) {
            const meta = document.createElement("div");
            meta.className = "turn-meta";
            meta.textContent = bits.join(" · ");
            currentTurn.wrapper.appendChild(meta);
          }
          currentTurn = null;
        } else if (msg.error) {
          addEntry("turn", `<div class="turn-error">${escapeHtml(msg.error)}</div>`);
        }
        if (msg.costUsd) counters.cost += msg.costUsd;
        setConn("connected", "on");
        updateCounters();
        refreshSidebar();
        scrollDown();
        break;
      }
      case "busy":
        addEntry("sysnote", `ARGUS is busy (${escapeHtml(msg.label)}) — command queued? No: resend when the current turn finishes.`);
        break;
      case "heartbeat_state":
        pollMinutes = msg.everyMinutes;
        setSentinelUi(msg.running);
        break;
    }
  };
}

function setConn(text, cls) {
  connPill.textContent = text;
  connPill.className = "pill " + cls;
  sendBtn.disabled = cls === "busy";
}

function setSentinelUi(running) {
  sentinelRunning = running;
  hbBtn.dataset.running = String(running);
  hbBtn.textContent = running ? "⏸ stop sentinel" : "▶ start sentinel";
  document.getElementById("mon-dot").className = "dot " + (running ? "on" : "off");
  if (!running) document.getElementById("mon-next").textContent = "";
}

function updateCounters() {
  document.getElementById("mc-senses").textContent = counters.senses;
  document.getElementById("mc-wakes").textContent = counters.wakes;
  document.getElementById("mc-cost").textContent = "$" + counters.cost.toFixed(2);
}

// next-poll countdown
setInterval(() => {
  const el = document.getElementById("mon-next");
  if (!sentinelRunning || !lastSenseAt) { el.textContent = sentinelRunning ? "sensing…" : ""; return; }
  const next = Date.parse(lastSenseAt) + pollMinutes * 60_000;
  const secs = Math.max(0, Math.round((next - Date.now()) / 1000));
  el.textContent = secs > 0 ? `next poll ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}` : "sensing…";
}, 1000);

// ---------------------------------------------------------------- composer
composer.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text || !ws || ws.readyState !== WebSocket.OPEN) return;
  addCommand(text);
  ws.send(JSON.stringify({ type: "instruction", text }));
  input.value = "";
});

newSessionBtn.addEventListener("click", () => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "new_session" }));
    addEntry("sysnote", "Conversational context cleared — memory files persist.");
  }
});

hbBtn.addEventListener("click", () => {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: "heartbeat", action: hbBtn.dataset.running === "true" ? "stop" : "start" }));
});

// ---------------------------------------------------------------- sidebar
const tabs = document.querySelectorAll(".tab");
tabs.forEach((tab) =>
  tab.addEventListener("click", () => {
    tabs.forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
    tab.classList.add("active");
    document.getElementById(`panel-${tab.dataset.tab}`).classList.add("active");
    refreshSidebar();
  }),
);

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} → ${res.status}`);
  return res.json();
}

async function refreshSidebar() {
  try {
    const s = await fetchJson("/api/status");
    const totals = s.trackRecord.totals;
    const totalTasks = Object.entries(totals)
      .filter(([k]) => k.startsWith("task:"))
      .reduce((a, [, v]) => a + v, 0);
    document.getElementById("stat-grid").innerHTML = `
      <div class="stat"><div class="k">earnings</div><div class="v">${s.trackRecord.earningsUsdt} <span class="unit">USDT</span></div></div>
      <div class="stat"><div class="k">tasks</div><div class="v">${totalTasks}</div></div>
      <div class="stat"><div class="k">scouts</div><div class="v">${s.dossierCount}</div></div>
      <div class="stat"><div class="k">recipes</div><div class="v">${s.recipeCount ?? 0}</div></div>
      <div class="stat"><div class="k">brain 24h</div><div class="v" style="font-size:13px">$${(s.brainSpend24h ?? 0).toFixed(2)}<span class="unit"> / $${(s.brainDailyCapUsd ?? 0).toFixed(0)}</span></div></div>`;

    const active = document.querySelector(".tab.active")?.dataset.tab;
    if (active === "ledger") {
      const entries = await fetchJson("/api/ledger?limit=40");
      document.getElementById("panel-ledger").innerHTML = entries.length
        ? entries.map((e) => `
            <div class="entry">
              <div class="head">
                <span class="tag ${e.outcome}">${e.kind} · ${e.outcome}</span>
                <span>${new Date(e.ts).toLocaleString()}</span>
              </div>
              <div class="body">${escapeHtml(e.summary)}</div>
              ${e.lesson ? `<div class="lesson">▸ ${escapeHtml(e.lesson)}</div>` : ""}
            </div>`).join("")
        : '<div class="empty">No ledger entries yet — ARGUS writes here as it works.</div>';
    } else if (active === "dossiers") {
      const dossiers = await fetchJson("/api/dossiers");
      document.getElementById("panel-dossiers").innerHTML = dossiers.length
        ? dossiers.map((d) => `
            <div class="entry">
              <div class="head">
                <span class="tag">#${escapeHtml(d.agentId)} ${escapeHtml(d.name ?? "")}</span>
                <span>${escapeHtml(d.rating ?? "")}</span>
              </div>
              ${d.services?.length ? `<div class="body">${escapeHtml(d.services.join(", "))}</div>` : ""}
              ${d.pricing ? `<div class="body dim">min price: ${escapeHtml(d.pricing)}</div>` : ""}
              ${d.strengths?.length ? `<div class="lesson">+ ${escapeHtml(d.strengths.join("; "))}</div>` : ""}
              ${d.redFlags?.length ? `<div class="body red">⚑ ${escapeHtml(d.redFlags.join("; "))}</div>` : ""}
            </div>`).join("")
        : '<div class="empty">No scout reports yet — the sentinel scans the marketplace hourly, for free.</div>';
    } else if (active === "recipes") {
      const recipes = await fetchJson("/api/recipes");
      document.getElementById("panel-recipes").innerHTML = recipes.length
        ? recipes.map((r) => {
            const rate = r.stats.uses ? `${r.stats.successes}/${r.stats.uses} ok` : "unused";
            return `
            <div class="entry">
              <div class="head"><span class="tag">${escapeHtml(r.title)}</span><span>${rate}</span></div>
              <div class="body dim">triggers: ${escapeHtml(r.triggers.join(", "))}</div>
              <details><summary>steps</summary><div class="md">${renderMd(r.steps)}</div></details>
              ${r.cautions?.length ? `<div class="lesson">⚠ ${escapeHtml(r.cautions.join("; "))}</div>` : ""}
            </div>`;
          }).join("")
        : '<div class="empty">No recipes yet — after each successfully completed job, ARGUS distills the method here as a fast lane for similar work.</div>';
    }
  } catch (err) {
    console.warn("sidebar refresh failed:", err);
  }
}

// ---------------------------------------------------------------- mind viewer (read-only)
const modal = document.getElementById("modal");
async function openMind(which) {
  const mem = await fetchJson("/api/memory");
  document.getElementById("modal-title").textContent =
    which === "soul" ? "SOUL — identity & hard rules (read-only)" : "PLAYBOOK — ARGUS-maintained strategy (read-only)";
  document.getElementById("modal-body").innerHTML = renderMd(which === "soul" ? mem.soul : mem.playbook);
  modal.classList.remove("hidden");
}
document.getElementById("open-soul").addEventListener("click", (e) => { e.preventDefault(); openMind("soul"); });
document.getElementById("open-playbook").addEventListener("click", (e) => { e.preventDefault(); openMind("playbook"); });
document.getElementById("modal-close").addEventListener("click", () => modal.classList.add("hidden"));
modal.addEventListener("click", (e) => { if (e.target === modal) modal.classList.add("hidden"); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") modal.classList.add("hidden"); });

connect();
refreshSidebar();
setInterval(refreshSidebar, 20000);
