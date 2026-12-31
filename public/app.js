const STORAGE_TOKEN_KEY = "stonksclanker.adminToken";
const STORAGE_BASE_URL_KEY = "stonksclanker.baseUrl";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const state = {
  token: localStorage.getItem(STORAGE_TOKEN_KEY) || "",
  baseUrl: (localStorage.getItem(STORAGE_BASE_URL_KEY) || "").replace(/\/+$/, ""),
  status: null,
  rooms: null,
  modelsCatalog: null,
  publicLobbies: null,
  activeTab: "tables",
  tableFilter: "all",
  inspectorRoomId: null,
  inspectorTab: "overview",
  inspectorStatus: null,
  inspectorTranscript: null,
  countdownTimer: null,
};

const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toast(message, isError = false) {
  const rack = $("toast-rack");
  const el = document.createElement("div");
  el.className = `toast${isError ? " is-error" : ""}`;
  el.textContent = message;
  rack.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3600);
}

function formatMoney(raw) {
  if (raw === null || raw === undefined || raw === "") return "—";
  const num = Number(raw);
  if (!Number.isFinite(num)) return String(raw);
  return `$${num.toLocaleString("en-US")}`;
}

function parseTimestamp(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum)) return asNum;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function formatRelative(ms) {
  if (!ms) return "—";
  const diffSec = Math.round((ms - Date.now()) / 1000);
  const abs = Math.abs(diffSec);
  if (abs < 60) return diffSec >= 0 ? `in ${abs}s` : `${abs}s ago`;
  const mins = Math.floor(abs / 60);
  const secs = abs % 60;
  if (mins < 60) return diffSec >= 0 ? `in ${mins}m ${secs}s` : `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return diffSec >= 0 ? `in ${hours}h ${mins % 60}m` : `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return diffSec >= 0 ? `in ${days}d ${hours % 24}h` : `${days}d ago`;
}

function formatClock(ms) {
  if (!ms) return "—";
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function shortId(id) {
  if (!id || id.length <= 13) return id || "";
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

function formatTokens(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return "0";
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 10_000) return `${Math.round(num / 1_000)}k`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(Math.round(num));
}

function summarizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let totalTokens = 0;
  let costTotal = 0;
  let hasCost = false;
  let hasTokens = false;

  if (usage.models && typeof usage.models === "object") {
    for (const m of Object.values(usage.models)) {
      if (!m || typeof m !== "object") continue;
      if (typeof m.input === "number") { input += m.input; hasTokens = true; }
      if (typeof m.output === "number") { output += m.output; hasTokens = true; }
      if (typeof m.cacheRead === "number") { cacheRead += m.cacheRead; hasTokens = true; }
      if (typeof m.cacheWrite === "number") { cacheWrite += m.cacheWrite; hasTokens = true; }
      if (typeof m.cacheWrite1h === "number") { cacheWrite += m.cacheWrite1h; hasTokens = true; }
      if (typeof m.totalTokens === "number") { totalTokens += m.totalTokens; hasTokens = true; }
      if (typeof m.cost?.total === "number") { costTotal += m.cost.total; hasCost = true; }
    }
  }
  if (usage.tools && typeof usage.tools === "object") {
    for (const t of Object.values(usage.tools)) {
      if (t && typeof t === "object" && typeof t.cost?.total === "number") {
        costTotal += t.cost.total;
        hasCost = true;
      }
    }
  }
  // Fallback for flat usage objects
  if (!hasCost && !hasTokens) {
    const flatCost = usage.totalCost ?? usage.cost?.total;
    if (typeof flatCost === "number") { costTotal = flatCost; hasCost = true; }
    if (typeof usage.input === "number") { input = usage.input; hasTokens = true; }
    if (typeof usage.output === "number") { output = usage.output; hasTokens = true; }
    if (typeof usage.cacheRead === "number") { cacheRead = usage.cacheRead; hasTokens = true; }
    if (typeof usage.totalTokens === "number") { totalTokens = usage.totalTokens; hasTokens = true; }
  }
  if (!hasCost && !hasTokens) return null;
  if (!totalTokens) totalTokens = input + output + cacheRead + cacheWrite;
  const totalInput = input + cacheRead + cacheWrite;
  const cacheHitPct = totalInput > 0 ? Math.round((cacheRead / totalInput) * 100) : 0;
  return { input, output, cacheRead, cacheWrite, totalTokens, costTotal, hasCost, hasTokens, cacheHitPct };
}

function formatUsageSummary(usage) {
  const s = summarizeUsage(usage);
  if (!s || (s.totalTokens === 0 && s.costTotal === 0)) return "—";
  const parts = [];
  if (s.hasCost) parts.push(`$${s.costTotal.toFixed(4)}`);
  if (s.hasTokens && s.totalTokens > 0) {
    const tokenBits = [`${formatTokens(s.input)} in`, `${formatTokens(s.output)} out`];
    if (s.cacheRead > 0) tokenBits.push(`${formatTokens(s.cacheRead)} cached (${s.cacheHitPct}%)`);
    parts.push(tokenBits.join(" / "));
  }
  return parts.join(" · ") || "—";
}

async function api(path, options = {}) {
  const url = `${state.baseUrl}${path}`;
  const headers = {
    Authorization: `Bearer ${state.token}`,
    ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(url, {
    method: options.method || "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({ error: res.statusText }));
  if (res.status === 401) {
    signOut("Session expired or invalid ADMIN_TOKEN.");
    throw new Error("Unauthorized");
  }
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function showAuth(errorMessage = "") {
  $("auth-screen").hidden = false;
  $("app-shell").hidden = true;
  $("inspector-backdrop").hidden = true;
  $("auth-base-url").value = state.baseUrl;
  const errEl = $("auth-error");
  if (errorMessage) {
    errEl.textContent = errorMessage;
    errEl.hidden = false;
  } else {
    errEl.hidden = true;
  }
}

function showApp() {
  $("auth-screen").hidden = true;
  $("app-shell").hidden = false;
}

function signOut(message = "") {
  state.token = "";
  state.modelsCatalog = null;
  localStorage.removeItem(STORAGE_TOKEN_KEY);
  stopCountdown();
  showAuth(message);
}

function startCountdown() {
  stopCountdown();
  state.countdownTimer = setInterval(renderPollMetric, 1000);
}

function stopCountdown() {
  if (state.countdownTimer) {
    clearInterval(state.countdownTimer);
    state.countdownTimer = null;
  }
}

function renderPollMetric() {
  const polling = state.status?.polling;
  const valEl = $("metric-poll");
  const subEl = $("metric-poll-sub");
  if (!polling) {
    valEl.textContent = "—";
    subEl.textContent = "Loading…";
    return;
  }
  const intervalSec = Math.round((polling.intervalMs || 120000) / 1000);
  if (!polling.nextPollAt) {
    valEl.textContent = "Idle";
    valEl.style.color = "var(--ink-secondary)";
    subEl.textContent = "Alarm disarmed (0 active)";
    return;
  }
  valEl.style.color = "var(--emerald)";
  const remaining = Math.max(0, Math.ceil((polling.nextPollAt - Date.now()) / 1000));
  const mins = Math.floor(remaining / 60);
  const secs = remaining % 60;
  valEl.textContent = remaining === 0 ? "Due now" : `${mins}:${String(secs).padStart(2, "0")}`;
  subEl.textContent = `Every ${intervalSec}s · ${formatClock(polling.nextPollAt)}`;
}

function renderMetrics() {
  const s = state.status;
  if (!s) return;
  $("metric-active").textContent = String(s.counts?.active ?? 0);
  $("metric-total-sub").textContent = `${s.counts?.total ?? 0} total enrolled`;
  $("metric-paused").textContent = String(s.counts?.paused ?? 0);
  $("metric-completed").textContent = String(s.counts?.completed ?? 0);

  renderPollMetric();

  const wh = s.webhook || {};
  const whEl = $("metric-webhook");
  const whSub = $("metric-webhook-sub");
  if (wh.lastSyncError) {
    whEl.textContent = "Error";
    whEl.style.color = "var(--crimson)";
    whSub.textContent = wh.lastSyncError;
  } else if (wh.hookId) {
    const activeCount = s.counts?.active ?? 0;
    whEl.textContent = activeCount > 0 ? "Armed" : "Standby";
    whEl.style.color = activeCount > 0 ? "var(--emerald)" : "var(--ink-secondary)";
    whSub.textContent = wh.lastSyncedAt ? `Synced ${formatRelative(wh.lastSyncedAt)}` : wh.hookId;
  } else {
    whEl.textContent = "Unset";
    whEl.style.color = "var(--amber)";
    whSub.textContent = "Click Sync Webhook";
  }
}

function getMergedTables() {
  const seated = state.rooms?.seated || [];
  const enrolled = state.rooms?.enrolled || [];
  const activeTables = state.status?.activeTables || [];
  const tableStatusById = new Map(activeTables.map((t) => [t.roomId, t.table]));
  const seen = new Set();
  const rows = [];

  for (const room of seated) {
    seen.add(room.roomId);
    const updatedAt = Math.max(
      parseTimestamp(room.updatedAt),
      parseTimestamp(room.createdAt),
      parseTimestamp(room.enrollment?.updatedAt),
      parseTimestamp(room.enrollment?.lastEventAt),
      parseTimestamp(room.enrollment?.enrolledAt),
    );
    rows.push({
      roomId: room.roomId,
      name: room.name || shortId(room.roomId),
      shortCode: room.shortCode || "",
      deepLinkUrl: room.deepLinkUrl || "",
      gameStatus: room.status || "unknown",
      mode: room.mode || "",
      agentPolicy: room.agentPolicy || "",
      playerCount: room.playerCount,
      isYourTurn: Boolean(room.isYourTurn),
      mustSettleCrashes: Boolean(room.mustSettleCrashes),
      yourNetWorth: room.yourNetWorth,
      rank: room.rank,
      options: room.options || {},
      enrollment: room.enrollment || null,
      liveTable: tableStatusById.get(room.roomId) || null,
      updatedAt,
    });
  }

  for (const enr of enrolled) {
    if (seen.has(enr.roomId)) continue;
    const updatedAt = Math.max(
      parseTimestamp(enr.updatedAt),
      parseTimestamp(enr.lastEventAt),
      parseTimestamp(enr.enrolledAt),
    );
    rows.push({
      roomId: enr.roomId,
      name: enr.notes || shortId(enr.roomId),
      shortCode: "",
      deepLinkUrl: "",
      gameStatus: enr.status === "completed" ? "finished" : "unknown",
      mode: "",
      agentPolicy: "",
      playerCount: null,
      isYourTurn: false,
      mustSettleCrashes: false,
      yourNetWorth: null,
      rank: null,
      options: {},
      enrollment: enr,
      liveTable: tableStatusById.get(enr.roomId) || null,
      updatedAt,
    });
  }

  // Sort newest first by most recent activity timestamp.
  rows.sort((a, b) => (b.updatedAt - a.updatedAt) || a.roomId.localeCompare(b.roomId));
  return rows;
}

function renderTables() {
  const container = $("tables-content");
  const rows = getMergedTables();
  const filtered = rows.filter((r) => {
    const st = r.enrollment?.status;
    if (state.tableFilter === "enrolled") return st === "active" || st === "paused";
    if (state.tableFilter === "human") return (!r.enrollment || st === "detached") && r.gameStatus !== "finished";
    if (state.tableFilter === "finished") return r.gameStatus === "finished" || st === "completed" || st === "detached";
    return true;
  });

  $("tables-summary").textContent = `${filtered.length} of ${rows.length} tables`;

  if (state.rooms?.seatedError) {
    toast(`list_my_rooms error: ${state.rooms.seatedError}`, true);
  }

  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>No tables match this filter</strong>
        <span>Join a lobby in the "Join a Lobby" tab, or join on La Bolsa and click Refresh.</span>
      </div>`;
    return;
  }

  const trs = filtered
    .map((r) => {
      const enr = r.enrollment;
      let statusBadge = `<span class="badge badge-neutral">Human</span>`;
      if (enr?.status === "active") {
        const running = Boolean(r.liveTable?.live?.run);
        statusBadge = `<span class="badge badge-active"><span class="dot"></span>${running ? "Playing" : "Active"}</span>`;
      } else if (enr?.status === "paused") {
        statusBadge = `<span class="badge badge-paused">Paused</span>`;
      } else if (enr?.status === "completed") {
        statusBadge = `<span class="badge badge-neutral">Completed</span>`;
      } else if (enr?.status === "detached") {
        statusBadge = `<span class="badge badge-neutral">Detached</span>`;
      }

      const urgency = r.mustSettleCrashes
        ? `<span class="badge badge-error">Crash Settlement</span>`
        : r.isYourTurn
          ? `<span class="badge badge-warn">Your Turn</span>`
          : "";

      const variants = [];
      if (r.mode) variants.push(r.mode);
      if (r.options?.splits === false) variants.push("no-splits");
      if (r.options?.purchaseLimit === true) variants.push("10-sh cap");
      if (r.playerCount) variants.push(`${r.playerCount}p`);

      const titleHtml = r.deepLinkUrl
        ? `<a class="room-name" href="${esc(r.deepLinkUrl)}" target="_blank" rel="noopener">${esc(r.name)}</a>`
        : `<span class="room-name">${esc(r.name)}</span>`;

      const liveSpend = summarizeUsage(r.liveTable?.usage);
      const spendChip = liveSpend && liveSpend.hasCost && liveSpend.costTotal > 0 ? `$${liveSpend.costTotal.toFixed(4)}` : "";
      const modelParts = [];
      if (enr?.overrides?.thinkingLevel) modelParts.push(enr.overrides.thinkingLevel);
      if (enr?.overrides?.modelId) modelParts.push(enr.overrides.modelId.split("/").pop());
      if (spendChip) modelParts.push(spendChip);
      const modelLine = modelParts.length > 0
        ? `<span class="mono muted" style="font-size:11px">${esc(modelParts.join(" · "))}</span>`
        : "";

      const actions = [];
      if (!enr) {
        if (r.gameStatus !== "finished") {
          actions.push(`<button class="btn btn-sm btn-emerald" data-action="open-attach" data-room="${esc(r.roomId)}" data-name="${esc(r.name)}">Attach</button>`);
        } else {
          // Allow inspecting previously detached finished rooms to recover transcripts.
          actions.push(`<button class="btn btn-sm" data-action="inspect" data-room="${esc(r.roomId)}">Inspect</button>`);
        }
      } else {
        actions.push(`<button class="btn btn-sm" data-action="inspect" data-room="${esc(r.roomId)}">Inspect</button>`);
        if (enr.status === "active") {
          actions.push(`<button class="btn btn-sm" data-action="trigger" data-room="${esc(r.roomId)}">Trigger</button>`);
          actions.push(`<button class="btn btn-sm" data-action="pause" data-room="${esc(r.roomId)}">Pause</button>`);
          actions.push(`<button class="btn btn-sm btn-danger" data-action="detach" data-room="${esc(r.roomId)}" data-name="${esc(r.name)}">Detach</button>`);
        } else if (enr.status === "paused") {
          actions.push(`<button class="btn btn-sm btn-emerald" data-action="resume" data-room="${esc(r.roomId)}">Resume</button>`);
          actions.push(`<button class="btn btn-sm btn-danger" data-action="detach" data-room="${esc(r.roomId)}" data-name="${esc(r.name)}">Detach</button>`);
        } else {
          if (r.gameStatus !== "finished") {
            actions.push(`<button class="btn btn-sm btn-emerald" data-action="open-attach" data-room="${esc(r.roomId)}" data-name="${esc(r.name)}">Re-attach</button>`);
          }
          actions.push(`<button class="btn btn-sm btn-ghost" data-action="purge" data-room="${esc(r.roomId)}" data-name="${esc(r.name)}" title="Remove from Control Plane list (transcript remains in TablePlayer DO)">Hide</button>`);
        }
      }

      const updatedMeta = r.updatedAt
        ? `<span title="${esc(new Date(r.updatedAt).toLocaleString())}">· ${esc(formatRelative(r.updatedAt))}</span>`
        : "";

      return `
        <tr>
          <td>
            <div class="room-title-row">
              ${titleHtml}
              ${r.shortCode ? `<span class="room-code">${esc(r.shortCode)}</span>` : ""}
              ${urgency}
            </div>
            <div class="room-meta">
              <button class="room-id-chip" data-copy="${esc(r.roomId)}" title="Copy room UUID">${esc(shortId(r.roomId))}</button>
              ${updatedMeta}
              ${variants.length ? `<span>· ${esc(variants.join(" · "))}</span>` : ""}
              ${enr?.notes ? `<span>· ${esc(enr.notes)}</span>` : ""}
            </div>
          </td>
          <td>
            <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-start">
              ${statusBadge}
              ${modelLine}
            </div>
          </td>
          <td class="mono">${esc(r.gameStatus)}</td>
          <td class="mono">${formatMoney(r.yourNetWorth)}${r.rank ? ` <span class="muted">(#${esc(r.rank)})</span>` : ""}</td>
          <td>
            <div class="row-actions">${actions.join("")}</div>
          </td>
        </tr>`;
    })
    .join("");

  container.innerHTML = `
    <table class="ledger-table">
      <thead>
        <tr>
          <th>Table</th>
          <th>Clanker</th>
          <th>Match</th>
          <th>Position</th>
          <th style="text-align:right">Actions</th>
        </tr>
      </thead>
      <tbody>${trs}</tbody>
    </table>`;
}

function renderPublicLobbies() {
  const container = $("public-lobbies-content");
  if (!state.publicLobbies) {
    container.innerHTML = `<div class="empty-state"><strong>Loading public lobbies…</strong></div>`;
    return;
  }
  const rooms = state.publicLobbies.rooms || state.publicLobbies.items || (Array.isArray(state.publicLobbies) ? state.publicLobbies : []);
  if (rooms.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>No public joinable lobbies found</strong>
        <span>Try clearing your search or paste a private invite token above.</span>
      </div>`;
    return;
  }

  const trs = rooms
    .map((room) => {
      const id = room.roomId || room.id || "";
      const opts = room.options || {};
      const seats = room.maxPlayers ? `${room.playerCount ?? "?"}/${room.maxPlayers}` : String(room.playerCount ?? "—");
      const requiresPass = Boolean(room.hasPasscode || room.requiresPasscode || room.passcodeRequired);
      return `
        <tr>
          <td>
            <div class="room-title-row">
              <span class="room-name">${esc(room.name || shortId(id))}</span>
              ${room.shortCode ? `<span class="room-code">${esc(room.shortCode)}</span>` : ""}
              ${requiresPass ? `<span class="badge badge-warn">Passcode</span>` : ""}
            </div>
            <div class="room-meta">
              <button class="room-id-chip" data-copy="${esc(id)}" title="Copy room UUID">${esc(shortId(id))}</button>
              ${room.agentPolicy ? `<span>· ${esc(room.agentPolicy)}</span>` : ""}
            </div>
          </td>
          <td class="mono">${esc(room.mode || "—")}</td>
          <td class="mono">${esc(seats)}</td>
          <td class="mono">${opts.splits === false ? "no-splits" : "splits"}${opts.purchaseLimit ? " · 10-cap" : ""}</td>
          <td>
            <div class="row-actions">
              <button class="btn btn-sm btn-primary" data-action="join-public" data-room="${esc(id)}" data-passcode="${requiresPass ? "1" : "0"}">Join &amp; Ready</button>
            </div>
          </td>
        </tr>`;
    })
    .join("");

  container.innerHTML = `
    <table class="ledger-table">
      <thead>
        <tr>
          <th>Lobby</th>
          <th>Mode</th>
          <th>Seats</th>
          <th>Rules</th>
          <th style="text-align:right">Action</th>
        </tr>
      </thead>
      <tbody>${trs}</tbody>
    </table>`;
}

function populateProviderSelect(selectEl) {
  const catalog = state.modelsCatalog;
  if (!catalog || !selectEl) return;
  const currentValue = selectEl.value;
  const options = [
    `<option value="">inherit default (${esc(catalog.defaultProvider)})</option>`,
    ...catalog.providers.map((p) => {
      const suffix = p.configured ? "" : ` (${p.envVar} not set)`;
      return `<option value="${esc(p.id)}">${esc(p.id)}${esc(suffix)}</option>`;
    }),
  ];
  selectEl.innerHTML = options.join("");
  selectEl.value = currentValue;
}

function populateModelDatalist(providerValue, datalistEl, inputEl) {
  const catalog = state.modelsCatalog;
  if (!catalog || !datalistEl) return;
  const effectiveProvider = providerValue || catalog.defaultProvider;
  const provider = catalog.providers.find((p) => p.id === effectiveProvider);
  const models = provider?.models || [];
  datalistEl.innerHTML = models
    .map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`)
    .join("");
  if (inputEl) {
    if (!providerValue || providerValue === catalog.defaultProvider) {
      inputEl.placeholder = `inherit (${catalog.defaultModelId})`;
    } else if (effectiveProvider === "openrouter") {
      inputEl.placeholder = "e.g. anthropic/claude-sonnet-4.5 or openai/gpt-4.1";
    } else {
      inputEl.placeholder = `model ID for ${effectiveProvider}`;
    }
  }
}

async function loadModelsCatalog() {
  try {
    state.modelsCatalog = await api("/admin/models");
    populateProviderSelect($("cfg-provider"));
    populateProviderSelect($("attach-provider"));
    populateModelDatalist($("cfg-provider").value, $("cfg-model-options"), $("cfg-model"));
    populateModelDatalist($("attach-provider").value, $("attach-model-options"), $("attach-model"));
  } catch {
    // Non-fatal: inputs still work even if catalog endpoint is unavailable.
  }
}

async function loadAll() {
  const [status, rooms] = await Promise.all([
    api("/admin/status"),
    api("/admin/rooms"),
    state.modelsCatalog ? Promise.resolve() : loadModelsCatalog(),
  ]);
  state.status = status;
  state.rooms = rooms;
  renderMetrics();
  renderTables();
  if (state.inspectorRoomId) {
    await refreshInspector(false);
  }
}

async function loadPublicLobbies(q = "") {
  const container = $("public-lobbies-content");
  container.innerHTML = `<div class="empty-state"><strong>Loading public lobbies…</strong></div>`;
  try {
    const qs = q ? `?q=${encodeURIComponent(q)}` : "";
    const res = await api(`/admin/rooms/public${qs}`);
    state.publicLobbies = res.data;
    renderPublicLobbies();
  } catch (err) {
    container.innerHTML = `<div class="empty-state"><strong>Failed to load public lobbies</strong><span>${esc(err.message)}</span></div>`;
    throw err;
  }
}

function switchTab(tab) {
  state.activeTab = tab;
  $("tab-tables").setAttribute("aria-selected", String(tab === "tables"));
  $("tab-lobbies").setAttribute("aria-selected", String(tab === "lobbies"));
  $("view-tables").hidden = tab !== "tables";
  $("tables-filters").hidden = tab !== "tables";
  $("view-lobbies").hidden = tab !== "lobbies";
  if (tab === "lobbies" && !state.publicLobbies) {
    loadPublicLobbies().catch((err) => toast(err.message, true));
  }
}

// Inspector Drawer
async function openInspector(roomId) {
  state.inspectorRoomId = roomId;
  state.inspectorTab = "overview";
  state.inspectorStatus = null;
  state.inspectorTranscript = null;
  $("inspector-backdrop").hidden = false;
  switchInspectorTab("overview");
  await refreshInspector(true);
}

function closeInspector() {
  state.inspectorRoomId = null;
  $("inspector-backdrop").hidden = true;
}

function switchInspectorTab(tab) {
  state.inspectorTab = tab;
  $("dtab-overview").setAttribute("aria-selected", String(tab === "overview"));
  $("dtab-transcript").setAttribute("aria-selected", String(tab === "transcript"));
  $("inspector-overview").hidden = tab !== "overview";
  $("inspector-transcript").hidden = tab !== "transcript";
  if (tab === "transcript" && !state.inspectorTranscript && state.inspectorRoomId) {
    loadTranscript(state.inspectorRoomId).catch((err) => toast(err.message, true));
  }
}

async function refreshInspector(populateForm) {
  const roomId = state.inspectorRoomId;
  if (!roomId) return;
  const data = await api(`/admin/rooms/${encodeURIComponent(roomId)}/status`);
  state.inspectorStatus = data;

  const seated = (state.rooms?.seated || []).find((r) => r.roomId === roomId);
  $("inspector-title").textContent = seated?.name || data.enrolled?.notes || shortId(roomId);
  $("inspector-subtitle").textContent = roomId;

  const enr = data.enrolled;
  const tbl = data.table || {};
  const usageLabel = formatUsageSummary(tbl.usage);

  const actions = [];
  const isArchived = !enr || enr.status === "completed" || enr.status === "detached";
  if (enr?.status === "active") {
    actions.push(`<button class="btn btn-sm btn-primary" data-iaction="trigger">Trigger Turn</button>`);
    actions.push(`<button class="btn btn-sm" data-iaction="pause">Pause</button>`);
  } else if (enr?.status === "paused") {
    actions.push(`<button class="btn btn-sm btn-emerald" data-iaction="resume">Resume</button>`);
  }
  if (!isArchived) {
    actions.push(`<button class="btn btn-sm" data-iaction="abort">Abort Run</button>`);
    actions.push(`<button class="btn btn-sm" data-iaction="reset">Reset Context</button>`);
    actions.push(`<button class="btn btn-sm btn-danger" data-iaction="detach">Detach</button>`);
  } else {
    actions.push(`<button class="btn btn-sm btn-primary" data-iaction="download-json">Download Transcript JSON</button>`);
    actions.push(`<button class="btn btn-sm" data-iaction="download-jsonl">Download JSONL</button>`);
  }
  $("inspector-actions").innerHTML = actions.join("");
  $("inspector-archive-note").hidden = !isArchived;
  $("inspector-config-section").hidden = !enr;

  const kvs = [
    ["Enrollment", enr ? enr.status : "archived (not enrolled)"],
    ["MCP Session", tbl.mcpConnected ? "Connected" : "Lazy / Disconnected"],
    ["Active Model", tbl.agent?.model ? `${tbl.agent.model.provider}/${tbl.agent.model.modelId}` : "—"],
    ["Thinking / Skill", `${tbl.agent?.thinkingLevel ?? "—"} · ${tbl.agent?.skillTag ?? "—"}`],
    ["Run State", tbl.live?.run ? `Running (turn ${tbl.live.run.turns ?? 0})` : tbl.live?.runFailure ? `Failed: ${tbl.live.runFailure.reason}` : "Idle"],
    ["Inbox Queue", String(tbl.inboxCount ?? 0)],
    ["Last Event", enr?.lastEventKind ? `${enr.lastEventKind} (${formatRelative(enr.lastEventAt)})` : "None yet"],
    ["Usage / Cost", usageLabel],
  ];

  $("inspector-kv").innerHTML = kvs
    .map(
      ([k, v]) => `
        <div class="kv-item">
          <dt>${esc(k)}</dt>
          <dd class="mono">${esc(v)}</dd>
        </div>`,
    )
    .join("");

  if (populateForm && enr) {
    populateProviderSelect($("cfg-provider"));
    $("cfg-provider").value = enr.overrides?.modelProvider || "";
    populateModelDatalist($("cfg-provider").value, $("cfg-model-options"), $("cfg-model"));
    $("cfg-model").value = enr.overrides?.modelId || "";
    $("cfg-thinking").value = enr.overrides?.thinkingLevel || "";
    $("cfg-skill").value = enr.overrides?.skillTag || "";
    $("cfg-notes").value = enr.notes || "";
  }
}

async function loadTranscript(roomId, { all = false } = {}) {
  const list = $("transcript-entries");
  const meta = $("transcript-meta");
  const loadAllBtn = $("btn-transcript-all");
  list.innerHTML = `<div class="empty-state"><strong>Loading transcript…</strong></div>`;
  let data;
  try {
    const qs = all ? "all=true" : "limit=40";
    data = await api(`/admin/rooms/${encodeURIComponent(roomId)}/transcript?${qs}`);
  } catch (err) {
    list.innerHTML = `<div class="empty-state"><strong>Failed to load transcript</strong><span>${esc(err.message)}</span></div>`;
    meta.textContent = "Error";
    loadAllBtn.hidden = true;
    throw err;
  }
  state.inspectorTranscript = data;
  const entries = data.entries || [];
  meta.textContent = all
    ? `All ${entries.length} entries${data.hasMore ? " (capped)" : ""}`
    : data.hasMore
      ? `Latest ${entries.length} entries (older exist)`
      : `${entries.length} entries`;
  loadAllBtn.hidden = all || !data.hasMore;

  if (entries.length === 0) {
    list.innerHTML = `<div class="empty-state"><strong>No transcript entries yet</strong><span>Trigger a turn or wait for a webhook to see the clanker's reasoning.</span></div>`;
    return;
  }

  list.innerHTML = entries
    .map((e) => {
      const baseLabel = e.toolName ? `tool:${e.toolName}` : e.role || e.kind;
      const modelTag = e.isError && e.model ? ` · ${e.provider ? `${e.provider}/` : ""}${e.model}` : "";
      const label = `${baseLabel}${modelTag}`;
      const toolCallsHtml = (e.toolCalls || [])
        .map((tc) => {
          if (tc.name === "codemode" && tc.arguments && typeof tc.arguments.code === "string") {
            return `<div class="tool-call-chip">codemode:\n${esc(tc.arguments.code)}</div>`;
          }
          return `<div class="tool-call-chip">${esc(tc.name)}(${esc(JSON.stringify(tc.arguments))})</div>`;
        })
        .join("");
      const nestedCallsHtml = (e.nestedCalls || [])
        .map((nc) => {
          const meta = nc.durationMs !== undefined ? `${nc.status}, ${nc.durationMs}ms` : nc.status;
          const err = nc.error ? ` — ${nc.error}` : "";
          return `<div class="tool-call-chip">↳ ${esc(nc.name)}(${esc(nc.args || "")}) [${esc(meta)}]${esc(err)}</div>`;
        })
        .join("");
      return `
        <article class="entry-item${e.isError ? " is-error" : ""}">
          <div class="entry-head">
            <strong>${esc(label)}</strong>
            <span>${e.timestamp ? esc(formatClock(e.timestamp)) : esc(e.kind)}</span>
          </div>
          ${e.thinking ? `<div class="entry-thinking">${esc(e.thinking)}</div>` : ""}
          ${e.errorMessage ? `<p class="entry-text">${esc(e.errorMessage)}</p>` : ""}
          ${e.text ? `<p class="entry-text">${esc(e.text)}</p>` : ""}
          ${toolCallsHtml ? `<div class="entry-tools">${toolCallsHtml}</div>` : ""}
          ${nestedCallsHtml ? `<div class="entry-tools">${nestedCallsHtml}</div>` : ""}
        </article>`;
    })
    .join("");
}

async function downloadTranscript(roomId, format) {
  const url = `${state.baseUrl}/admin/rooms/${encodeURIComponent(roomId)}/transcript?all=true&format=${encodeURIComponent(format)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${state.token}` },
  });
  if (res.status === 401) {
    signOut("Session expired or invalid ADMIN_TOKEN.");
    return;
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || `Export failed (${res.status})`);
  }
  const blob = await res.blob();
  const ext = format === "jsonl" ? "jsonl" : "json";
  const a = document.createElement("a");
  const objectUrl = URL.createObjectURL(blob);
  a.href = objectUrl;
  a.download = `stonksclanker-${roomId}-transcript.${ext}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  toast(`Downloaded ${ext.toUpperCase()} transcript`);
}

// Event bindings
$("auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const token = $("auth-token").value.trim();
  const baseUrl = $("auth-base-url").value.trim().replace(/\/+$/, "");
  if (!token) return;
  const btn = $("auth-submit");
  btn.disabled = true;
  $("auth-error").hidden = true;
  state.token = token;
  state.baseUrl = baseUrl;
  try {
    await loadAll();
    localStorage.setItem(STORAGE_TOKEN_KEY, token);
    localStorage.setItem(STORAGE_BASE_URL_KEY, baseUrl);
    showApp();
    startCountdown();
  } catch (err) {
    state.token = "";
    showAuth(err.message || "Failed to connect");
  } finally {
    btn.disabled = false;
  }
});

$("btn-sign-out").addEventListener("click", () => signOut());

$("btn-refresh").addEventListener("click", async () => {
  try {
    await loadAll();
    if (state.activeTab === "lobbies") {
      await loadPublicLobbies($("public-search-input").value.trim());
    }
    toast("Refreshed");
  } catch (err) {
    toast(err.message, true);
  }
});

$("btn-poll-now").addEventListener("click", async () => {
  try {
    const res = await api("/admin/poll", { method: "POST" });
    toast(res.matchedItems ? `Dispatched ${res.matchedItems} action item(s)` : "Poll complete — nothing pending");
    await loadAll();
  } catch (err) {
    toast(err.message, true);
  }
});

// Webhook sync modal
$("btn-webhook-modal").addEventListener("click", () => {
  const saved = state.status?.webhook || {};
  const defaultUrl = saved.webhookUrl || `${state.baseUrl || window.location.origin}/webhook`;
  $("wh-url").value = defaultUrl;
  $("wh-name").value = saved.hookName || "";
  $("wh-test").checked = false;
  $("webhook-modal").showModal();
});

$("btn-close-webhook-modal").addEventListener("click", () => $("webhook-modal").close());
$("btn-cancel-webhook").addEventListener("click", () => $("webhook-modal").close());

$("webhook-sync-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const webhookUrl = $("wh-url").value.trim();
  const hookName = $("wh-name").value.trim();
  const test = $("wh-test").checked;
  try {
    const res = await api("/admin/webhook/sync", {
      method: "POST",
      body: {
        ...(webhookUrl ? { webhookUrl } : {}),
        ...(hookName ? { hookName } : {}),
        test,
      },
    });
    $("webhook-modal").close();
    toast(res.enabled ? `Webhook synced (${res.roomIds?.length ?? "all"} active room(s))` : "Webhook synced (standby — 0 active rooms)");
    await loadAll();
  } catch (err) {
    toast(err.message, true);
  }
});

// Attach modal
$("btn-close-attach-modal").addEventListener("click", () => $("attach-modal").close());
$("btn-cancel-attach").addEventListener("click", () => $("attach-modal").close());
$("attach-provider").addEventListener("change", () => {
  populateModelDatalist($("attach-provider").value, $("attach-model-options"), $("attach-model"));
});

$("attach-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const roomId = $("attach-room-id").value;
  const modelProvider = $("attach-provider").value || undefined;
  const modelId = $("attach-model").value.trim() || undefined;
  const thinkingLevel = $("attach-thinking").value || undefined;
  const notes = $("attach-notes").value.trim() || undefined;
  const ready = $("attach-ready").checked;
  const trigger = $("attach-trigger").checked;
  if (modelProvider && state.modelsCatalog && modelProvider !== state.modelsCatalog.defaultProvider && !modelId) {
    toast(`Choose a Model ID for ${modelProvider} when overriding the provider.`, true);
    $("attach-model").focus();
    return;
  }
  try {
    await api(`/admin/rooms/${encodeURIComponent(roomId)}/attach`, {
      method: "POST",
      body: { modelProvider, modelId, thinkingLevel, notes, ready, trigger },
    });
    $("attach-modal").close();
    toast("Clanker attached to table");
    await loadAll();
  } catch (err) {
    toast(err.message, true);
  }
});

// Tabs & Filters
$("tab-tables").addEventListener("click", () => switchTab("tables"));
$("tab-lobbies").addEventListener("click", () => switchTab("lobbies"));

$("tables-filters").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-filter]");
  if (!btn) return;
  state.tableFilter = btn.dataset.filter;
  for (const el of $("tables-filters").querySelectorAll(".filter-pill")) {
    el.classList.toggle("is-active", el === btn);
  }
  renderTables();
});

// Direct Join Form
$("join-direct-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const raw = $("join-token-or-id").value.trim();
  const passcode = $("join-passcode").value.trim() || undefined;
  const thinkingLevel = $("join-thinking").value || undefined;
  if (!raw) return;
  const body = UUID_RE.test(raw)
    ? { roomId: raw, passcode, thinkingLevel, ready: true }
    : { invitation: raw, passcode, thinkingLevel, ready: true };
  try {
    const res = await api("/admin/rooms/join", { method: "POST", body });
    $("join-token-or-id").value = "";
    $("join-passcode").value = "";
    toast(`Joined & enrolled ${shortId(res.roomId)}`);
    await loadAll();
    switchTab("tables");
  } catch (err) {
    toast(err.message, true);
  }
});

$("public-search-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await loadPublicLobbies($("public-search-input").value.trim());
  } catch (err) {
    toast(err.message, true);
  }
});

// Delegated table & copy actions
document.addEventListener("click", async (e) => {
  const copyBtn = e.target.closest("[data-copy]");
  if (copyBtn) {
    try {
      await navigator.clipboard.writeText(copyBtn.dataset.copy);
      toast("Copied room UUID");
    } catch {
      toast(copyBtn.dataset.copy);
    }
    return;
  }

  const actionBtn = e.target.closest("[data-action]");
  if (!actionBtn) return;
  const action = actionBtn.dataset.action;
  const roomId = actionBtn.dataset.room;
  const roomName = actionBtn.dataset.name || shortId(roomId);

  try {
    if (action === "open-attach") {
      $("attach-room-id").value = roomId;
      $("attach-room-label").textContent = `${roomName} (${roomId})`;
      populateProviderSelect($("attach-provider"));
      $("attach-provider").value = "";
      $("attach-model").value = "";
      populateModelDatalist("", $("attach-model-options"), $("attach-model"));
      $("attach-thinking").value = "";
      $("attach-notes").value = "";
      $("attach-ready").checked = false;
      $("attach-trigger").checked = true;
      $("attach-modal").showModal();
      return;
    }
    if (action === "inspect") {
      await openInspector(roomId);
      return;
    }
    if (action === "trigger") {
      await api(`/admin/rooms/${encodeURIComponent(roomId)}/trigger`, { method: "POST", body: {} });
      toast(`Triggered ${roomName}`);
    } else if (action === "pause") {
      await api(`/admin/rooms/${encodeURIComponent(roomId)}/pause`, { method: "POST", body: {} });
      toast(`Paused ${roomName}`);
      await loadAll();
    } else if (action === "resume") {
      await api(`/admin/rooms/${encodeURIComponent(roomId)}/resume`, { method: "POST", body: {} });
      toast(`Resumed ${roomName}`);
      await loadAll();
    } else if (action === "detach") {
      if (!confirm(`Detach clanker from "${roomName}"? This aborts any active run and clears its async pre-queue. Transcript history stays archived.`)) return;
      await api(`/admin/rooms/${encodeURIComponent(roomId)}`, { method: "DELETE", body: {} });
      toast(`Detached ${roomName}`);
      await loadAll();
    } else if (action === "purge") {
      if (!confirm(`Hide "${roomName}" from the Control Plane list? Its transcript remains preserved in the TablePlayer Durable Object.`)) return;
      await api(`/admin/rooms/${encodeURIComponent(roomId)}?purge=true`, { method: "DELETE", body: { clearPrequeue: false, purge: true } });
      if (state.inspectorRoomId === roomId) closeInspector();
      toast(`Removed ${roomName} from list`);
      await loadAll();
    } else if (action === "join-public") {
      let passcode;
      if (actionBtn.dataset.passcode === "1") {
        passcode = prompt("Enter lobby passcode:");
        if (!passcode) return;
      }
      const res = await api("/admin/rooms/join", {
        method: "POST",
        body: { roomId, passcode, ready: true },
      });
      toast(`Joined & enrolled ${shortId(res.roomId)}`);
      await loadAll();
      switchTab("tables");
    }
  } catch (err) {
    toast(err.message, true);
  }
});

// Inspector controls
$("btn-close-inspector").addEventListener("click", closeInspector);
$("inspector-backdrop").addEventListener("click", (e) => {
  if (e.target === $("inspector-backdrop")) closeInspector();
});
$("dtab-overview").addEventListener("click", () => switchInspectorTab("overview"));
$("dtab-transcript").addEventListener("click", () => switchInspectorTab("transcript"));
$("btn-refresh-transcript").addEventListener("click", () => {
  if (state.inspectorRoomId) {
    loadTranscript(state.inspectorRoomId).catch((err) => toast(err.message, true));
  }
});
$("btn-transcript-all").addEventListener("click", () => {
  if (state.inspectorRoomId) {
    loadTranscript(state.inspectorRoomId, { all: true }).catch((err) => toast(err.message, true));
  }
});
$("btn-download-json").addEventListener("click", () => {
  if (state.inspectorRoomId) {
    downloadTranscript(state.inspectorRoomId, "raw").catch((err) => toast(err.message, true));
  }
});
$("btn-download-jsonl").addEventListener("click", () => {
  if (state.inspectorRoomId) {
    downloadTranscript(state.inspectorRoomId, "jsonl").catch((err) => toast(err.message, true));
  }
});

$("inspector-actions").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-iaction]");
  if (!btn || !state.inspectorRoomId) return;
  const roomId = state.inspectorRoomId;
  const act = btn.dataset.iaction;
  try {
    if (act === "trigger") {
      await api(`/admin/rooms/${encodeURIComponent(roomId)}/trigger`, { method: "POST", body: {} });
      toast("Triggered turn check");
    } else if (act === "pause") {
      await api(`/admin/rooms/${encodeURIComponent(roomId)}/pause`, { method: "POST", body: {} });
      toast("Table paused");
    } else if (act === "resume") {
      await api(`/admin/rooms/${encodeURIComponent(roomId)}/resume`, { method: "POST", body: {} });
      toast("Table resumed");
    } else if (act === "abort") {
      await api(`/admin/rooms/${encodeURIComponent(roomId)}/abort`, { method: "POST" });
      toast("Aborted active run");
    } else if (act === "reset") {
      const handoff = prompt("Optional handoff note for fresh context (leave blank for clean reset):");
      if (handoff === null) return;
      await api(`/admin/rooms/${encodeURIComponent(roomId)}/reset`, {
        method: "POST",
        body: handoff ? { handoff } : {},
      });
      toast("Reset table context");
      state.inspectorTranscript = null;
    } else if (act === "detach") {
      if (!confirm("Detach clanker from this table? Aborts any running turn and clears pre-queue. Transcript stays archived.")) return;
      await api(`/admin/rooms/${encodeURIComponent(roomId)}`, { method: "DELETE", body: {} });
      toast("Table detached");
    } else if (act === "download-json") {
      await downloadTranscript(roomId, "raw");
      return;
    } else if (act === "download-jsonl") {
      await downloadTranscript(roomId, "jsonl");
      return;
    }
    await loadAll();
  } catch (err) {
    toast(err.message, true);
  }
});

$("cfg-provider").addEventListener("change", () => {
  populateModelDatalist($("cfg-provider").value, $("cfg-model-options"), $("cfg-model"));
});

$("inspector-config-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.inspectorRoomId) return;
  const modelProvider = $("cfg-provider").value.trim() || null;
  const modelId = $("cfg-model").value.trim() || null;
  if (modelProvider && state.modelsCatalog && modelProvider !== state.modelsCatalog.defaultProvider && !modelId) {
    toast(`Choose a Model ID for ${modelProvider} when overriding the provider.`, true);
    $("cfg-model").focus();
    return;
  }
  const body = {
    modelProvider,
    modelId,
    thinkingLevel: $("cfg-thinking").value || null,
    skillTag: $("cfg-skill").value.trim() || null,
    notes: $("cfg-notes").value.trim() || null,
  };
  try {
    await api(`/admin/rooms/${encodeURIComponent(state.inspectorRoomId)}/config`, {
      method: "POST",
      body,
    });
    toast("Saved per-table overrides");
    await loadAll();
  } catch (err) {
    toast(err.message, true);
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.inspectorRoomId) closeInspector();
});

// Boot
if (state.token) {
  showApp();
  loadAll()
    .then(() => startCountdown())
    .catch((err) => showAuth(err.message || "Could not connect with saved token"));
} else {
  showAuth();
}
