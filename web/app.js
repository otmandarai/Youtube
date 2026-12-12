// AutoSocial Studio — Unified Frontend Controller

let currentView = "overview";
let currentScheduleDate = null;
let currentSchedulePlatform = "all";
let pollInterval = null;
let csPollingInterval = null;
let cachedLibraryVideos = [];
let modalVideoId = null;

document.addEventListener("DOMContentLoaded", () => {
  setupNavigation();
  setupEventListeners();
  loadAccounts();
  loadOverview();
  startLiveClock();

  pollInterval = setInterval(() => {
    if (currentView === "overview") loadOverview();
    if (currentView === "queue") loadCasablancaSchedule();
    if (currentView === "clipsmith") loadBridgeStatus();
  }, 10000);
});

// ---------- Navigation ----------
function setupNavigation() {
  document.querySelectorAll(".nav-item").forEach(btn => {
    btn.addEventListener("click", () => {
      switchNav(btn.getAttribute("data-view"));
    });
  });

  if (window.location.hash) {
    const hash = window.location.hash.replace("#", "");
    if (document.getElementById(`view-${hash}`)) {
      switchNav(hash);
    }
  }
}

function switchNav(viewId) {
  currentView = viewId;
  window.location.hash = viewId;

  document.querySelectorAll(".nav-item").forEach(btn => {
    btn.classList.toggle("active", btn.getAttribute("data-view") === viewId);
  });
  document.querySelectorAll(".view-section").forEach(sec => {
    sec.classList.toggle("active", sec.id === `view-${viewId}`);
  });

  const titles = {
    overview: { t: "Overview", s: "System monitoring & multi-platform FIFO queue" },
    clipsmith: { t: "Clipsmith AI Studio", s: "Turn long videos into viral shorts & auto-bridge to YouTube/Facebook" },
    library: { t: "Central Video Library (FIFO)", s: "Ordered strictly by arrival sequence (#1 oldest first)" },
    queue: { t: "30-Day Casablanca Schedule", s: "Africa/Casablanca • 4 daily slots per platform" },
    oauth: { t: "الحسابات والجلسات", s: "Chrome للجدولة على كل المنصات؛ API اختياري للحالة والمشاهدات" },
    youtube: { t: "YouTube Studio", s: "رفع الفيديو وضبط Schedule من واجهة Studio" },
    facebook: { t: "Facebook Page Reels", s: "رفع Reels والجدولة من واجهة Facebook" },
    tiktok: { t: "TikTok Content Posting", s: "Schedule through TikTok Studio in Chrome" },
    instagram: { t: "Instagram Reels", s: "Schedule through Meta Business Suite in Chrome" },
    uniquifier: { t: "Video Uniquifier", s: "FFmpeg speed, color & metadata alterations" },
    autodownload: { t: "Auto Download", s: "Monitor channels and download content" },
    "profile-download": { t: "Profile Downloader", s: "Download videos by creator profile" },
    logs: { t: "Audit Logs", s: "Publishing history, events & error reports" },
    setup: { t: "Setup & Health", s: "System diagnostics and dependency checker" },
    settings: { t: "Settings", s: "Casablanca schedule & OAuth App credentials" }
  };

  const info = titles[viewId] || { t: viewId, s: "" };
  document.getElementById("viewTitle").innerText = info.t;
  document.getElementById("viewSubtitle").innerText = info.s;

  if (viewId === "overview") loadOverview();
  if (viewId === "clipsmith") { checkClipsmithHealth(); loadBridgeStatus(); }
  if (viewId === "library") loadLibrary();
  if (viewId === "queue") loadCasablancaSchedule();
  if (viewId === "oauth") loadOAuthStatuses();
  if (viewId === "youtube") loadPlatformTab("youtube");
  if (viewId === "facebook") loadPlatformTab("facebook");
  if (viewId === "tiktok") loadPlatformTab("tiktok");
  if (viewId === "logs") loadAuditLogs();
  if (viewId === "setup") loadSetupHealth();
  if (viewId === "settings") loadSafeSettings();
}

// ---------- Live Moroccan Clock ----------
function startLiveClock() {
  const clockEl = document.getElementById("moroccoClockText");
  const update = () => {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Casablanca",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false
    });
    clockEl.innerText = `Casablanca: ${formatter.format(now)}`;
  };
  update();
  setInterval(update, 1000);
}

function formatCasablancaDateTime(iso, includeSeconds = false) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "—";
  const options = {
    timeZone: "Africa/Casablanca", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  };
  if (includeSeconds) options.second = "2-digit";
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", options)
    .formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}${includeSeconds ? `:${parts.second}` : ""}`;
}

// ---------- View 1: Overview ----------
async function loadOverview() {
  try {
    const res = await fetch("/api/overview");
    const data = await res.json();
    if (!data.ok) return;

    document.getElementById("statTotalVideos").innerText = data.counts.totalVideos;
    document.getElementById("statInQueue").innerText = data.counts.inQueue;
    document.getElementById("statScheduled").innerText = data.counts.scheduled;
    document.getElementById("statPublished").innerText = data.counts.published;
    document.getElementById("statFailed").innerText = data.counts.failed;

    updateOverviewPlatformCard("yt", data.platformStatuses.youtube);
    updateOverviewPlatformCard("fb", data.platformStatuses.facebook);
    updateOverviewPlatformCard("tt", data.platformStatuses.tiktok);
    updateOverviewPlatformCard("ig", data.platformStatuses.instagram);

    renderUpcomingTable(data.upcoming);
    loadTodaySlotsPreview();
  } catch (err) {
    console.error("Failed loading overview:", err);
  }
}

function updateOverviewPlatformCard(prefix, status) {
  const badge = document.getElementById(`${prefix}StatusBadge`);
  const nameEl = document.getElementById(`${prefix}AccountName`);
  const avatarEl = document.getElementById(`${prefix}OverviewAvatar`);
  if (!badge || !nameEl) return;

  if (status && status.connected) {
    badge.className = "badge-status connected";
    badge.innerText = "Connected";
    nameEl.innerText = status.profile?.name || status.profile?.username || "Connected";
    if (avatarEl && status.profile?.avatarUrl) {
      avatarEl.src = status.profile.avatarUrl;
      avatarEl.classList.remove("hidden");
    } else if (avatarEl) {
      avatarEl.classList.add("hidden");
    }
  } else if (status && status.status === "expired") {
    badge.className = "badge-status expired";
    badge.innerText = "Expired";
    nameEl.innerText = "Reconnect Required";
    if (avatarEl) avatarEl.classList.add("hidden");
  } else {
    badge.className = "badge-status disconnected";
    badge.innerText = status?.configured ? "Ready" : "Not Configured";
    nameEl.innerText = "Not Connected";
    if (avatarEl) avatarEl.classList.add("hidden");
  }
}

function renderUpcomingTable(items) {
  const tbody = document.getElementById("upcomingTableBody");
  if (!tbody) return;

  if (!items || !items.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">No active videos in queue.</td></tr>`;
    return;
  }

  tbody.innerHTML = items.map(item => `
    <tr>
      <td><span class="mono">#${item.sequenceNumber || item.video?.sequenceNumber || "—"}</span></td>
      <td><span class="platform-tag ${item.platform}">${item.platform.toUpperCase()}</span></td>
      <td><b>${escapeHtml(item.video?.title || "Video #" + item.videoId)}</b></td>
      <td><code>${formatCasablancaDateTime(item.slotTime, true)}</code></td>
      <td><span class="status-pill status-${item.status.toLowerCase()}">${item.status}</span></td>
      <td>${item.nativeScheduled ? '<span class="badge-native"><i class="ph ph-check-circle"></i> جدولة مؤكدة بالمنصة</span>' : `<span class="badge-local">${item.scheduleMode === "manual" ? "Manual" : "Auto Queue"}</span>`}</td>
    </tr>
  `).join("");
}

async function loadTodaySlotsPreview() {
  try {
    const res = await fetch("/api/schedule/summary");
    const data = await res.json();
    if (!data.ok || !data.summary) return;

    const bar = document.getElementById("overviewSlotsBar");
    if (!bar) return;

    bar.innerHTML = data.summary.slots.map(s => `
      <div class="slot-item ${s.isBooked ? 'booked' : 'free'}">
        <span class="slot-time">${s.time}</span>
        <span class="slot-status">${s.isBooked ? escapeHtml(s.video?.title?.slice(0, 16) || 'Booked') : 'Available'}</span>
      </div>
    `).join("");
  } catch (_) {}
}

// ---------- View 2: Clipsmith AI Studio ----------
const CS_DEFAULT_STYLES = {
  yellow: "Bold Yellow",
  green: "Green Pop",
  beast: "Comic",
  anton: "Impact",
  bebas: "Tall",
  clean: "Clean White",
  calm: "Calm Gold",
  reveal: "Build-up"
};
const CS_DEFAULT_LOOKS = {
  yellow: { font: "Arial Black", active: "#FFF600", upper: true, width: 0.455 },
  green: { font: "Arial Black", active: "#4DFF5C", upper: true, width: 0.455 },
  beast: { font: "Bangers", active: "#FFF600", upper: true, width: 0.2 },
  anton: { font: "Anton", active: "#FF3B3B", upper: true, width: 0.23 },
  bebas: { font: "Bebas Neue", active: "#00E6FF", upper: true, width: 0.25 },
  clean: { font: "Arial", active: "#7AD2FF", upper: false, width: 0.36 },
  calm: { font: "Arial", active: "#FFE88A", upper: false, width: 0.36 },
  reveal: { font: "Poppins ExtraBold", active: "#FFE100", upper: false, width: 0.28, reveal: true }
};
const CS_FONTS = {
  "Bangers": "Bangers-Regular.ttf",
  "Anton": "Anton-Regular.ttf",
  "Bebas Neue": "BebasNeue-Regular.ttf",
  "Poppins ExtraBold": "Poppins-ExtraBold.ttf"
};
let csStylesRendered = false;
let csPortraitsLoaded = false;

function renderClipsmithStyles(labels = CS_DEFAULT_STYLES, looks = CS_DEFAULT_LOOKS) {
  const grid = document.getElementById("csStyleGrid");
  if (!grid) return;

  if (!document.getElementById("csCapFontsStyle")) {
    const tag = document.createElement("style");
    tag.id = "csCapFontsStyle";
    tag.textContent = Object.entries(CS_FONTS).map(([name, file]) =>
      `@font-face { font-family: "cap ${name}"; src: url("/clipsmith-fonts/${file}") format("truetype"); font-display: swap; }`
    ).join(" ");
    document.head.appendChild(tag);
  }

  let saved = null;
  try { saved = localStorage.getItem("csCaptionStyle"); } catch (_) {}
  const keys = Object.keys(labels);
  const pick = keys.includes(saved) ? saved : (keys.includes("calm") ? "calm" : keys[0]);

  grid.innerHTML = keys.map(k => {
    const look = looks[k] || {};
    const words = look.upper === false ? ["this", "is", "how"] : ["THIS", "IS", "HOW"];
    const font = look.font ? `"cap ${look.font}", "${look.font}", ` : "";
    const fSize = Math.min(22, 5.6 / (look.width || 0.3)).toFixed(1);
    return `
      <label>
        <input type="radio" name="csStyle" value="${escapeHtml(k)}" ${k === pick ? "checked" : ""} />
        <span class="cs-cap-card">
          <span class="cs-cap-frame">
            <span class="cs-cap-txt${look.reveal ? " reveal" : ""}" style="font-size:${fSize}px; font-family:${escapeHtml(font)}sans-serif; --hl:${escapeHtml(look.active || "#ffd60a")}">
              ${words.map(w => `<span>${w}</span>`).join("")}
            </span>
          </span>
          <span class="cs-cap-name">${escapeHtml(labels[k])}${look.font ? `<small>${escapeHtml(look.font)}</small>` : ""}</span>
        </span>
      </label>
    `;
  }).join("");

  grid.onchange = (e) => {
    if (e.target && e.target.name === "csStyle") {
      try { localStorage.setItem("csCaptionStyle", e.target.value); } catch (_) {}
    }
  };
  csStylesRendered = true;
}

function parseClipClock(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const parts = s.split(":").map(Number);
  if (parts.some(n => Number.isNaN(n) || n < 0)) return NaN;
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return NaN;
}

async function loadClipsmithPortraits() {
  if (csPortraitsLoaded) return;
  try {
    const response = await fetch("/api/clipsmith/portraits");
    const data = await response.json();
    if (!data.ok) return;
    for (const n of [1, 2]) {
      const select = document.getElementById(`csPortrait${n}Saved`);
      const preview = document.getElementById(`csPortrait${n}Preview`);
      if (!select || !preview) continue;
      const previous = select.value;
      select.innerHTML = `<option value="">Detect automatically / add a photo</option>` +
        (data.portraits || []).map(p => `<option value="${escapeHtml(p.id)}" data-label="${escapeHtml(p.label || "")}">${escapeHtml(p.label || p.id)}</option>`).join("");
      if ([...select.options].some(option => option.value === previous)) select.value = previous;
      select.onchange = () => {
        const id = select.value;
        preview.classList.toggle("hidden", !id);
        if (id) preview.src = `/clipsmith-portraits/${encodeURIComponent(id)}`;
        const labelInput = document.getElementById(`csPortrait${n}Label`);
        if (id && labelInput && !labelInput.value.trim()) labelInput.value = select.selectedOptions[0]?.dataset.label || "";
      };
      select.onchange();
    }
    csPortraitsLoaded = true;
  } catch (_) {}
}

async function checkClipsmithHealth() {
  const badge = document.getElementById("clipsmithEngineStatus");
  const text = document.getElementById("clipsmithEngineText");
  const btn = document.getElementById("startClipsmithBtn");
  if (!csStylesRendered) renderClipsmithStyles();
  loadClipsmithPortraits();

  try {
    const res = await fetch("/api/clipsmith/status");
    const data = await res.json();
    if (data.health && data.health.running) {
      badge.className = "clipsmith-engine-badge running";
      const aiMode = data.health.details?.ai ? `AI (${data.health.details.model || data.health.details.ai})` : "Basic mode";
      text.innerText = `Engine Running • ${aiMode}`;
      btn.classList.add("hidden");
      if (data.health.details?.styles) {
        renderClipsmithStyles(data.health.details.styles, data.health.details.style_looks || CS_DEFAULT_LOOKS);
      }
      loadClipsmithJobs();
    } else {
      badge.className = "clipsmith-engine-badge stopped";
      text.innerText = "AI Engine Offline";
      btn.classList.remove("hidden");
    }
  } catch (_) {
    badge.className = "clipsmith-engine-badge stopped";
    text.innerText = "AI Engine Offline";
    btn.classList.remove("hidden");
  }
}

async function loadClipsmithJobs() {
  try {
    const res = await fetch("/api/clipsmith/jobs");
    const data = await res.json();
    if (!data.ok || !Array.isArray(data.jobs)) return;
    const latestDone = data.jobs.find(j => j.status === "done" && j.clips && j.clips.length);
    if (latestDone) {
      renderClipsmithResults(latestDone.id, latestDone.clips, latestDone);
    } else {
      const container = document.getElementById("csResultsContainer");
      if (container) container.innerHTML = "";
    }
  } catch (_) {}
}

async function loadBridgeStatus() {
  try {
    const res = await fetch("/api/clipsmith/bridge/status");
    const data = await res.json();
    if (!data.ok || !data.bridge) return;
    const b = data.bridge;
    document.getElementById("bridgeWatchedDir").innerText = b.jobsDir;
    document.getElementById("bridgeCountsText").innerText =
      `Targets: ${(b.config?.targetPlatforms || []).join(", ")} • Imported: ${b.counts.imported} • Duplicates: ${b.counts.duplicate} • Failed: ${b.counts.failed}`;

    const evEl = document.getElementById("bridgeRecentEvents");
    if (b.recentEvents && b.recentEvents.length) {
      evEl.innerHTML = b.recentEvents.slice(0, 5).map(e => `
        <div class="bridge-event ${e.status}">
          <span><b>${escapeHtml(e.title || e.key)}</b> (${e.status})</span>
          <span class="small-text">${e.queuedPlatforms ? "Queued: " + e.queuedPlatforms.join(", ") : (e.error || e.message || "")}</span>
        </div>
      `).join("");
    } else {
      evEl.innerHTML = "";
    }
  } catch (_) {}
}

async function scanBridgeNow() {
  const btn = document.getElementById("scanBridgeBtn");
  btn.disabled = true;
  try {
    const res = await fetch("/api/clipsmith/bridge/scan", { method: "POST" });
    const data = await res.json();
    loadBridgeStatus();
    alert(`Bridge scan complete: ${data.imported?.length || 0} imported, ${data.failed?.length || 0} failed.`);
  } catch (err) {
    alert("Bridge scan error: " + err.message);
  } finally {
    btn.disabled = false;
  }
}

async function startClipsmithEngine() {
  document.getElementById("clipsmithEngineText").innerText = "Starting engine...";
  try {
    await fetch("/api/clipsmith/start", { method: "POST" });
    setTimeout(checkClipsmithHealth, 2500);
  } catch (err) {
    alert("Failed starting Clipsmith engine: " + err.message);
  }
}

function csRadioVal(name, fallback) {
  return document.querySelector(`input[name="${name}"]:checked`)?.value || fallback;
}

async function submitClipsmithJob(e) {
  if (e) e.preventDefault();
  const errEl = document.getElementById("csFormError");
  if (errEl) errEl.innerText = "";

  const fileInput = document.getElementById("csFileInput");
  const file = fileInput?.files?.[0] || null;
  const url = document.getElementById("csVideoUrl").value.trim();

  if (!file && !url) {
    if (errEl) errEl.innerText = "Paste a YouTube link or upload a video file first.";
    return;
  }

  const clipCount = parseInt(csRadioVal("csCount", "5"), 10);
  const durVal = csRadioVal("csLen", "30-60").split("-");
  const minLen = parseInt(durVal[0], 10);
  const maxLen = parseInt(durVal[1], 10);
  const aspect = csRadioVal("csAspect", "9:16");
  const style = csRadioVal("csStyle", "yellow");
  const layout = document.getElementById("csLayout").value || "fill";
  const outputLang = document.getElementById("csOutputLang")?.value || "orig";
  const hook = document.getElementById("csHookText").checked;
  const trimPauses = document.getElementById("csTrimPauses").checked;
  const calmEdit = document.getElementById("csCalmEdit").checked;
  const enhanceVisuals = document.getElementById("csEnhanceVisuals").checked;
  const enhanceAudio = document.getElementById("csEnhanceAudio").checked;
  const musicFile = document.getElementById("csMusicFile")?.files?.[0] || null;
  const portraitFiles = [1, 2].map(n => document.getElementById(`csPortrait${n}`)?.files?.[0] || null);
  const portraitLabels = [1, 2].map(n => (document.getElementById(`csPortrait${n}Label`)?.value || "").trim());
  const prompt = (document.getElementById("csPrompt")?.value || "").trim();

  const startSec = parseClipClock(document.getElementById("csFrom")?.value);
  const endSec = parseClipClock(document.getElementById("csTo")?.value);
  if (Number.isNaN(startSec) || Number.isNaN(endSec)) {
    if (errEl) errEl.innerText = "Use mm:ss or hh:mm:ss for From / To times.";
    return;
  }
  if (startSec !== null && endSec !== null && endSec <= startSec) {
    if (errEl) errEl.innerText = "The 'To' time must be after the 'From' time.";
    return;
  }

  const btn = document.getElementById("csProcessBtn");
  btn.disabled = true;
  btn.innerText = file ? "Uploading..." : "Submitting...";

  const progContainer = document.getElementById("csProgressContainer");
  progContainer.classList.remove("hidden");
  updateCsStages(5, file ? "Uploading video file..." : "Downloading & transcribing...");

  try {
    const portraitIds = [1, 2].map(n => document.getElementById(`csPortrait${n}Saved`)?.value || null);
    for (let index = 0; index < portraitFiles.length; index++) {
      if (!portraitFiles[index]) continue;
      const portraitForm = new FormData();
      portraitForm.append("file", portraitFiles[index]);
      portraitForm.append("label", portraitLabels[index]);
      const portraitResponse = await fetch("/api/clipsmith/portrait", { method: "POST", body: portraitForm });
      const portraitData = await portraitResponse.json();
      if (!portraitResponse.ok || !portraitData.id) throw new Error(portraitData.detail || portraitData.error || "Portrait upload failed.");
      portraitIds[index] = portraitData.id;
    }
    let musicId = null;
    if (musicFile) {
      const musicForm = new FormData();
      musicForm.append("file", musicFile);
      const musicResponse = await fetch("/api/clipsmith/music", { method: "POST", body: musicForm });
      const musicData = await musicResponse.json();
      if (!musicResponse.ok || !musicData.id) throw new Error(musicData.detail || musicData.error || "Music upload failed.");
      musicId = musicData.id;
    }
    let res;
    if (file) {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("clip_count", String(clipCount));
      fd.append("min_len", String(minLen));
      fd.append("max_len", String(maxLen));
      fd.append("style", style);
      fd.append("layout", layout);
      fd.append("hook", String(hook));
      fd.append("prompt", prompt);
      if (startSec !== null) fd.append("start_time", String(startSec));
      if (endSec !== null) fd.append("end_time", String(endSec));
      fd.append("aspect", aspect);
      fd.append("trim_pauses", String(trimPauses));
      fd.append("output_lang", outputLang);
      fd.append("calm_edit", String(calmEdit));
      fd.append("enhance_visuals", String(enhanceVisuals));
      fd.append("enhance_audio", String(enhanceAudio));
      if (musicId) fd.append("music_id", musicId);
      portraitIds.forEach((id, index) => { if (id) fd.append(`portrait_${index + 1}_id`, id); });
      portraitLabels.forEach((label, index) => fd.append(`portrait_${index + 1}_label`, label));
      res = await fetch("/api/clipsmith/upload", { method: "POST", body: fd });
    } else {
      const body = {
        url,
        clip_count: clipCount,
        min_len: minLen,
        max_len: maxLen,
        style,
        layout,
        hook,
        prompt,
        aspect,
        trim_pauses: trimPauses,
        output_lang: outputLang,
        calm_edit: calmEdit,
        enhance_visuals: enhanceVisuals,
        enhance_audio: enhanceAudio,
        music_id: musicId,
        portrait_1_id: portraitIds[0],
        portrait_2_id: portraitIds[1],
        portrait_1_label: portraitLabels[0],
        portrait_2_label: portraitLabels[1]
      };
      if (startSec !== null) body.start_time = startSec;
      if (endSec !== null) body.end_time = endSec;
      res = await fetch("/api/clipsmith/job", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
    }

    const data = await res.json();
    if (!res.ok) throw new Error(data.error || data.detail || "Job failed");
    pollClipsmithJob(data.job_id || data.id);
  } catch (err) {
    if (errEl) errEl.innerText = err.message;
    btn.disabled = false;
    btn.innerText = "Get clips";
    progContainer.classList.add("hidden");
  }
}

function updateCsStages(progress, message) {
  const pct = Math.min(100, Math.max(0, Number(progress) || 0));
  document.getElementById("csProgressPercent").innerText = `${Math.round(pct)}%`;
  document.getElementById("csProgressMessage").innerText = message || "Working...";

  const s1 = document.getElementById("csStage1");
  const s2 = document.getElementById("csStage2");
  const s3 = document.getElementById("csStage3");
  const b1 = document.getElementById("csStage1Bar");
  const b2 = document.getElementById("csStage2Bar");
  const b3 = document.getElementById("csStage3Bar");

  const stage1Pct = Math.min(100, Math.round((pct / 42) * 100));
  const stage2Pct = pct < 42 ? 0 : Math.min(100, Math.round(((pct - 42) / 3) * 100));
  const stage3Pct = pct < 45 ? 0 : Math.min(100, Math.round(((pct - 45) / 55) * 100));

  b1.style.width = `${stage1Pct}%`;
  b2.style.width = `${stage2Pct}%`;
  b3.style.width = `${stage3Pct}%`;

  s1.className = `cs-stage ${pct >= 42 ? "done" : "now"}`;
  s2.className = `cs-stage ${pct >= 45 ? "done" : (pct >= 42 ? "now" : "")}`;
  s3.className = `cs-stage ${pct >= 100 ? "done" : (pct >= 45 ? "now" : "")}`;
}

function pollClipsmithJob(jobId) {
  if (csPollingInterval) clearInterval(csPollingInterval);
  csPollingInterval = setInterval(async () => {
    try {
      const res = await fetch(`/api/clipsmith/job/${jobId}`);
      const job = await res.json();
      const progTitle = document.getElementById("csProgressTitle");

      if (job.status === "failed" || job.status === "error") {
        clearInterval(csPollingInterval);
        document.getElementById("csFormError").innerText = job.error || "Job failed";
        document.getElementById("csProgressContainer").classList.add("hidden");
        document.getElementById("csProcessBtn").disabled = false;
        document.getElementById("csProcessBtn").innerText = "Get clips";
        return;
      }

      const progress = job.progress || 0;
      progTitle.innerText = job.title || "Processing Video...";
      updateCsStages(progress, job.message || "Rendering clips...");

      if (job.clips && job.clips.length) {
        renderClipsmithResults(jobId, job.clips, job);
      }

      if (job.status === "done" || (job.clips && job.clips.length && progress >= 100)) {
        clearInterval(csPollingInterval);
        progTitle.innerText = `${job.title || "Video"} — Done!`;
        updateCsStages(100, `Generated ${job.clips.length} clips (Auto-Bridge importing to FIFO queue)`);
        document.getElementById("csProcessBtn").disabled = false;
        document.getElementById("csProcessBtn").innerText = "Get clips";
        renderClipsmithResults(jobId, job.clips, job);
        loadBridgeStatus();
      }
    } catch (_) {}
  }, 2500);
}

function renderClipsmithResults(jobId, clips, jobMeta = {}) {
  const container = document.getElementById("csResultsContainer");
  if (!container || !clips || !clips.length) return;

  container.innerHTML = `
    <div class="panel-header mb-3">
      <div>
        <h4>${escapeHtml(jobMeta.title || "Generated Clips")} (${clips.length} clips)</h4>
        <span class="small-text">Framing: ${escapeHtml(jobMeta.options?.layout || "fill")} • Aspect: ${escapeHtml(jobMeta.options?.aspect || "9:16")}</span>
      </div>
    </div>
    <div class="cs-clips-list">
      ${clips.map((c, idx) => {
        const videoFile = (c.video || "").split("/").pop() || `clip_${String(idx + 1).padStart(2, "0")}.mp4`;
        const videoUrl = `/clipsmith-media/${encodeURIComponent(jobId)}/${encodeURIComponent(videoFile)}`;
        const aspectCls = c.aspect === "1:1" ? "square" : (c.aspect === "16:9" ? "wide" : "tall");
        const score = c.score || 85;
        const scoreColor = score >= 80 ? "#4ade80" : (score >= 65 ? "#fbbf24" : "#a9b0c0");
        return `
          <div class="cs-clip-card">
            <div class="cs-clip-vid ${aspectCls}">
              <video controls preload="metadata" src="${videoUrl}"></video>
              <span class="duration-badge cs-len-tag">${c.length || Math.round((c.end || 0) - (c.start || 0))}s</span>
            </div>
            <div class="cs-clip-info">
              <div class="cs-clip-meta">
                <span class="cs-rank">#${idx + 1}</span>
                <span class="cs-pill">${escapeHtml(c.layout || jobMeta.options?.layout || "fill")}</span>
                <span class="cs-pill">${escapeHtml(c.aspect || "9:16")}</span>
                <span class="cs-scorebox">
                  <span class="cs-meter"><i style="width:${score}%;background:${scoreColor}"></i></span>
                  <b style="color:${scoreColor}">${score}</b><small>/100</small>
                </span>
              </div>
              <h4>${escapeHtml(c.title || "Clip #" + (idx + 1))}</h4>
              ${c.hook ? `<p class="cs-hookline"><span>Hook:</span> "${escapeHtml(c.hook)}"</p>` : ""}
              ${c.reason ? `<p class="cs-why"><span>Why it works:</span> ${escapeHtml(c.reason)}</p>` : ""}
              ${c.description ? `<p class="clip-desc">${escapeHtml(c.description)}</p>` : ""}
              <div class="cs-clip-actions">
                <a class="control-btn-small" href="${videoUrl}" download="${escapeHtml(videoFile)}"><i class="ph ph-download-simple"></i> Download MP4</a>
                ${c.cover ? `<a class="control-btn-small" href="/clipsmith-media/${encodeURIComponent(jobId)}/${encodeURIComponent((c.cover || "").split("/").pop())}" target="_blank" rel="noopener"><i class="ph ph-eye"></i> Preview cover</a>` : ""}
                ${c.cover ? `<a class="control-btn-small" href="/clipsmith-media/${encodeURIComponent(jobId)}/${encodeURIComponent((c.cover || "").split("/").pop())}" download="${escapeHtml((c.cover || "").split("/").pop())}"><i class="ph ph-image"></i> Download cover</a>` : ""}
                <button class="control-btn-small primary" onclick="exportClipToAutoSocial('${jobId}', ${idx})">
                  <i class="ph ph-calendar-plus"></i> Import &amp; Queue (YouTube + Facebook + TikTok)
                </button>
              </div>
            </div>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

async function exportClipToAutoSocial(jobId, clipIndex) {
  try {
    const res = await fetch("/api/clipsmith/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jobId,
        clipIndex,
        autoQueuePlatforms: ["youtube", "facebook", "tiktok"]
      })
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    alert("Clip imported into FIFO library & scheduled to YouTube + Facebook + TikTok!");
    loadOverview();
  } catch (err) {
    alert("Export failed: " + err.message);
  }
}

// ---------- View 3: Video Library (FIFO) ----------
async function loadLibrary() {
  try {
    const order = document.getElementById("libOrderSelect")?.value || "fifo";
    const res = await fetch(`/api/library?order=${order}`);
    const data = await res.json();
    if (!data.ok) return;
    cachedLibraryVideos = data.videos || [];
    filterAndRenderLibrary();
  } catch (err) {
    console.error("Failed loading library:", err);
  }
}

function filterAndRenderLibrary() {
  const search = (document.getElementById("libSearchInput")?.value || "").trim().toLowerCase();
  const sourceFilter = document.getElementById("libSourceFilter")?.value || "all";

  let filtered = cachedLibraryVideos;
  if (sourceFilter !== "all") {
    filtered = filtered.filter(v => v.source === sourceFilter);
  }
  if (search) {
    filtered = filtered.filter(v =>
      (v.title || "").toLowerCase().includes(search) ||
      (v.hook || "").toLowerCase().includes(search) ||
      String(v.sequenceNumber || "").includes(search)
    );
  }
  renderLibraryGrid(filtered);
}

function renderLibraryGrid(videos) {
  const grid = document.getElementById("libraryGrid");
  if (!grid) return;

  if (!videos || !videos.length) {
    grid.innerHTML = `
      <div class="empty-placeholder">
        <i class="ph ph-film-strip"></i>
        <h4>No videos match filter</h4>
        <p>Produce clips in Clipsmith AI Studio or drop MP4 files into <code>media_library/inbox/</code>.</p>
      </div>
    `;
    return;
  }

  grid.innerHTML = videos.map(v => `
    <div class="library-card">
      <div class="library-thumb-wrap">
        <img src="/media/thumbnails/${v.id}.jpg" onerror="this.src='https://placehold.co/360x640/16181f/ffd60a?text=AutoSocial'" alt="${escapeHtml(v.title)}" />
        <span class="lib-seq-badge">FIFO #${v.sequenceNumber || "?"}</span>
        <span class="lib-duration">${v.duration || 0}s</span>
        ${v.viralScore ? `<span class="lib-score"><i class="ph ph-fire"></i> ${v.viralScore}</span>` : ""}
      </div>
      <div class="library-body">
        <h5 class="lib-title" title="${escapeHtml(v.title)}">${escapeHtml(v.title)}</h5>
        ${v.hook ? `<p class="lib-hook">"${escapeHtml(v.hook)}"</p>` : ""}
        <div class="lib-meta-row">
          <span class="lib-source"><i class="ph ph-tag"></i> ${v.source}</span>
          <span class="lib-date">${(v.importedAt || v.createdAt || "").slice(0, 16).replace("T", " ")}</span>
        </div>
      </div>
      <div class="library-actions">
        <button class="control-btn-small primary" data-queue-video="${escapeHtml(v.id)}" onclick="queueLibraryVideo('${escapeHtml(v.id)}')">
          <i class="ph ph-calendar-plus"></i> جدولة على YouTube + Facebook + TikTok
        </button>
        <button class="control-btn-small" onclick="openScheduleModal('${escapeHtml(v.id)}')">
          <i class="ph ph-clock"></i> موعد مخصص
        </button>
        <button class="control-btn-small" onclick="deleteVideo('${escapeHtml(v.id)}')" title="حذف هذا الفيديو من AutoSocial فقط">
          <i class="ph ph-trash"></i> حذف من البرنامج
        </button>
      </div>
    </div>
  `).join("");
}

async function queueLibraryVideo(videoId) {
  const video = cachedLibraryVideos.find(item => item.id === videoId);
  if (!video) return;
  const button = document.querySelector(`[data-queue-video="${CSS.escape(videoId)}"]`);
  if (button) button.disabled = true;
  try {
    const response = await fetch("/api/queue/schedule-batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ videoIds: [videoId], platforms: ["youtube", "facebook", "tiktok"] })
    });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || "تعذرت إضافة الفيديو إلى الجدولة.");

    const describe = (name, result) => {
      const count = result?.totalScheduled || 0;
      if (count) return `${name}: أُضيف إلى طابور الجدولة.`;
      const reason = result?.skippedVideos?.[0]?.reason || "لم تتم إضافته.";
      return `${name}: ${reason}`;
    };
    const ytAdded = (data.results?.youtube?.totalScheduled || 0) > 0;
    const fbAdded = (data.results?.facebook?.totalScheduled || 0) > 0;
    const ttAdded = (data.results?.tiktok?.totalScheduled || 0) > 0;
    alert(`${video.title}\n${describe("YouTube", data.results?.youtube)}\n${describe("Facebook", data.results?.facebook)}\n${describe("TikTok", data.results?.tiktok)}\n\nسيستخدم AutoSocial أول مواعيد FIFO المتاحة بتوقيت Africa/Casablanca. النشر الفوري غير مفعّل.`);
    if (ytAdded || fbAdded || ttAdded) switchNav("queue");
  } catch (error) {
    alert(error.message);
  } finally {
    if (button) button.disabled = false;
  }
}

async function scanDropFolder() {
  const btn = document.getElementById("scanInboxBtn");
  btn.innerHTML = `<i class="ph ph-spinner ph-spin"></i> Scanning...`;
  try {
    const res = await fetch("/api/library/scan-inbox", { method: "POST" });
    const data = await res.json();
    alert(`Scanned inbox: imported ${data.imported} new video(s).`);
    loadLibrary();
  } catch (err) {
    alert("Scan failed: " + err.message);
  } finally {
    btn.innerHTML = `<i class="ph ph-folder-open"></i> Scan Drop Folder`;
  }
}

async function autoScheduleAllFifo() {
  if (!cachedLibraryVideos.length) {
    return alert("No videos in library to schedule.");
  }
  if (!confirm(`Auto-schedule ${cachedLibraryVideos.length} videos in strict FIFO order across the 30-day Casablanca timetable (YouTube + Facebook + TikTok)?`)) {
    return;
  }
  const orderedIds = [...cachedLibraryVideos]
    .sort((a, b) => (a.sequenceNumber || 0) - (b.sequenceNumber || 0))
    .map(v => v.id);

  try {
    const res = await fetch("/api/queue/schedule-batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        videoIds: orderedIds,
        platforms: ["youtube", "facebook", "tiktok"]
      })
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    const ytCount = data.results?.youtube?.totalScheduled || 0;
    const fbCount = data.results?.facebook?.totalScheduled || 0;
    const ttCount = data.results?.tiktok?.totalScheduled || 0;
    alert(`FIFO Auto-Schedule complete: YouTube (${ytCount}), Facebook (${fbCount}), TikTok (${ttCount}).`);
    switchNav("queue");
  } catch (err) {
    alert("Auto-schedule error: " + err.message);
  }
}

async function deleteVideo(id) {
  const video = cachedLibraryVideos.find(item => item.id === id);
  if (!video || !confirm(`حذف «${video.title}» من مكتبة AutoSocial والطابور والملفات المحلية؟ لن يُحذف أي منشور من Facebook أو YouTube.`)) return;
  try {
    const response = await fetch(`/api/library/${encodeURIComponent(id)}`, { method: "DELETE" });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || "تعذر حذف الفيديو من البرنامج.");
    cachedLibraryVideos = cachedLibraryVideos.filter(item => item.id !== id);
    filterAndRenderLibrary();
    loadOverview();
    alert("تم حذف الفيديو وسجلاته المحلية من AutoSocial. المنشورات على المنصات لم تتغير.");
  } catch (error) {
    alert(error.message);
  }
}

// ---------- Per-Video Schedule Modal ----------
function openScheduleModal(videoId) {
  const video = cachedLibraryVideos.find(v => v.id === videoId);
  if (!video) return;

  modalVideoId = videoId;
  document.getElementById("modalVideoThumb").src = `/media/thumbnails/${video.id}.jpg`;
  document.getElementById("modalVideoSeq").innerText = `FIFO #${video.sequenceNumber || "?"} • Imported ${(video.importedAt || video.createdAt || "").slice(0, 16).replace("T", " ")}`;
  document.getElementById("modalVideoTitle").innerText = video.title;
  document.getElementById("modalVideoMeta").innerText = `${video.duration || 0}s • ${(video.hashtags || []).map(t => "#" + t).join(" ")}`;
  document.getElementById("schedCustomCaption").value = "";

  // Default date to today (or tomorrow if late) in Africa/Casablanca
  const nowStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Casablanca" }).format(new Date());
  document.getElementById("schedDateInput").value = nowStr;
  document.getElementById("schedDateInput").min = nowStr;
  document.getElementById("schedTimeInput").value = "17:00";

  document.querySelector('input[name="schedMode"][value="manual"]').checked = true;
  toggleScheduleModeUI();
  document.getElementById("scheduleModal").classList.remove("hidden");
}

function closeScheduleModal() {
  document.getElementById("scheduleModal").classList.add("hidden");
  modalVideoId = null;
}

function setModalTime(timeStr) {
  document.getElementById("schedTimeInput").value = timeStr;
}

function toggleScheduleModeUI() {
  const mode = document.querySelector('input[name="schedMode"]:checked')?.value || "manual";
  const manualBox = document.getElementById("manualPickerSection");
  const uploadNowBox = document.getElementById("uploadNowCheckGroup");
  if (mode === "manual") {
    manualBox.classList.remove("hidden");
    uploadNowBox.classList.remove("hidden");
  } else {
    manualBox.classList.add("hidden");
    uploadNowBox.classList.add("hidden");
  }
}

async function submitScheduleModal() {
  if (!modalVideoId) return;
  const mode = document.querySelector('input[name="schedMode"]:checked')?.value || "manual";
  const platforms = [];
  if (document.getElementById("schedPlatYoutube").checked) platforms.push("youtube");
  if (document.getElementById("schedPlatFacebook").checked) platforms.push("facebook");
  if (document.getElementById("schedPlatTiktok").checked) platforms.push("tiktok");
  if (document.getElementById("schedPlatInstagram")?.checked) platforms.push("instagram");

  if (!platforms.length) {
    return alert("Select at least one target platform.");
  }

  const facebookContentType = document.getElementById("schedFbType").value;
  const customCaption = document.getElementById("schedCustomCaption").value.trim() || null;
  const btn = document.getElementById("confirmScheduleBtn");
  btn.disabled = true;

  try {
    if (mode === "manual") {
      const date = document.getElementById("schedDateInput").value;
      const time = document.getElementById("schedTimeInput").value;
      const uploadImmediately = document.getElementById("schedUploadNow").checked;

      const res = await fetch("/api/queue/schedule-manual", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          videoId: modalVideoId,
          platforms,
          date,
          time,
          facebookContentType,
          customCaption,
          uploadImmediately
        })
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || "Manual schedule failed");

      const warn = (data.errors && data.errors.length)
        ? "\nWarnings:\n" + data.errors.map(e => `${e.platform}: ${e.error}`).join("\n")
        : "";
      alert(`Scheduled for ${date} ${time} (Casablanca).${warn}`);
    } else {
      const res = await fetch("/api/queue/schedule-batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          videoIds: [modalVideoId],
          platforms,
          contentType: facebookContentType
        })
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || "Auto schedule failed");
      alert("Video added to first available slot in the 30-day Casablanca timetable!");
    }

    closeScheduleModal();
    switchNav("queue");
  } catch (err) {
    alert("Schedule Error: " + err.message);
  } finally {
    btn.disabled = false;
  }
}

// ---------- View 4: 30-Day Casablanca Queue & Calendar ----------
async function loadCasablancaSchedule() {
  try {
    const dateParam = currentScheduleDate ? `&date=${currentScheduleDate}` : "";
    const [sumRes, calRes, cfgRes] = await Promise.all([
      fetch(`/api/schedule/summary?platform=${currentSchedulePlatform}${dateParam}`),
      fetch(`/api/schedule/calendar?days=30&platform=${currentSchedulePlatform}`),
      fetch("/api/schedule/config")
    ]);
    const sumData = await sumRes.json();
    const calData = await calRes.json();
    const cfgData = await cfgRes.json();

    if (sumData.ok) {
      currentScheduleDate = sumData.summary.date;
      renderCasablancaSlotsGrid(sumData.summary);
    }
    if (calData.ok) {
      renderMonthCalendar(calData);
    }
    if (cfgData.ok) {
      const pauseBtn = document.getElementById("togglePauseScheduleBtn");
      const autoHint = document.getElementById("autoPlatformsHint");
      if (autoHint) {
        const autoPlatforms = cfgData.config.autoPlatforms;
        autoHint.textContent = Array.isArray(autoPlatforms)
          ? `Automatic scheduling: ${autoPlatforms.join(", ") || "none"}. Other platforms can still be triggered manually.`
          : "Automatic scheduling: all enabled platforms.";
      }
      if (pauseBtn) {
        pauseBtn.innerHTML = cfgData.config.isPaused
          ? `<i class="ph ph-play"></i> <span>Resume Schedule</span>`
          : `<i class="ph ph-pause"></i> <span>Pause Schedule</span>`;
      }
    }

    loadFullQueueTable();
  } catch (err) {
    console.error("Failed loading schedule:", err);
  }
}

function renderCasablancaSlotsGrid(summary) {
  const grid = document.getElementById("casablancaSlotsGrid");
  if (!grid || !summary) return;

  document.getElementById("activeDateDisplay").innerText = summary.date;

  grid.innerHTML = summary.slots.map(s => `
    <div class="casablanca-slot-card ${s.isBooked ? "slot-occupied" : "slot-available"}">
      <div class="slot-time-header">
        <span class="slot-index">Slot #${s.slotIndex + 1}</span>
        <span class="slot-clock"><i class="ph ph-clock"></i> ${s.time}</span>
      </div>
      <div class="slot-content">
        ${s.isBooked ? s.queueItems.map(qi => `
          <div class="booked-info">
            <span class="booked-title">#${qi.sequenceNumber || "?"} ${escapeHtml(qi.video?.title || "Video")}</span>
            <div class="booked-badges">
              <span class="status-pill status-${(qi.status || "pending").toLowerCase()}">${qi.status}</span>
              <span class="platform-mini-tag">${qi.platform}${qi.contentType === "reel" ? " reel" : ""}</span>
            </div>
          </div>
        `).join("") : `
          <div class="free-info">
            <i class="ph ph-plus-circle"></i>
            <span>Free Slot</span>
          </div>
        `}
      </div>
    </div>
  `).join("");
}

function renderMonthCalendar(calData) {
  const strip = document.getElementById("calendarStatsStrip");
  if (strip) {
    const sc = calData.statusCounts || {};
    strip.innerHTML = `
      <span class="cal-stat"><b>30-Day Capacity:</b> ${calData.totalSlots} slots</span>
      <span class="cal-stat booked"><b>Booked:</b> ${calData.bookedSlots}</span>
      <span class="cal-stat free"><b>Free:</b> ${calData.freeSlots}</span>
      <span class="cal-stat"><b>Pending:</b> ${sc.Pending || 0}</span>
      <span class="cal-stat"><b>Uploading:</b> ${sc.Uploading || 0}</span>
      <span class="cal-stat"><b>Uploaded:</b> ${sc.Uploaded || 0}</span>
      <span class="cal-stat"><b>Scheduled:</b> ${sc.Scheduled || 0}</span>
      <span class="cal-stat"><b>Published:</b> ${sc.Published || 0}</span>
      <span class="cal-stat err"><b>Failed:</b> ${sc.Failed || 0}</span>
    `;
  }

  const grid = document.getElementById("monthCalendarGrid");
  if (!grid) return;

  grid.innerHTML = calData.calendar.map(day => {
    const isActive = day.date === currentScheduleDate;
    const dots = day.slots.map(s => {
      if (!s.isBooked) return `<span class="slot-dot free" title="${s.time}: Available"></span>`;
      const st = (s.queueItem?.status || "pending").toLowerCase();
      return `<span class="slot-dot ${st}" title="${s.time}: ${escapeHtml(s.video?.title || "")} (${s.queueItem?.status})"></span>`;
    }).join("");

    return `
      <div class="cal-day-card ${isActive ? "active-day" : ""}" onclick="selectCalendarDay('${day.date}')">
        <div class="cal-day-header">
          <span class="mono">${day.date.slice(5)}</span>
          <span class="small-text">${day.bookedCount}/${day.totalSlots}</span>
        </div>
        <div class="cal-dots-row">${dots}</div>
      </div>
    `;
  }).join("");
}

function selectCalendarDay(dateStr) {
  currentScheduleDate = dateStr;
  loadCasablancaSchedule();
}

function shiftScheduleDay(deltaDays) {
  const base = currentScheduleDate || new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Casablanca" }).format(new Date());
  const [y, m, d] = base.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  currentScheduleDate = dt.toISOString().slice(0, 10);
  loadCasablancaSchedule();
}

async function loadFullQueueTable() {
  const tbody = document.getElementById("fullQueueTableBody");
  if (!tbody) return;

  try {
    const statusFilter = document.getElementById("queueStatusFilter")?.value || "all";
    const archiveFilter = document.getElementById("queueArchiveFilter")?.value || "all";
    const params = new URLSearchParams();
    if (statusFilter !== "all") params.set("status", statusFilter);
    if (archiveFilter !== "all") params.set("archived", archiveFilter);
    if (currentSchedulePlatform !== "all") params.set("platform", currentSchedulePlatform);

    const res = await fetch(`/api/queue?${params.toString()}`);
    const data = await res.json();

    const limitStrip = document.getElementById("platformLimitStatesStrip");
    if (limitStrip && data.platformStates) {
      limitStrip.innerHTML = ["youtube", "facebook", "tiktok"].map(p => {
        const ps = data.platformStates[p] || {};
        const paused = ps.pausedUntil && Date.parse(ps.pausedUntil) > Date.now();
        if (paused) {
          return `<span class="cal-stat err"><b>${p.toUpperCase()} PAUSED (24h Daily Limit):</b> Head #${ps.blockedVideoSeq || "?"} • Resumes ${ps.pausedUntil.slice(0, 16).replace("T", " ")}</span>`;
        }
        return `<span class="cal-stat free"><b>${p.toUpperCase()}:</b> Active${ps.lastScheduledSeq ? ` • Last Scheduled #${ps.lastScheduledSeq}` : ""}</span>`;
      }).join("");
    }

    if (!data.ok || !data.queue.length) {
      tbody.innerHTML = `<tr><td colspan="8" class="empty-state">No queue items match filter.</td></tr>`;
      return;
    }

    tbody.innerHTML = data.queue.map(q => `
      <tr>
        <td><span class="mono">#${q.sequenceNumber || q.video?.sequenceNumber || "—"}</span></td>
        <td>
          <code>${formatCasablancaDateTime(q.slotTime)}</code>
          <div class="small-text">${q.scheduleMode === "manual" ? "Manual" : "Auto"}</div>
        </td>
        <td><span class="platform-tag ${q.platform}">${q.platform.toUpperCase()}${q.platform === "facebook" && q.contentType ? " (" + q.contentType + ")" : ""}</span></td>
        <td>
          <b>${escapeHtml(q.video?.title || "Video #" + q.videoId)}</b>
          ${q.archived ? '<span class="badge-archived">Archived</span>' : ""}
        </td>
        <td><span class="status-pill status-${q.status.toLowerCase()}">${q.status}</span></td>
        <td>
          ${q.platformPostId ? `<div class="mono small-text">${escapeHtml(q.platformPostId)}</div>` : "—"}
          ${q.lastConfirmedPlatformState ? `<div class="small-text">${escapeHtml(q.lastConfirmedPlatformState)}</div>` : ""}
          ${q.apiMetadata ? `<div class="small-text">API: ${escapeHtml(q.apiMetadata.state)}${q.apiMetadata.confirmed ? " ✓" : ""}${Number.isFinite(q.apiMetadata.views) ? ` • ${q.apiMetadata.views.toLocaleString()} views` : ""}</div>` : ""}
        </td>
        <td class="error-cell">${q.lastError ? `<span class="err-text" title="${escapeHtml(q.lastError)}">${escapeHtml(q.lastError.slice(0, 80))}</span>` : "—"}</td>
        <td>
          ${q.platformPostId || (["tiktok", "instagram"].includes(q.platform) && ["Scheduled", "Published"].includes(q.status)) ? `<button class="control-btn-small" onclick="refreshQueueMetadata('${q.id}')" title="Refresh platform status and views via API">API ↻</button>` : ""}
          ${q.status === "Pending" && ["youtube", "facebook", "tiktok", "instagram"].includes(q.platform) ? `
            <button class="control-btn-small" onclick="triggerUploadItem('${q.id}')" title="Pre-upload & schedule now"><i class="ph ph-cloud-arrow-up"></i></button>
          ` : ""}
          ${q.platform === "facebook" && q.status === "Uploaded" && !q.platformPostId ? `
            <button class="control-btn-small" onclick="manualRetryFacebookItem('${q.id}', ${q.sequenceNumber || 0})" title="Retry only after checking this Reel is absent from Facebook's schedule">Retry FB</button>
          ` : ""}
          ${q.status === "Failed" ? `
            <button class="control-btn-small primary" onclick="forceRetryQueueItem('${q.id}')">Retry</button>
          ` : ""}
        </td>
      </tr>
    `).join("");
  } catch (_) {}
}

async function refreshQueueMetadata(id) {
  const response = await fetch(`/api/queue/item/${encodeURIComponent(id)}/refresh-metadata`, { method: "POST" });
  const result = await response.json();
  if (!result.ok) return alert(result.error || "Could not refresh API data.");
  if (!result.metadata.available) {
    const reason = result.metadata.reason === "api_not_connected" ? "API credentials are not connected for this platform." :
      result.metadata.reason === "missing_platform_id" ? "The platform video ID is unavailable." :
        "Platform API data is unavailable right now.";
    alert(reason);
  }
  await loadFullQueueTable();
}

async function triggerUploadItem(id) {
  try {
    const res = await fetch(`/api/queue/item/${id}/trigger-upload`, { method: "POST" });
    const data = await res.json();
    if (!data.ok) throw new Error(data.result?.error || data.error || "Upload failed");
    alert(`Platform confirmed schedule! Post ID: ${data.result?.platformPostId}`);
    loadCasablancaSchedule();
  } catch (err) {
    alert("Upload/Schedule failed: " + err.message);
    loadCasablancaSchedule();
  }
}

async function manualRetryFacebookItem(id, sequenceNumber) {
  if (!confirm(`Check Facebook Scheduled posts first. If Reel #${sequenceNumber} is already there, cancel this retry. Re-uploading can create a duplicate. Continue only if it is absent?`)) return;
  try {
    const res = await fetch(`/api/queue/item/${id}/manual-retry-upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmedUnscheduled: true })
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.result?.error || data.error || "Retry failed");
    alert(`Facebook confirmed schedule for Reel #${sequenceNumber}.`);
  } catch (err) {
    alert("Facebook retry failed: " + err.message);
  } finally {
    loadCasablancaSchedule();
  }
}

async function togglePauseSchedule() {
  const cfgRes = await fetch("/api/schedule/config");
  const cfgData = await cfgRes.json();
  const nextPaused = !cfgData.config.isPaused;
  await fetch("/api/schedule/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ isPaused: nextPaused })
  });
  loadCasablancaSchedule();
}

async function forceRetryQueueItem(id) {
  await fetch(`/api/queue/item/${id}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: "Pending" })
  });
  loadCasablancaSchedule();
}

async function deleteQueueItem(id) {
  alert("حذف عناصر الطابور معطل لحماية المواعيد والمنشورات المجدولة.");
}

// ---------- View 5: Postiz-Style Accounts (OAuth 2.0) ----------
async function loadOAuthStatuses() {
  try {
    const [res, ytSessionRes, fbSessionRes, ttSessionRes, igSessionRes] = await Promise.all([
      fetch("/api/oauth/all-statuses"),
      fetch("/api/browser-session/youtube/status"),
      fetch("/api/browser-session/facebook/status"),
      fetch("/api/browser-session/tiktok/status"),
      fetch("/api/browser-session/instagram/status")
    ]);
    const data = await res.json();
    const ytSession = await ytSessionRes.json();
    const fbSession = await fbSessionRes.json();
    const ttSession = await ttSessionRes.json();
    const igSession = await igSessionRes.json();
    if (!data.ok) return;

    renderBrowserSessionCard("YouTube", ytSession);
    renderBrowserSessionCard("Facebook", fbSession);
    renderAccountCard("TikTok", data.statuses.tiktok);
    renderAccountCard("Instagram", data.statuses.instagram);
    const ttBrowserStatus = document.getElementById("ttBrowserSessionStatus");
    const igBrowserStatus = document.getElementById("igBrowserSessionStatus");
    if (ttBrowserStatus) ttBrowserStatus.innerText = ttSession.saved ? "متصل وجاهز للجدولة" :
      ttSession.open ? "Chrome مفتوح؛ أكمل تسجيل الدخول" : "غير متصل";
    if (igBrowserStatus) igBrowserStatus.innerText = igSession.saved ? "جلسة Meta محفوظة؛ تحقق من ربط Instagram بالصفحة" : "غير متصل";

    if (data.redirectUris) {
      const ytEl = document.getElementById("ytRedirectUriDisplay");
      const fbEl = document.getElementById("fbRedirectUriDisplay");
      const ttEl = document.getElementById("ttRedirectUriDisplay");
      if (ytEl) ytEl.innerText = data.redirectUris.youtube || "—";
      if (fbEl) fbEl.innerText = data.redirectUris.facebook || "—";
      if (ttEl) ttEl.innerText = data.redirectUris.tiktok || "—";
    }

    document.getElementById("fbPageSelectorBox")?.classList.add("hidden");
  } catch (err) {
    console.error("Failed loading OAuth:", err);
  }
}

function renderBrowserSessionCard(platform, session) {
  const key = platform === "YouTube" ? "YouTube" : "Facebook";
  const badge = document.getElementById("oauthBadge" + key);
  const saved = Boolean(session?.saved);
  if (badge) {
    badge.className = "badge-status " + (saved ? "connected" : "disconnected");
    badge.innerText = saved ? "الجلسة محفوظة" : "غير مسجل";
  }
  const title = document.getElementById(platform === "YouTube" ? "ytChannelName" : "fbPageName");
  const idLine = document.getElementById(platform === "YouTube" ? "ytChannelId" : "fbPageIdLine");
  const validity = document.getElementById(platform === "YouTube" ? "ytTokenValidity" : "fbTokenValidity");
  if (title) title.innerText = saved ? (platform === "YouTube" ? "حساب YouTube" : "صفحة Facebook") : "سجّل الدخول عبر Chrome";
  if (idLine) idLine.innerText = session?.open ? "Chrome مفتوح" : "ملف الجلسة المحلي";
  if (validity) validity.innerText = saved ? "الجلسة محفوظة" : "غير مسجل";
}

function formatTokenValidity(status) {
  if (!status || !status.connected) {
    if (status?.status === "expired") return "Expired — Reconnect needed";
    return status?.configured ? "Ready to authorize" : "Add App keys in Settings";
  }
  const parts = ["Valid"];
  if (status.expiresInSeconds !== null && status.expiresInSeconds !== undefined) {
    const hours = Math.floor(status.expiresInSeconds / 3600);
    const days = Math.floor(hours / 24);
    parts.push(days >= 1 ? `Expires in ${days}d` : `Expires in ${hours}h`);
  }
  if (status.hasRefreshToken) parts.push("Auto-Refresh");
  return parts.join(" • ");
}

function renderAccountCard(platform, status) {
  const badge = document.getElementById(`oauthBadge${platform}`);
  const connectBtn = document.getElementById(`connect${platform}Btn`);
  const reconnectBtn = document.getElementById(`reconnect${platform}Btn`);
  const verifyBtn = document.getElementById(`verify${platform}Btn`);
  const disconnectBtn = document.getElementById(`disconnect${platform}Btn`);
  if (!badge) return;

  const isConnected = Boolean(status && status.connected);
  const isExpired = Boolean(status && status.status === "expired");

  if (isConnected) {
    badge.className = "badge-status connected";
    badge.innerText = "Connected";
    connectBtn?.classList.add("hidden");
    reconnectBtn?.classList.remove("hidden");
    verifyBtn?.classList.remove("hidden");
    disconnectBtn?.classList.remove("hidden");
  } else if (isExpired) {
    badge.className = "badge-status expired";
    badge.innerText = "Expired";
    connectBtn?.classList.add("hidden");
    reconnectBtn?.classList.remove("hidden");
    verifyBtn?.classList.add("hidden");
    disconnectBtn?.classList.remove("hidden");
  } else {
    badge.className = "badge-status disconnected";
    badge.innerText = status?.configured ? "Disconnected" : "Not Configured";
    connectBtn?.classList.remove("hidden");
    reconnectBtn?.classList.add("hidden");
    verifyBtn?.classList.add("hidden");
    disconnectBtn?.classList.add("hidden");
  }

  const profile = status?.profile || {};
  const validityText = formatTokenValidity(status);

  if (platform === "YouTube") {
    document.getElementById("ytChannelName").innerText = profile.name || "Not Connected";
    document.getElementById("ytChannelId").innerText = `Channel ID: ${profile.channelId || profile.id || "—"}`;
    document.getElementById("ytTokenValidity").innerText = validityText;
    setCardAvatar("ytChannelAvatar", "ytAvatarPlaceholder", profile.avatarUrl);
  }
  if (platform === "Facebook") {
    document.getElementById("fbPageName").innerText = profile.name || "Not Connected";
    document.getElementById("fbPageIdLine").innerText = `Page ID: ${profile.pageId || "None selected"}`;
    document.getElementById("fbTokenValidity").innerText = validityText;
    setCardAvatar("fbPageAvatar", "fbAvatarPlaceholder", profile.avatarUrl);
  }
  if (platform === "TikTok") {
    document.getElementById("ttUserDetailName").innerText = profile.name || "Not Connected";
    document.getElementById("ttUserIdLine").innerText = `Open ID: ${profile.openId || profile.id || "—"}`;
    document.getElementById("ttTokenValidity").innerText = validityText;
    setCardAvatar("ttUserAvatar", "ttAvatarPlaceholder", profile.avatarUrl);
  }
  if (platform === "Instagram") {
    document.getElementById("igAccountDetailName").innerText = profile.name || "Not Connected";
    document.getElementById("igUserIdLine").innerText = `IG User ID: ${profile.igUserId || profile.id || "—"}`;
    document.getElementById("igTokenValidity").innerText = validityText;
    setCardAvatar("igUserAvatar", "igAvatarPlaceholder", profile.avatarUrl);
  }
}

function setCardAvatar(imgId, placeholderId, url) {
  const img = document.getElementById(imgId);
  const ph = document.getElementById(placeholderId);
  if (!img || !ph) return;
  if (url) {
    img.src = url;
    img.classList.remove("hidden");
    ph.classList.add("hidden");
  } else {
    img.classList.add("hidden");
    ph.classList.remove("hidden");
  }
}

async function loadFacebookPagesDropdown(refresh = false) {
  try {
    const res = await fetch(`/api/oauth/facebook/pages${refresh ? "?refresh=true" : ""}`);
    const data = await res.json();
    const box = document.getElementById("fbPageSelectorBox");
    const select = document.getElementById("fbPageSelectDropdown");
    if (!data.ok || !box || !select) return;

    if (!data.pages || !data.pages.length) {
      box.classList.remove("hidden");
      select.innerHTML = `<option value="">No Facebook Pages found on this account</option>`;
      return;
    }

    box.classList.remove("hidden");
    select.innerHTML = data.pages.map(p => `
      <option value="${escapeHtml(p.id)}" ${p.id === data.selectedPageId ? "selected" : ""}>
        ${escapeHtml(p.name)} (${escapeHtml(p.category || "Page")} • ${escapeHtml(p.id)})
      </option>
    `).join("");
  } catch (_) {}
}

async function refreshFacebookPages() {
  await loadFacebookPagesDropdown(true);
  loadOAuthStatuses();
}

async function selectFacebookPage() {
  const pageId = document.getElementById("fbPageSelectDropdown")?.value;
  if (!pageId) return alert("Please select a Facebook Page.");
  try {
    const res = await fetch("/api/oauth/facebook/select-page", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pageId })
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    alert(`Selected Facebook Page: ${data.profile?.name}`);
    loadOAuthStatuses();
    loadOverview();
  } catch (err) {
    alert("Failed selecting page: " + err.message);
  }
}

async function connectOAuth(platform) {
  try {
    const res = await fetch(`/api/oauth/connect/${platform}`);
    const data = await res.json();
    if (!data.ok) return alert(`OAuth Error: ${data.error}`);
    window.location.href = data.authUrl;
  } catch (err) {
    alert("Connection initiation failed: " + err.message);
  }
}

async function reconnectOAuth(platform) {
  try {
    const res = await fetch(`/api/oauth/reconnect/${platform}`, { method: "POST" });
    const data = await res.json();
    if (!data.ok) return alert(`OAuth Reconnect Error: ${data.error}`);
    window.location.href = data.authUrl;
  } catch (err) {
    alert("Reconnect failed: " + err.message);
  }
}

async function verifyOAuth(platform) {
  try {
    const res = await fetch(`/api/oauth/verify/${platform}`, { method: "POST" });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    alert(`${platform.toUpperCase()} connection verified and active!`);
    loadOAuthStatuses();
  } catch (err) {
    alert(`Verification failed: ${err.message}`);
  }
}

async function disconnectOAuth(platform) {
  if (!confirm(`Disconnect ${platform} OAuth account?`)) return;
  try {
    await fetch(`/api/oauth/disconnect/${platform}`, { method: "POST" });
    loadOAuthStatuses();
    loadOverview();
  } catch (err) {
    alert("Disconnect failed: " + err.message);
  }
}

// ---------- View 6: Independent Platform Tabs ----------
async function loadPlatformTab(platform) {
  try {
    const statusPath = ["youtube", "facebook", "tiktok", "instagram"].includes(platform)
      ? "/api/browser-session/" + platform + "/status"
      : "/api/oauth/all-statuses";
    const [statusRes, queueRes] = await Promise.all([
      fetch(statusPath),
      fetch(`/api/queue?platform=${platform}`)
    ]);
    const statusData = await statusRes.json();
    const queueData = await queueRes.json();
    const st = ["youtube", "facebook", "tiktok", "instagram"].includes(platform)
      ? { connected: Boolean(statusData.saved), profile: null, sessionOpen: Boolean(statusData.open) }
      : statusData.statuses?.[platform];

    const summaryMap = { youtube: "ytPlatformSummary", facebook: "fbPlatformSummary", tiktok: "ttPlatformSummary" };
    const tbodyMap = { youtube: "ytPlatformTableBody", facebook: "fbPlatformTableBody", tiktok: "ttPlatformTableBody" };

    const banner = document.getElementById(summaryMap[platform]);
    if (banner) {
      if (st?.connected) {
        banner.innerHTML = `
          <div class="banner-row">
            <div>
              <strong>جلسة ${escapeHtml(platform)} محفوظة</strong>
              <span class="mono small-text">${st.sessionOpen ? "Chrome مفتوح" : "سيُعاد استخدام الجلسة عند الحاجة"}</span>
            </div>
            <span class="badge-status connected">متصل</span>
          </div>
        `;
      } else {
        banner.innerHTML = `<div class="banner-row"><span class="badge-status disconnected">غير مسجل</span><span>${st?.sessionOpen ? "Chrome مفتوح؛ أكمل تسجيل الدخول لحفظ الجلسة." : "استخدم زر فتح Chrome لتسجيل الدخول وحفظ الجلسة."}</span></div>`;
      }
    }

    const tbody = document.getElementById(tbodyMap[platform]);
    if (tbody && queueData.ok) {
      const rows = queueData.queue || [];
      if (!rows.length) {
        const cols = platform === "facebook" ? 7 : 6;
        tbody.innerHTML = `<tr><td colspan="${cols}" class="empty-state">No ${platform} queue items yet.</td></tr>`;
      } else {
        tbody.innerHTML = rows.map(q => `
          <tr>
            <td><span class="mono">#${q.sequenceNumber || "—"}</span></td>
            <td><code>${formatCasablancaDateTime(q.slotTime)}</code></td>
            ${platform === "facebook" ? `<td>${escapeHtml(q.contentType || "reel")}</td>` : ""}
            <td><b>${escapeHtml(q.video?.title || q.videoId)}</b></td>
            <td><span class="status-pill status-${q.status.toLowerCase()}">${q.status}</span></td>
            <td><span class="mono small-text">${escapeHtml(q.platformPostId || "—")}</span> ${escapeHtml(q.lastConfirmedPlatformState || "")}</td>
            <td class="error-cell">${q.lastError ? `<span class="err-text">${escapeHtml(q.lastError)}</span>` : "—"}</td>
          </tr>
        `).join("");
      }
    }
  } catch (_) {}
}

async function openBrowserSession(platform) {
  const button = document.getElementById(platform === "youtube" ? "ytBrowserLoginBtn" :
    platform === "facebook" ? "fbBrowserLoginBtn" : null);
  if (button) button.disabled = true;
  try {
    const response = await fetch("/api/browser-session/" + platform + "/open", { method: "POST" });
    const result = await response.json();
    if (!result.ok) throw new Error(result.error || "تعذر فتح Chrome");
    alert(platform === "instagram"
      ? "يفتح Instagram عبر Meta Business Suite. سجّل الدخول بحساب Facebook الذي يدير الصفحة، وتأكد من ربط حساب Instagram الاحترافي بها."
      : "تم فتح Chrome لتسجيل الدخول إلى " + platform + ". أكمل تسجيل الدخول، ثم حدّث الصفحة للتحقق من حالة الجلسة.");
    await loadPlatformTab(platform);
    await loadOAuthStatuses();
    await loadOverview();
  } catch (error) {
    alert(error.message);
  } finally {
    if (button) button.disabled = false;
  }
}

// ---------- View 9: Audit Logs ----------
async function loadAuditLogs() {
  const container = document.getElementById("auditLogsContainer");
  if (!container) return;

  try {
    const res = await fetch("/api/logs?limit=150");
    const data = await res.json();
    if (!data.ok || !data.logs.length) {
      container.innerHTML = `<div class="empty-state">No audit logs recorded yet.</div>`;
      return;
    }

    container.innerHTML = data.logs.map(l => `
      <div class="log-entry log-${l.level}">
        <span class="log-time">${l.timestamp.slice(0, 19).replace("T", " ")}</span>
        <span class="log-badge ${l.level}">${l.level.toUpperCase()}</span>
        <span class="log-cat">[${l.category}]</span>
        <span class="log-msg">${escapeHtml(l.message)}</span>
      </div>
    `).join("");
  } catch (_) {}
}

// ---------- Setup & Health ----------
async function loadSetupHealth() {
  const content = document.getElementById("setupHealthContent");
  if (!content) return;

  try {
    const res = await fetch("/api/setup-health");
    const data = await res.json();
    const checks = data.checks || [];
    content.innerHTML = `
      <div class="health-checks-grid">
        ${checks.map(c => `
          <div class="health-card ${c.status === "ok" ? "ok" : "err"}">
            <h4>${escapeHtml(c.label)}</h4>
            <span>${escapeHtml(c.detail || c.status)}</span>
          </div>
        `).join("")}
      </div>
    `;
  } catch (_) {}
}

// ---------- Settings ----------
async function loadSafeSettings() {
  try {
    const res = await fetch("/api/settings/safe");
    const data = await res.json();
    if (!data.ok) return;

    document.getElementById("settingYtClientId").value = data.envStatus.YOUTUBE_CLIENT_ID || "";
    document.getElementById("settingYtRedirectUri").value = data.envStatus.YOUTUBE_REDIRECT_URI || "";
    document.getElementById("settingMetaAppId").value = data.envStatus.META_APP_ID || "";
    document.getElementById("settingFbRedirectUri").value = data.envStatus.FACEBOOK_REDIRECT_URI || "";
    document.getElementById("settingTtClientKey").value = data.envStatus.TIKTOK_CLIENT_KEY || "";
    document.getElementById("settingTtRedirectUri").value = data.envStatus.TIKTOK_REDIRECT_URI || "";
    document.getElementById("settingAutoNative").checked = data.scheduleConfig?.autoNativeSchedule !== false;

    for (const sid of ["settingYtClientSecret", "settingMetaAppSecret", "settingTtClientSecret"]) {
      const el = document.getElementById(sid);
      if (el) {
        el.value = "";
        el.dataset.dirty = "false";
      }
    }

    const formatSecBadge = (elId, info) => {
      const el = document.getElementById(elId);
      if (!el) return;
      if (!info || !info.hasSecret) {
        el.innerText = "(Missing)";
        el.style.color = "#f87171";
      } else if (info.secretLength && info.secretLength < 16) {
        el.innerText = `(Invalid: ${info.secretLength} chars — paste full secret!)`;
        el.style.color = "#f87171";
      } else {
        el.innerText = `(Configured • ${info.secretLength} chars)`;
        el.style.color = "#34d399";
      }
    };

    formatSecBadge("ytSecretBadge", data.oauth.youtube);
    formatSecBadge("metaSecretBadge", data.oauth.facebook);
    formatSecBadge("ttSecretBadge", data.oauth.tiktok);

    // Render the saved weekly schedule rather than a conflicting UI default.
    const tbody = document.getElementById("weeklyScheduleTableBody");
    if (tbody) {
      const dayLabels = [
        ["monday", "الإثنين"],
        ["tuesday", "الثلاثاء"],
        ["wednesday", "الأربعاء"],
        ["thursday", "الخميس"],
        ["friday", "الجمعة"],
        ["saturday", "السبت"],
        ["sunday", "الأحد"]
      ];
      const defaultSlots = ["09:00", "13:00", "17:00", "21:00"];
      const weekly = data.scheduleConfig?.weeklySchedule || {};
      const savedSlots = data.scheduleConfig?.slots || defaultSlots;
      document.getElementById("settingSlots").value = savedSlots.join(", ");
      tbody.innerHTML = dayLabels.map(([key, label]) => {
        const slots = Array.isArray(weekly[key]) && weekly[key].length ? weekly[key] : defaultSlots;
        return `
          <tr>
            <td><b>${label}</b></td>
            ${slots.map(t => `<td class="mono">${escapeHtml(t)}</td>`).join("")}
          </tr>
        `;
      }).join("");
    }
  } catch (_) {}
}

async function clearAllContent() {
  alert("إعادة ضبط المحتوى معطلة لحماية بيانات الفيديوهات والمواعيد الحالية.");
}

function toggleSecretVisibility(inputId) {
  const el = document.getElementById(inputId);
  if (!el) return;
  el.type = el.type === "password" ? "text" : "password";
}

// ---------- Accounts Switcher ----------
async function loadAccounts() {
  try {
    const res = await fetch("/api/accounts");
    const data = await res.json();
    if (!data.accounts) return;

    const select = document.getElementById("brandSelect");
    select.innerHTML = data.accounts.map(a => `
      <option value="${a.id}" ${a.id === data.activeAccountId ? "selected" : ""}>${escapeHtml(a.name)}</option>
    `).join("");

    select.onchange = async () => {
      await fetch("/api/accounts/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: select.value })
      });
      switchNav(currentView);
    };
  } catch (_) {}
}

function escapeHtml(text) {
  if (!text) return "";
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function setupEventListeners() {
  document.getElementById("refreshBtn")?.addEventListener("click", () => switchNav(currentView));

  // Brand / AutoSocial Account Switcher
  document.getElementById("addBrandBtn")?.addEventListener("click", () => {
    document.getElementById("brandCreateRow")?.classList.remove("hidden");
    document.getElementById("brandNameInput")?.focus();
  });
  document.getElementById("cancelBrandBtn")?.addEventListener("click", () => {
    document.getElementById("brandCreateRow")?.classList.add("hidden");
  });
  document.getElementById("saveBrandBtn")?.addEventListener("click", async () => {
    const name = document.getElementById("brandNameInput")?.value.trim();
    if (!name) return alert("Enter an account name.");
    const res = await fetch("/api/accounts/add", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name })
    });
    const data = await res.json();
    if (!data.ok) return alert(data.error);
    document.getElementById("brandNameInput").value = "";
    document.getElementById("brandCreateRow").classList.add("hidden");
    await loadAccounts();
    switchNav(currentView);
  });

  // Clipsmith
  document.getElementById("startClipsmithBtn")?.addEventListener("click", startClipsmithEngine);
  document.getElementById("csForm")?.addEventListener("submit", submitClipsmithJob);
  document.getElementById("scanBridgeBtn")?.addEventListener("click", scanBridgeNow);

  const csFileInput = document.getElementById("csFileInput");
  const csClearBtn = document.getElementById("csClearFileBtn");
  const csDropZone = document.getElementById("csDropZone");
  const csDropText = document.getElementById("csDropText");
  const updateCsDropLabel = () => {
    const f = csFileInput?.files?.[0];
    if (f) {
      csDropText.innerHTML = `<b>${escapeHtml(f.name)}</b><span>${(f.size / 1048576).toFixed(1)} MB ready to upload</span>`;
      csClearBtn?.classList.remove("hidden");
    } else {
      csDropText.innerHTML = `<b>Upload a video file</b><span>Drop it here or click to browse · MP4, MOV, MKV, WebM</span>`;
      csClearBtn?.classList.add("hidden");
    }
  };
  csFileInput?.addEventListener("change", updateCsDropLabel);
  csClearBtn?.addEventListener("click", () => {
    if (csFileInput) csFileInput.value = "";
    updateCsDropLabel();
  });
  csDropZone?.addEventListener("dragover", (e) => { e.preventDefault(); csDropZone.classList.add("over"); });
  csDropZone?.addEventListener("dragleave", () => csDropZone.classList.remove("over"));
  csDropZone?.addEventListener("drop", (e) => {
    e.preventDefault();
    csDropZone.classList.remove("over");
    if (e.dataTransfer?.files?.length && csFileInput) {
      csFileInput.files = e.dataTransfer.files;
      updateCsDropLabel();
    }
  });

  // Library
  document.getElementById("scanInboxBtn")?.addEventListener("click", scanDropFolder);
  document.getElementById("bulkScheduleBtn")?.addEventListener("click", autoScheduleAllFifo);
  document.getElementById("clearAllContentBtn")?.addEventListener("click", clearAllContent);
  document.getElementById("libSearchInput")?.addEventListener("input", filterAndRenderLibrary);
  document.getElementById("libSourceFilter")?.addEventListener("change", filterAndRenderLibrary);
  document.getElementById("libOrderSelect")?.addEventListener("change", loadLibrary);

  // Queue & 30-day calendar
  document.getElementById("prevDayBtn")?.addEventListener("click", () => shiftScheduleDay(-1));
  document.getElementById("nextDayBtn")?.addEventListener("click", () => shiftScheduleDay(1));
  document.getElementById("togglePauseScheduleBtn")?.addEventListener("click", togglePauseSchedule);
  document.getElementById("queueStatusFilter")?.addEventListener("change", loadFullQueueTable);
  document.getElementById("queueArchiveFilter")?.addEventListener("change", loadFullQueueTable);

  document.querySelectorAll("#schedulePlatformPills .pill-btn").forEach(pill => {
    pill.addEventListener("click", () => {
      document.querySelectorAll("#schedulePlatformPills .pill-btn").forEach(p => p.classList.remove("active"));
      pill.classList.add("active");
      currentSchedulePlatform = pill.getAttribute("data-platform");
      loadCasablancaSchedule();
    });
  });

  // Platform tab actions
  document.getElementById("ytRunOnceBtn")?.addEventListener("click", async () => {
    await fetch("/api/youtube/run-once", { method: "POST" });
    loadPlatformTab("youtube");
  });
  document.getElementById("fbRunOnceBtn")?.addEventListener("click", async () => {
    await fetch("/api/facebook/run-once", { method: "POST" });
    loadPlatformTab("facebook");
  });
  document.getElementById("ytBrowserLoginBtn")?.addEventListener("click", () => openBrowserSession("youtube"));
  document.getElementById("fbBrowserLoginBtn")?.addEventListener("click", () => openBrowserSession("facebook"));
  document.getElementById("ttRunOnceBtn")?.addEventListener("click", async () => {
    await fetch("/api/run-once", { method: "POST" });
    loadPlatformTab("tiktok");
  });

  // Settings Save
  document.getElementById("saveSettingsBtn")?.addEventListener("click", async () => {
    const ytSecEl = document.getElementById("settingYtClientSecret");
    const metaSecEl = document.getElementById("settingMetaAppSecret");
    const ttSecEl = document.getElementById("settingTtClientSecret");

    const payload = {
      YOUTUBE_CLIENT_ID: document.getElementById("settingYtClientId").value.trim(),
      YOUTUBE_CLIENT_SECRET: ytSecEl.dataset.dirty === "true" ? ytSecEl.value.trim() : "",
      YOUTUBE_REDIRECT_URI: document.getElementById("settingYtRedirectUri").value.trim(),
      META_APP_ID: document.getElementById("settingMetaAppId").value.trim(),
      META_APP_SECRET: metaSecEl.dataset.dirty === "true" ? metaSecEl.value.trim() : "",
      FACEBOOK_REDIRECT_URI: document.getElementById("settingFbRedirectUri").value.trim(),
      TIKTOK_CLIENT_KEY: document.getElementById("settingTtClientKey").value.trim(),
      TIKTOK_CLIENT_SECRET: ttSecEl.dataset.dirty === "true" ? ttSecEl.value.trim() : "",
      TIKTOK_REDIRECT_URI: document.getElementById("settingTtRedirectUri").value.trim()
    };
    const res = await fetch("/api/settings/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload })
    });
    const data = await res.json();
    if (!data.ok) return alert("Failed saving settings: " + data.error);

    await fetch("/api/schedule/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoNativeSchedule: document.getElementById("settingAutoNative").checked })
    });

    ytSecEl.value = "";
    ytSecEl.dataset.dirty = "false";
    metaSecEl.value = "";
    metaSecEl.dataset.dirty = "false";
    ttSecEl.value = "";
    ttSecEl.dataset.dirty = "false";
    loadSafeSettings();
    alert("Settings saved successfully.");
  });
}
