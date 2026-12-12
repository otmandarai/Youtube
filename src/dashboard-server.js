const path = require("path");
const os = require("os");
const http = require("http");
const fs = require("fs");
const fsp = require("fs/promises");
const { spawn } = require("child_process");
const express = require("express");

const { config } = require("./config");
const { ensureDirectories } = require("./fs-utils");
const { UniquifierController } = require("./uniquifier-controller");
const { AutoDownloadController } = require("./autodownload-controller");
const { ProfileDownloadController } = require("./profile-download-controller");
const { getDaemons } = require("./daemon-registry");
const { migrateQueueIfNeeded } = require("./migrate-queue");
const { createDashboardRequestGuard } = require("./request-guard");
const { buildSetupHealth, getAllowedSetupFolderPath } = require("./setup-health");

// Unified Core Modules
const { db, DEFAULT_SLOTS, QUEUE_STATES } = require("./database");
const { MEDIA_DIR, THUMB_DIR, INBOX_DIR, ingestVideo, scanInboxFolder } = require("./video-library");
const {
  allocateSlotsForVideos,
  scheduleVideoManually,
  getDailyScheduleSummary,
  getMonthScheduleCalendar,
  getMoroccoDate
} = require("./scheduler");
const { oauthManager } = require("./oauth");
const { getSafeOAuthConfigSummary } = require("./oauth-config");
const { connectionManager } = require("./connection-manager");
const { queueRunner } = require("./queue-runner");
const { refreshQueueItemMetadata, startMetadataPolling } = require("./platform-metadata");
const { clipsmithController } = require("./clipsmith-controller");
const { clipsmithBridge } = require("./clipsmith-bridge");

// Instagram Playwright (optional fallback only for Instagram)
const {
  startLoginSession: startInstagramLoginSession,
  getLoginSessionStatus: getInstagramLoginSessionStatus,
  closeLoginSession: closeInstagramLoginSession,
} = require("./instagram-uploader");

const youtubeBrowser = require("./youtube-uploader");
const facebookBrowser = require("./facebook-uploader");
const tiktokBrowser = require("./tiktok-uploader");

const {
  getState,
  addAccount,
  selectAccount,
  getActiveAccount,
  getAllAccounts,
  ensureAccountDirs,
} = require("./account-manager");

function openFolder(folderPath) {
  return new Promise((resolve, reject) => {
    const platform = os.platform();
    if (platform === "win32") {
      const child = spawn("explorer", [folderPath], { detached: true, stdio: "ignore" });
      child.on("error", reject);
      child.unref();
      resolve();
      return;
    }
    if (platform === "darwin") {
      const child = spawn("open", [folderPath], { detached: true, stdio: "ignore" });
      child.on("error", reject);
      child.unref();
      resolve();
      return;
    }
    const child = spawn("xdg-open", [folderPath], { detached: true, stdio: "ignore" });
    child.on("error", reject);
    child.unref();
    resolve();
  });
}

async function getActiveDaemons() {
  const active = await getActiveAccount();
  return getDaemons(active.id);
}

const SETTINGS_ENV_KEYS = new Set([
  "AUTO_ADD_SOUND",
  "DEFAULT_CAPTION",
  "DEFAULT_SOUND_QUERY",
  "RANDOM_QUEUE_ORDER",
  "YOUTUBE_CLIENT_ID",
  "YOUTUBE_CLIENT_SECRET",
  "YOUTUBE_REDIRECT_URI",
  "META_APP_ID",
  "META_APP_SECRET",
  "FACEBOOK_REDIRECT_URI",
  "INSTAGRAM_REDIRECT_URI",
  "TIKTOK_CLIENT_KEY",
  "TIKTOK_CLIENT_SECRET",
  "TIKTOK_REDIRECT_URI"
]);

function resolveOAuthRedirectUri(req, platform) {
  const normalized = String(platform || "").toLowerCase();
  const envMap = {
    youtube: "YOUTUBE_REDIRECT_URI",
    facebook: "FACEBOOK_REDIRECT_URI",
    instagram: "INSTAGRAM_REDIRECT_URI",
    tiktok: "TIKTOK_REDIRECT_URI"
  };
  const key = envMap[normalized];
  const custom = key ? ((process.env[key] || "").trim() || db.getAppCredential(key)) : "";
  if (custom) {
    return custom;
  }
  const host = req.get("host") || `127.0.0.1:${config.dashboardPort}`;
  const protocol = req.protocol || "http";
  return `${protocol}://${host}/api/oauth/callback/${normalized}`;
}

const SECRET_ENV_KEYS = new Set([
  "YOUTUBE_CLIENT_SECRET",
  "META_APP_SECRET",
  "TIKTOK_CLIENT_SECRET"
]);

function serializeEnvValue(value) {
  const text = String(value ?? "");
  if (/^[A-Za-z0-9_./:@,-]+$/.test(text)) {
    return text;
  }
  return JSON.stringify(text);
}

function isLoopbackHost(host) {
  const normalized = String(host || "").trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

function ensureDashboardBindAllowed() {
  if (config.dashboardAllowRemote || isLoopbackHost(config.dashboardHost)) {
    return;
  }
  throw new Error(
    `Refusing to bind dashboard to "${config.dashboardHost}". ` +
    "Use DASHBOARD_HOST=127.0.0.1 or set DASHBOARD_ALLOW_REMOTE=true if you understand the risk."
  );
}

async function createServer() {
  await migrateQueueIfNeeded();

  const allAccounts = await getAllAccounts();
  for (const acct of allAccounts) {
    await ensureAccountDirs(acct.id);
    // Keep database.js accounts synced with accounts-state.json
    if (!db.getAccounts().some(a => a.id === acct.id)) {
      db.data.accounts.push({ id: acct.id, name: acct.name, createdAt: new Date().toISOString() });
      db.save();
    }
  }

  await ensureDirectories([
    config.uniquifyInputDir,
    config.uniquifyOutputDir,
    MEDIA_DIR,
    THUMB_DIR,
    INBOX_DIR
  ]);

  for (const acct of allAccounts) {
    await getDaemons(acct.id);
  }

  const app = express();
  const uniquifier = new UniquifierController();
  const autoDownloader = new AutoDownloadController();
  const profileDownloader = new ProfileDownloadController();

  app.use(express.json());
  app.use(createDashboardRequestGuard());

  // Serve static UI assets
  app.use(express.static(path.join(__dirname, "..", "web")));

  // Serve media files
  app.use("/media/videos", express.static(MEDIA_DIR));
  app.use("/media/thumbnails", express.static(THUMB_DIR));
  app.use("/clipsmith-fonts", express.static(path.resolve(config.projectRoot, "clipsmith_engine", "fonts")));
  app.use("/clipsmith-media", express.static(path.resolve(config.projectRoot, "clipsmith_engine", "data", "jobs")));
  const clipsmithPortraitDir = path.resolve(config.projectRoot, "clipsmith_engine", "data", "portraits");
  app.use("/clipsmith-portraits", express.static(clipsmithPortraitDir));

  // Destructive library reset is disabled to protect existing posts and schedule data.
  app.post("/api/content/clear-all", (req, res) => {
    res.status(409).json({ ok: false, error: "Clear All is disabled to protect existing videos and scheduled posts." });
  });

  // ==========================================
  // 1. OVERVIEW & STATS API
  // ==========================================
  app.get("/api/overview", async (req, res) => {
    try {
      const active = await getActiveAccount();
      const videos = db.getVideos({ order: "fifo" });
      const queue = db.getQueue({ accountId: active.id });

      const counts = {
        totalVideos: videos.length,
        pending: queue.filter(q => q.status === "Pending").length,
        uploading: queue.filter(q => q.status === "Uploading").length,
        uploaded: queue.filter(q => q.status === "Uploaded").length,
        scheduled: queue.filter(q => q.status === "Scheduled").length,
        published: queue.filter(q => q.status === "Published").length,
        failed: queue.filter(q => q.status === "Failed").length,
        archived: queue.filter(q => Boolean(q.archived)).length,
        inQueue: queue.filter(q => ["Pending", "Uploading", "Uploaded"].includes(q.status)).length
      };

      const platformStatuses = await connectionManager.getAllConnections(active.id);
      const [youtubeSession, facebookSession, tiktokSession] = await Promise.all([
        youtubeBrowser.getLoginSessionStatus(),
        facebookBrowser.getLoginSessionStatus(),
        tiktokBrowser.getLoginSessionStatus()
      ]);
      platformStatuses.youtube = {
        connected: Boolean(youtubeSession.saved),
        profile: { name: youtubeSession.saved ? "YouTube Studio session saved" : "Not signed in" }
      };
      platformStatuses.facebook = {
        connected: Boolean(facebookSession.saved),
        profile: { name: facebookSession.saved ? "Facebook Page session saved" : "Not signed in" }
      };
      platformStatuses.tiktok = {
        connected: Boolean(tiktokSession.saved),
        profile: { name: tiktokSession.saved ? "TikTok Chrome session saved" : "Not signed in" }
      };
      platformStatuses.instagram = {
        connected: Boolean(facebookSession.saved),
        profile: { name: facebookSession.saved ? "Meta Business Suite session saved" : "Not signed in" }
      };

      const upcoming = queue
        .filter(q => ["Pending", "Uploading", "Uploaded", "Scheduled"].includes(q.status))
        .slice(0, 10)
        .map(q => ({ ...q, video: db.getVideoById(q.videoId) }));

      const morocco = getMoroccoDate(new Date());

      res.json({
        ok: true,
        account: active,
        counts,
        platformStatuses,
        platformStates: db.getAllPlatformStates(active.id),
        upcoming,
        moroccoTime: `${morocco.dateString} ${morocco.timeString} (GMT${morocco.offsetString})`,
        scheduleConfig: db.getScheduleConfig(),
        clipsmithBridge: clipsmithBridge.getStatus()
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ==========================================
  // 2. CENTRAL VIDEO LIBRARY API (FIFO)
  // ==========================================
  app.get("/api/library", (req, res) => {
    const order = req.query.order === "newest" ? "newest" : "fifo";
    const videos = db.getVideos({ order });
    res.json({ ok: true, videos, order });
  });

  app.post("/api/library/ingest", async (req, res) => {
    try {
      const { sourcePath, title, hook, description, hashtags, viralScore, allowDuplicate } = req.body;
      if (!sourcePath) {
        return res.status(400).json({ ok: false, error: "sourcePath is required" });
      }

      const result = await ingestVideo({
        sourcePath,
        title,
        hook,
        description,
        hashtags,
        viralScore,
        source: "manual",
        allowDuplicate: Boolean(allowDuplicate)
      });

      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.patch("/api/library/:id", (req, res) => {
    const { title, hook, description, hashtags } = req.body || {};
    const updates = {};
    if (typeof title === "string") updates.title = title;
    if (typeof hook === "string") updates.hook = hook;
    if (typeof description === "string") updates.description = description;
    if (Array.isArray(hashtags)) updates.hashtags = hashtags;
    const updated = db.updateVideo(req.params.id, updates);
    if (!updated) return res.status(404).json({ ok: false, error: "Video not found" });
    res.json({ ok: true, video: updated });
  });

  app.post("/api/library/scan-inbox", async (req, res) => {
    try {
      const results = await scanInboxFolder();
      res.json({ ok: true, imported: results.length, details: results });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.delete("/api/library/:id", async (req, res) => {
    const video = db.getVideoById(req.params.id);
    if (!video) return res.status(404).json({ ok: false, error: "Video not found" });
    const mediaPath = video.filePath ? path.resolve(video.filePath) : null;
    const mediaRoot = path.resolve(MEDIA_DIR);
    const relative = mediaPath ? path.relative(mediaRoot, mediaPath) : "";
    if (mediaPath && (!relative || relative.startsWith("..") || path.isAbsolute(relative))) {
      return res.status(400).json({ ok: false, error: "Video file is outside the local media library." });
    }
    try {
      if (mediaPath) await fsp.unlink(mediaPath).catch(err => { if (err.code !== "ENOENT") throw err; });
      await fsp.unlink(path.resolve(THUMB_DIR, `${video.id}.jpg`)).catch(err => { if (err.code !== "ENOENT") throw err; });
      db.deleteVideo(video.id);
      res.json({ ok: true, deleted: true, localOnly: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ==========================================
  // 3. 30-DAY CASABLANCA QUEUE & PER-VIDEO SCHEDULING API
  // ==========================================
  app.get("/api/queue", (req, res) => {
    const { accountId, platform, status, archived } = req.query;
    const targetAcct = accountId || db.getActiveAccountId();
    const filter = {};
    if (accountId) filter.accountId = accountId;
    if (platform && platform !== "all") filter.platform = platform;
    if (status && status !== "all") filter.status = status;
    if (archived === "true") filter.archived = true;
    if (archived === "false") filter.archived = false;

    const items = db.getQueue(filter).map(q => ({
      ...q,
      video: db.getVideoById(q.videoId)
    }));

    res.json({
      ok: true,
      queue: items,
      allowedStates: QUEUE_STATES,
      platformStates: db.getAllPlatformStates(targetAcct)
    });
  });

  app.post("/api/queue/item/:id/refresh-metadata", async (req, res) => {
    const item = db.getQueueItemById(req.params.id);
    if (!item) return res.status(404).json({ ok: false, error: "Queue item not found" });
    if (item.accountId !== db.getActiveAccountId()) return res.status(403).json({ ok: false, error: "Item belongs to another account" });
    const metadata = await refreshQueueItemMetadata(item.id);
    res.json({ ok: true, metadata, item: db.getQueueItemById(item.id) });
  });

  app.post("/api/queue/schedule-batch", async (req, res) => {
    try {
      const active = await getActiveAccount();
      const { videoIds, platforms, allowDuplicates, startFromDate, contentType } = req.body || {};

      if (!Array.isArray(videoIds) || !videoIds.length) {
        return res.status(400).json({ ok: false, error: "videoIds array is required" });
      }

      const targetPlatforms = Array.isArray(platforms) && platforms.length
        ? platforms
        : ["youtube", "facebook", "tiktok"];
      const results = {};

      for (const platform of targetPlatforms) {
        results[platform] = allocateSlotsForVideos({
          videoIds,
          accountId: active.id,
          platform,
          allowDuplicates: Boolean(allowDuplicates),
          startFromDate: startFromDate || null,
          contentType: ["facebook", "instagram"].includes(platform) ? "reel" : (contentType || "video")
        });
      }

      res.json({ ok: true, results });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/queue/schedule-manual", async (req, res) => {
    try {
      const active = await getActiveAccount();
      const {
        videoId,
        platforms,
        date,
        time,
        facebookContentType = "reel",
        customCaption = null,
        allowDuplicate = false,
        uploadImmediately = false
      } = req.body || {};

      if (!videoId || !date || !time) {
        return res.status(400).json({ ok: false, error: "videoId, date, and time are required." });
      }

      const targetPlatforms = Array.isArray(platforms) && platforms.length ? platforms : ["youtube"];
      const scheduled = [];
      const errors = [];

      for (const platform of targetPlatforms) {
        try {
          const item = scheduleVideoManually({
            videoId,
            accountId: active.id,
            platform,
            dateStr: date,
            timeStr: time,
            contentType: ["facebook", "instagram"].includes(platform) ? "reel" : "video",
            customCaption,
            allowDuplicate: Boolean(allowDuplicate)
          });

          if (uploadImmediately && ["youtube", "facebook", "tiktok", "instagram"].includes(platform)) {
            const browser = platform === "youtube" ? youtubeBrowser :
              platform === "tiktok" ? tiktokBrowser : facebookBrowser;
            const session = await browser.getLoginSessionStatus();
            if (session.saved || session.open) {
              await queueRunner.attemptNativeSchedule(item);
            }
          }

          scheduled.push(db.getQueueItemById(item.id));
        } catch (err) {
          errors.push({ platform, error: err.message });
        }
      }

      if (scheduled.length === 0 && errors.length > 0) {
        return res.status(400).json({ ok: false, error: errors.map(e => `${e.platform}: ${e.error}`).join("; "), errors });
      }

      res.json({ ok: true, scheduled, errors });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/queue/item/:id/trigger-upload", async (req, res) => {
    try {
      const item = db.getQueueItemById(req.params.id);
      if (!item) return res.status(404).json({ ok: false, error: "Queue item not found" });
      const result = await queueRunner.attemptNativeSchedule(item);
      res.json({ ok: result.ok, result, item: db.getQueueItemById(item.id) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/queue/item/:id/manual-retry-upload", async (req, res) => {
    try {
      const item = db.getQueueItemById(req.params.id);
      if (!item) return res.status(404).json({ ok: false, error: "Queue item not found" });
      if (item.platform !== "facebook" || item.status !== "Uploaded" || item.platformPostId ||
          req.body?.confirmedUnscheduled !== true) {
        return res.status(409).json({ ok: false,
          error: "Manual retry requires an unverified Facebook upload and confirmation that it is absent from Facebook's schedule." });
      }
      const result = await queueRunner.attemptNativeSchedule(item, Date.now(), { manualRetryUnverified: true });
      res.json({ ok: result.ok, result, item: db.getQueueItemById(item.id) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/queue/sync-statuses", async (req, res) => {
    try {
      const active = await getActiveAccount();
      const checked = await queueRunner.syncScheduledStatuses({ accountId: active.id });
      res.json({ ok: true, checked });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get("/api/schedule/summary", (req, res) => {
    const morocco = getMoroccoDate(new Date());
    const dateStr = req.query.date || morocco.dateString;
    const platform = req.query.platform || "all";
    const accountId = req.query.accountId || db.getActiveAccountId();

    const summary = getDailyScheduleSummary(dateStr, accountId, platform);
    res.json({ ok: true, summary });
  });

  app.get("/api/schedule/calendar", (req, res) => {
    const morocco = getMoroccoDate(new Date());
    const startFromDate = req.query.startDate || morocco.dateString;
    const platform = req.query.platform || "all";
    const days = parseInt(req.query.days, 10) || 30;
    const accountId = req.query.accountId || db.getActiveAccountId();

    const calendar = getMonthScheduleCalendar({
      accountId,
      platform,
      startFromDate,
      days
    });
    res.json({ ok: true, ...calendar });
  });

  app.get("/api/schedule/config", (req, res) => {
    res.json({ ok: true, config: db.getScheduleConfig(), defaultSlots: DEFAULT_SLOTS });
  });

  app.post("/api/schedule/config", (req, res) => {
    try {
      const updated = db.updateScheduleConfig(req.body);
      res.json({ ok: true, config: updated });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/queue/item/:id/status", (req, res) => {
    try {
      const current = db.getQueueItemById(req.params.id);
      if (!current) return res.status(404).json({ ok: false, error: "Queue item not found" });
      if (["youtube", "facebook"].includes(current.platform) &&
          ["Uploading", "Uploaded", "Scheduled", "Published"].includes(current.status)) {
        return res.status(409).json({ ok: false, error: "This YouTube/Facebook item is locked to prevent duplicate uploads or changes to accepted schedules." });
      }
      const { status } = req.body;
      const updates = { status };
      if (status === "Pending") {
        updates.nextRetryAt = null;
        updates.lastError = null;
      }
      const updated = db.updateQueueItem(req.params.id, updates);
      if (!updated) return res.status(404).json({ ok: false, error: "Queue item not found" });
      res.json({ ok: true, item: updated });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.delete("/api/queue/item/:id", (req, res) => {
    res.status(409).json({ ok: false, error: "Queue item deletion is disabled to protect existing schedule and post records." });
  });

  // ==========================================
  // 4. OFFICIAL OAUTH 2.0 & ACCOUNTS API
  // ==========================================
  app.get("/api/oauth/all-statuses", async (req, res) => {
    try {
      const active = await getActiveAccount();
      const statuses = await connectionManager.getAllConnections(active.id);
      const redirectUris = {
        youtube: resolveOAuthRedirectUri(req, "youtube"),
        facebook: resolveOAuthRedirectUri(req, "facebook"),
        tiktok: resolveOAuthRedirectUri(req, "tiktok"),
        instagram: resolveOAuthRedirectUri(req, "instagram")
      };
      res.json({ ok: true, accountId: active.id, statuses, redirectUris, safeConfig: getSafeOAuthConfigSummary() });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get("/api/oauth/connect/:platform", async (req, res) => {
    try {
      const active = await getActiveAccount();
      const platform = req.params.platform.toLowerCase();
      const reconnect = req.query.reconnect === "true";
      const redirectUri = resolveOAuthRedirectUri(req, platform);

      const authUrl = await oauthManager.getAuthUrl(active.id, platform, redirectUri, {
        forceConsent: reconnect || platform === "youtube"
      });
      res.json({ ok: true, authUrl, redirectUri });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/oauth/reconnect/:platform", async (req, res) => {
    try {
      const active = await getActiveAccount();
      const platform = req.params.platform.toLowerCase();
      const redirectUri = resolveOAuthRedirectUri(req, platform);

      const authUrl = await oauthManager.getAuthUrl(active.id, platform, redirectUri, {
        forceConsent: true
      });
      res.json({ ok: true, authUrl, redirectUri });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  async function handleOAuthCallbackRequest(req, res) {
    const dashboardAccountsUrl = `http://${config.dashboardHost}:${config.dashboardPort}/#oauth`;
    try {
      const platform = req.params.platform.toLowerCase();
      const { code, state, error, error_description } = req.query;

      if (error) {
        db.log("error", "oauth", `OAuth denied on ${platform}: ${error_description || error}`);
        return res.status(400).send(
          `<h2>OAuth Authorization Error (${platform})</h2><p>${error_description || error}</p><a href="${dashboardAccountsUrl}">Back to Accounts</a>`
        );
      }

      if (!code || !state) {
        return res.status(400).send(
          `<h2>Missing OAuth Code or State</h2><a href="${dashboardAccountsUrl}">Back to Accounts</a>`
        );
      }

      const redirectUri = resolveOAuthRedirectUri(req, platform);
      const active = await getActiveAccount();
      await oauthManager.handleCallback(active.id, platform, code, redirectUri, String(state));

      res.redirect(dashboardAccountsUrl);
    } catch (err) {
      db.log("error", "oauth", `OAuth callback failed for ${req.params.platform}: ${err.message}`);
      res.status(400).send(
        `<h2>OAuth Connection Failed</h2><p>${err.message}</p><a href="${dashboardAccountsUrl}">Back to Accounts</a>`
      );
    }
  }

  // Support both /api/oauth/callback/:platform and /api/oauth/:platform/callback
  app.get("/api/oauth/callback/:platform", handleOAuthCallbackRequest);
  app.get("/api/oauth/:platform/callback", handleOAuthCallbackRequest);

  app.post("/api/oauth/disconnect/:platform", async (req, res) => {
    const active = await getActiveAccount();
    const platform = req.params.platform.toLowerCase();
    const ok = oauthManager.disconnect(active.id, platform);
    res.json({ ok });
  });

  app.post("/api/oauth/verify/:platform", async (req, res) => {
    try {
      const active = await getActiveAccount();
      const platform = req.params.platform.toLowerCase();
      const result = await connectionManager.verifyConnectionForPublishing(active.id, platform, {
        liveVerify: true
      });
      res.json({ ok: true, verification: result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.get("/api/oauth/facebook/pages", async (req, res) => {
    try {
      const active = await getActiveAccount();
      const refresh = req.query.refresh === "true";
      const data = await oauthManager.getFacebookPages(active.id, refresh);
      res.json({ ok: true, ...data });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/oauth/facebook/select-page", async (req, res) => {
    try {
      const active = await getActiveAccount();
      const { pageId } = req.body || {};
      if (!pageId) {
        return res.status(400).json({ ok: false, error: "pageId is required" });
      }
      const profile = await oauthManager.selectFacebookPage(active.id, pageId);
      res.json({ ok: true, profile });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // ==========================================
  // 5. CLIPSMITH AI STUDIO ENGINE & BRIDGE API
  // ==========================================
  app.get("/api/clipsmith/status", async (req, res) => {
    const health = await clipsmithController.checkHealth();
    res.json({ ok: true, health, bridge: clipsmithBridge.getStatus() });
  });

  app.post("/api/clipsmith/start", (req, res) => {
    const result = clipsmithController.start();
    res.json(result);
  });

  app.post("/api/clipsmith/stop", (req, res) => {
    const result = clipsmithController.stop();
    res.json(result);
  });

  app.get("/api/clipsmith/bridge/status", (req, res) => {
    res.json({ ok: true, bridge: clipsmithBridge.getStatus() });
  });

  app.post("/api/clipsmith/bridge/scan", async (req, res) => {
    const result = await clipsmithBridge.scanJobs();
    res.json({ ...result, bridge: clipsmithBridge.getStatus() });
  });

  app.post("/api/clipsmith/bridge/config", (req, res) => {
    try {
      const updated = clipsmithBridge.saveConfig(req.body || {});
      res.json({ ok: true, config: updated });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/clipsmith/export", async (req, res) => {
    try {
      const active = await getActiveAccount();
      const { jobId, clipIndex, title, hook, description, hashtags, viralScore, autoQueuePlatforms } = req.body;

      const result = await clipsmithController.exportClipToLibrary({
        jobId,
        clipIndex: parseInt(clipIndex, 10) || 0,
        title,
        hook,
        description,
        hashtags,
        viralScore,
        autoQueuePlatforms: Array.isArray(autoQueuePlatforms) ? autoQueuePlatforms : ["youtube", "facebook", "tiktok"],
        accountId: active.id
      });

      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get("/api/clipsmith/jobs", async (req, res) => {
    try {
      const response = await fetch(`${clipsmithController.url}/api/jobs`, { signal: AbortSignal.timeout(3000) });
      const data = await response.json();
      res.status(response.status).json({ ok: true, jobs: data });
    } catch (_) {
      res.json({ ok: true, jobs: [] });
    }
  });

  app.post("/api/clipsmith/upload", async (req, res) => {
    try {
      const health = await clipsmithController.checkHealth();
      if (!health.running) {
        clipsmithController.start();
        for (let i = 0; i < 8; i++) {
          await new Promise(r => setTimeout(r, 500));
          const h = await clipsmithController.checkHealth();
          if (h.running) break;
        }
      }

      const target = new URL(`${clipsmithController.url}/api/jobs/upload`);
      const proxyReq = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.pathname,
          method: "POST",
          headers: {
            "content-type": req.headers["content-type"] || "application/octet-stream",
            ...(req.headers["content-length"] ? { "content-length": req.headers["content-length"] } : {})
          }
        },
        (proxyRes) => {
          let body = "";
          proxyRes.on("data", chunk => { body += chunk; });
          proxyRes.on("end", () => {
            res.status(proxyRes.statusCode || 500).type("application/json").send(body);
          });
        }
      );
      proxyReq.on("error", (err) => {
        res.status(502).json({ ok: false, error: `Clipsmith upload error: ${err.message}` });
      });
      req.pipe(proxyReq);
    } catch (err) {
      res.status(502).json({ ok: false, error: err.message });
    }
  });

  app.post(["/api/clipsmith/music", "/api/clipsmith/portrait"], async (req, res) => {
    try {
      let health = await clipsmithController.checkHealth();
      if (!health.running) {
        clipsmithController.start();
        for (let i = 0; i < 60 && !health.running; i++) {
          await new Promise(resolve => setTimeout(resolve, 500));
          health = await clipsmithController.checkHealth();
        }
      }
      if (!health.running) return res.status(503).json({ error: "Clipsmith engine did not start." });
      const target = new URL(`${clipsmithController.url}${req.path.endsWith("portrait") ? "/api/portraits" : "/api/music"}`);
      const proxyReq = http.request({
        hostname: target.hostname, port: target.port, path: target.pathname, method: "POST",
        headers: {
          "content-type": req.headers["content-type"] || "application/octet-stream",
          ...(req.headers["content-length"] ? { "content-length": req.headers["content-length"] } : {})
        }
      }, proxyRes => {
        let body = "";
        proxyRes.on("data", chunk => { body += chunk; });
        proxyRes.on("end", () => res.status(proxyRes.statusCode || 500).type("application/json").send(body));
      });
      proxyReq.on("error", error => {
        if (!res.headersSent) res.status(502).json({ error: `Clipsmith music upload failed: ${error.message}` });
      });
      req.pipe(proxyReq);
    } catch (error) {
      if (!res.headersSent) res.status(502).json({ error: error.message });
    }
  });

  app.get("/api/clipsmith/portraits", (_req, res) => {
    try {
      const portraits = fs.existsSync(clipsmithPortraitDir)
        ? fs.readdirSync(clipsmithPortraitDir).filter(name => /^[0-9a-f]{16}\.jpg$/.test(name)).map(id => {
            let label = "";
            try { label = JSON.parse(fs.readFileSync(path.join(clipsmithPortraitDir, `${id}.json`), "utf8")).label || ""; } catch (_) {}
            return { id, label, modifiedAt: fs.statSync(path.join(clipsmithPortraitDir, id)).mtimeMs };
          }).sort((a, b) => b.modifiedAt - a.modifiedAt)
        : [];
      res.json({ ok: true, portraits });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/clipsmith/job", async (req, res) => {
    try {
      const health = await clipsmithController.checkHealth();
      if (!health.running) {
        clipsmithController.start();
        for (let i = 0; i < 6; i++) {
          await new Promise(r => setTimeout(r, 500));
          const h = await clipsmithController.checkHealth();
          if (h.running) break;
        }
      }

      const response = await fetch(`${clipsmithController.url}/api/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(req.body)
      });
      const data = await response.json();
      res.status(response.status).json(data);
    } catch (err) {
      res.status(502).json({ ok: false, error: `Clipsmith engine error: ${err.message}.` });
    }
  });

  app.get("/api/clipsmith/job/:id", async (req, res) => {
    try {
      const response = await fetch(`${clipsmithController.url}/api/jobs/${req.params.id}`);
      const data = await response.json();
      res.status(response.status).json(data);
    } catch (err) {
      res.status(502).json({ ok: false, error: err.message });
    }
  });

  app.delete("/api/clipsmith/job/:id", async (req, res) => {
    return res.status(409).json({ ok: false, error: "Job deletion is disabled to protect existing video data." });
    try {
      const response = await fetch(`${clipsmithController.url}/api/jobs/${req.params.id}`, { method: "DELETE" });
      const data = await response.json();
      res.status(response.status).json(data);
    } catch (err) {
      res.status(502).json({ ok: false, error: err.message });
    }
  });

  // ==========================================
  // 6. AUDIT LOGS
  // ==========================================
  app.get("/api/logs", (req, res) => {
    const limit = parseInt(req.query.limit, 10) || 100;
    const category = req.query.category || null;
    res.json({ ok: true, logs: db.getLogs(limit, category) });
  });

  // ==========================================
  // 7. PLATFORM DAEMON ROUTES (YouTube OAuth, Facebook OAuth, TikTok, Instagram)
  // ==========================================
  // TikTok
  app.get("/api/status", async (req, res) => {
    const daemons = await getActiveDaemons();
    const status = await daemons.tiktok.getStatus();
    res.json(status);
  });

  app.post("/api/start", async (req, res) => {
    const daemons = await getActiveDaemons();
    res.json(daemons.tiktok.start());
  });

  app.post("/api/stop", async (req, res) => {
    const daemons = await getActiveDaemons();
    res.json(daemons.tiktok.stop());
  });

  app.post("/api/run-once", async (req, res) => {
    const active = await getActiveAccount();
    await queueRunner.processDuePosts({ accountId: active.id, platform: "tiktok" });
    res.json({ ok: true });
  });

  // Facebook Pages Daemon
  app.get("/api/facebook/status", async (req, res) => {
    const daemons = await getActiveDaemons();
    res.json(await daemons.facebook.getStatus());
  });

  app.post("/api/facebook/start", async (req, res) => {
    const daemons = await getActiveDaemons();
    res.json(daemons.facebook.start());
  });

  app.post("/api/facebook/stop", async (req, res) => {
    const daemons = await getActiveDaemons();
    res.json(daemons.facebook.stop());
  });

  app.post("/api/facebook/run-once", async (req, res) => {
    const daemons = await getActiveDaemons();
    res.json(await daemons.facebook.runOnce("dashboard"));
  });

  // YouTube Studio browser scheduling controls
  app.get("/api/youtube/status", async (req, res) => {
    const daemons = await getActiveDaemons();
    res.json(await daemons.youtube.getStatus());
  });

  app.post("/api/youtube/start", async (req, res) => {
    const daemons = await getActiveDaemons();
    res.json(daemons.youtube.start());
  });

  app.post("/api/youtube/stop", async (req, res) => {
    const daemons = await getActiveDaemons();
    res.json(daemons.youtube.stop());
  });

  app.post("/api/youtube/run-once", async (req, res) => {
    const daemons = await getActiveDaemons();
    res.json(await daemons.youtube.runOnce("dashboard"));
  });

  for (const [platform, browser] of [["youtube", youtubeBrowser], ["facebook", facebookBrowser],
    ["tiktok", { ...tiktokBrowser, startLoginSession: tiktokBrowser.startDashboardLoginSession }],
    ["instagram", facebookBrowser]]) {
    app.post("/api/browser-session/" + platform + "/open", async (req, res) => {
      try { res.json(await browser.startLoginSession()); }
      catch (error) { res.status(400).json({ ok: false, error: error.message }); }
    });
    app.get("/api/browser-session/" + platform + "/status", async (req, res) => {
      try { res.json(await browser.getLoginSessionStatus()); }
      catch (error) { res.status(400).json({ ok: false, error: error.message }); }
    });
    app.post("/api/browser-session/" + platform + "/close", async (req, res) => {
      try { res.json(await browser.closeLoginSession()); }
      catch (error) { res.status(400).json({ ok: false, error: error.message }); }
    });
  }

  // Instagram
  app.get("/api/instagram/status", async (req, res) => {
    const daemons = await getActiveDaemons();
    res.json(await daemons.instagram.getStatus());
  });

  app.post("/api/instagram/start", async (req, res) => {
    const daemons = await getActiveDaemons();
    res.json(daemons.instagram.start());
  });

  app.post("/api/instagram/stop", async (req, res) => {
    const daemons = await getActiveDaemons();
    res.json(daemons.instagram.stop());
  });

  app.post("/api/instagram/run-once", async (req, res) => {
    const daemons = await getActiveDaemons();
    res.json(await daemons.instagram.runOnce("dashboard"));
  });

  app.post("/api/instagram/login", async (req, res) => {
    try {
      res.json(await startInstagramLoginSession());
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message });
    }
  });

  app.get("/api/instagram/login/status", async (req, res) => {
    res.json(await getInstagramLoginSessionStatus());
  });

  app.post("/api/instagram/login/close", async (req, res) => {
    try {
      res.json(await closeInstagramLoginSession());
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message });
    }
  });

  // Account endpoints
  app.get("/api/accounts", async (req, res) => {
    const state = await getState();
    const active = await getActiveAccount();
    res.json({ ...state, activeAccount: active });
  });

  app.post("/api/accounts/add", async (req, res) => {
    try {
      const account = await addAccount(req.body?.name);
      if (!db.getAccounts().some(a => a.id === account.id)) {
        db.data.accounts.push({ id: account.id, name: account.name, createdAt: new Date().toISOString() });
        db.save();
      }
      await getDaemons(account.id);
      const state = await getState();
      res.json({ ok: true, account, state });
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/accounts/select", async (req, res) => {
    try {
      const account = await selectAccount(req.body?.accountId);
      db.setActiveAccountId(account.id);
      const state = await getState();
      res.json({ ok: true, account, state });
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message });
    }
  });

  // Uniquifier
  app.get("/api/uniquifier/status", (req, res) => {
    res.json(uniquifier.getStatus());
  });

  app.post("/api/uniquifier/start", async (req, res) => {
    res.json(await uniquifier.startBatch(req.body || {}));
  });

  app.post("/api/uniquifier/stop", (req, res) => {
    res.json(uniquifier.stopBatch());
  });

  // Setup Health
  app.get("/api/setup-health", async (req, res) => {
    try {
      const health = await buildSetupHealth();
      res.json(health);
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/setup/open-folder", async (req, res) => {
    try {
      const { folderKey, accountId } = req.body || {};
      const targetPath = await getAllowedSetupFolderPath(folderKey, accountId);
      await openFolder(targetPath);
      res.json({ ok: true, path: targetPath });
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message });
    }
  });

  // Settings (Safe read + DPAPI-encrypted + .env write)
  app.get("/api/settings/safe", (req, res) => {
    const readVal = (k) => (process.env[k] || "").trim() || db.getAppCredential(k) || "";
    res.json({
      ok: true,
      oauth: getSafeOAuthConfigSummary(),
      scheduleConfig: db.getScheduleConfig(),
      envStatus: {
        YOUTUBE_CLIENT_ID: readVal("YOUTUBE_CLIENT_ID"),
        YOUTUBE_REDIRECT_URI: readVal("YOUTUBE_REDIRECT_URI"),
        META_APP_ID: readVal("META_APP_ID"),
        FACEBOOK_REDIRECT_URI: readVal("FACEBOOK_REDIRECT_URI"),
        TIKTOK_CLIENT_KEY: readVal("TIKTOK_CLIENT_KEY"),
        TIKTOK_REDIRECT_URI: readVal("TIKTOK_REDIRECT_URI")
      }
    });
  });

  app.post("/api/settings/save", async (req, res) => {
    try {
      const { payload } = req.body || {};
      if (!payload || typeof payload !== "object") {
        return res.status(400).json({ ok: false, error: "Invalid payload." });
      }

      const filtered = {};
      for (const [key, value] of Object.entries(payload)) {
        const envKey = key.toUpperCase();
        if (!SETTINGS_ENV_KEYS.has(envKey)) continue;
        if (SECRET_ENV_KEYS.has(envKey) && (!value || String(value).trim() === "")) continue;
        filtered[envKey] = String(value ?? "").trim();
        process.env[envKey] = filtered[envKey];
      }

      // 1. Persist in DPAPI-encrypted database store (works immediately even if .env is read-only)
      db.setAppCredentials(filtered);

      // 2. Also sync to .env cleanly
      const envPath = path.resolve(config.projectRoot, ".env");
      let envContent = "";
      try {
        envContent = await fsp.readFile(envPath, "utf-8");
      } catch (_) {}

      const lines = envContent ? envContent.replace(/\r\n/g, "\n").split("\n") : [];
      for (const [envKey, val] of Object.entries(filtered)) {
        const serializedValue = serializeEnvValue(val);
        let found = false;
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].trim().startsWith(`${envKey}=`)) {
            lines[i] = `${envKey}=${serializedValue}`;
            found = true;
            break;
          }
        }
        if (!found) {
          lines.push(`${envKey}=${serializedValue}`);
        }
      }

      await fsp.writeFile(envPath, lines.join("\n").replace(/\n{3,}/g, "\n\n"));
      syncAuxiliaryOAuthListeners(app);
      res.json({ ok: true, oauth: getSafeOAuthConfigSummary() });
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message });
    }
  });

  return app;
}

const auxiliaryOAuthServers = new Map();

function ensureAuxiliaryOAuthPort(redirectUri, app) {
  if (!redirectUri) return;
  try {
    const parsed = new URL(redirectUri);
    const host = parsed.hostname.toLowerCase();
    if (!["localhost", "127.0.0.1", "::1"].includes(host)) return;
    const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    if (!port || port === config.dashboardPort || auxiliaryOAuthServers.has(port)) return;

    const srv = app.listen(port, "127.0.0.1", () => {
      console.log(`AutoSocial OAuth auxiliary callback listener active on http://127.0.0.1:${port}`);
    });
    srv.on("error", (err) => {
      console.warn(`[AutoSocial] Auxiliary OAuth port ${port} skipped: ${err.message}`);
      auxiliaryOAuthServers.delete(port);
    });
    auxiliaryOAuthServers.set(port, srv);

    // Also bind ::1 for Windows localhost IPv6 resolution if needed
    const v6Key = `${port}:v6`;
    if (!auxiliaryOAuthServers.has(v6Key)) {
      const srv6 = app.listen(port, "::1", () => {});
      srv6.on("error", () => { auxiliaryOAuthServers.delete(v6Key); });
      auxiliaryOAuthServers.set(v6Key, srv6);
    }
  } catch (_) {}
}

function syncAuxiliaryOAuthListeners(app) {
  const keys = ["YOUTUBE_REDIRECT_URI", "FACEBOOK_REDIRECT_URI", "INSTAGRAM_REDIRECT_URI", "TIKTOK_REDIRECT_URI"];
  for (const k of keys) {
    const uri = (process.env[k] || "").trim() || db.getAppCredential(k);
    if (uri) ensureAuxiliaryOAuthPort(uri, app);
  }
}

async function startDashboardServer() {
  ensureDashboardBindAllowed();
  const app = await createServer();
  return new Promise((resolve, reject) => {
    const server = app.listen(config.dashboardPort, config.dashboardHost, () => {
      console.log(`AutoSocial Studio running at http://${config.dashboardHost}:${config.dashboardPort}`);
      // Only one process can own the dashboard port. Background workers must
      // start after that bind succeeds, or a duplicate process can upload too.
      queueRunner.start(30000);
      startMetadataPolling();
      clipsmithController.start();
      clipsmithBridge.start();
      syncAuxiliaryOAuthListeners(app);
      if (config.dashboardHost === "127.0.0.1") {
        const v6Srv = app.listen(config.dashboardPort, "::1", () => {});
        v6Srv.on("error", () => {});
      }
      resolve(server);
    });
    server.on("error", reject);
  });
}

process.on("unhandledRejection", (err) => {
  console.error("[AutoSocial Server] Unhandled rejection:", err?.message || err);
});
process.on("uncaughtException", (err) => {
  console.error("[AutoSocial Server] Uncaught exception:", err?.message || err);
});

if (require.main === module) {
  startDashboardServer().catch((error) => {
    console.error("Failed to start AutoSocial dashboard server:", error);
    process.exit(1);
  });
}

module.exports = {
  createServer,
  startDashboardServer,
};
