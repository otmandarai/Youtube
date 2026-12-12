const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  protectOAuthRecord,
  unprotectOAuthRecord,
  encryptSecret,
  decryptSecret,
  isEncrypted
} = require("./secure-storage");

const DEFAULT_DB_DIR = path.resolve(__dirname, "..", "database");
const DEFAULT_DB_FILE = path.join(DEFAULT_DB_DIR, "autosocial-db.json");

const DEFAULT_SLOTS = ["09:00", "13:00", "17:00", "21:00"];
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const DEFAULT_WEEKLY_SCHEDULE = Object.fromEntries(
  WEEKDAYS.map(day => [day, [...DEFAULT_SLOTS]])
);
const QUEUE_STATES = ["Pending", "Uploading", "Uploaded", "Scheduled", "Published", "Failed"];

function createInitialData() {
  return {
    accounts: [
      { id: "default", name: "Default Account", createdAt: new Date().toISOString() }
    ],
    activeAccountId: "default",
    scheduleConfig: {
      timezone: "Africa/Casablanca",
      slots: [...DEFAULT_SLOTS],
      weeklySchedule: JSON.parse(JSON.stringify(DEFAULT_WEEKLY_SCHEDULE)),
      dailyLimitPerPlatform: 4,
      scheduleHorizonDays: 30,
      isPaused: false,
      autoNativeSchedule: true,
      platforms: ["youtube", "facebook", "tiktok"]
    },
    oauth: {},
    appCredentials: {},
    platformState: {},
    nextVideoSeq: 1,
    videos: [],
    queue: [],
    clipsmithImports: {},
    auditLogs: []
  };
}

class Database {
  constructor(dbFilePath = null) {
    this.dbFile = dbFilePath || process.env.AUTOSOCIAL_DB_FILE || DEFAULT_DB_FILE;
    this.dbDir = path.dirname(this.dbFile);
    this.dbBackup = `${this.dbFile}.bak`;
    this.data = null;
    this.init();
  }

  init() {
    if (!fs.existsSync(this.dbDir)) {
      fs.mkdirSync(this.dbDir, { recursive: true });
    }

    if (fs.existsSync(this.dbFile)) {
      try {
        const raw = fs.readFileSync(this.dbFile, "utf-8");
        this.data = JSON.parse(raw);
      } catch (err) {
        console.error("[Database] Corrupt database file, checking backup...", err.message);
        if (fs.existsSync(this.dbBackup)) {
          const bakRaw = fs.readFileSync(this.dbBackup, "utf-8");
          this.data = JSON.parse(bakRaw);
        } else {
          this.data = createInitialData();
        }
      }
    } else {
      this.data = createInitialData();
      this.save();
    }

    const defaults = createInitialData();
    if (!this.data.accounts) this.data.accounts = defaults.accounts;
    if (!this.data.activeAccountId) this.data.activeAccountId = "default";
    if (!this.data.scheduleConfig) {
      this.data.scheduleConfig = defaults.scheduleConfig;
    } else {
      if (!this.data.scheduleConfig.scheduleHorizonDays) {
        this.data.scheduleConfig.scheduleHorizonDays = 30;
      }
      if (!this.data.scheduleConfig.slots || !this.data.scheduleConfig.slots.length) {
        this.data.scheduleConfig.slots = [...DEFAULT_SLOTS];
      }
      if (!this.data.scheduleConfig.weeklySchedule) {
        this.data.scheduleConfig.weeklySchedule = JSON.parse(JSON.stringify(DEFAULT_WEEKLY_SCHEDULE));
      }
    }
    if (!this.data.oauth) this.data.oauth = {};
    if (!this.data.appCredentials) this.data.appCredentials = {};
    if (!this.data.platformState) this.data.platformState = {};
    if (!this.data.videos) this.data.videos = [];
    if (!this.data.queue) this.data.queue = [];
    if (!this.data.clipsmithImports) this.data.clipsmithImports = {};
    if (!this.data.auditLogs) this.data.auditLogs = [];

    let migrated = false;

    // Ensure monotonic sequenceNumber & importedAt on existing videos (oldest first)
    let maxSeq = Number(this.data.nextVideoSeq || 1) - 1;
    for (const v of this.data.videos) {
      if (typeof v.sequenceNumber === "number" && v.sequenceNumber > maxSeq) {
        maxSeq = v.sequenceNumber;
      }
    }
    const missingSeq = this.data.videos
      .filter(v => typeof v.sequenceNumber !== "number")
      .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));

    for (const v of missingSeq) {
      maxSeq += 1;
      v.sequenceNumber = maxSeq;
      if (!v.importedAt) v.importedAt = v.createdAt || new Date().toISOString();
      migrated = true;
    }
    if (typeof this.data.nextVideoSeq !== "number" || this.data.nextVideoSeq <= maxSeq) {
      this.data.nextVideoSeq = maxSeq + 1;
      migrated = true;
    }

    // Migrate any plaintext OAuth records to DPAPI-encrypted storage
    for (const [key, record] of Object.entries(this.data.oauth)) {
      if (record && record.accessToken && !isEncrypted(record.accessToken)) {
        this.data.oauth[key] = protectOAuthRecord(record);
        migrated = true;
      }
    }

    if (migrated) {
      this.save();
    }
  }

  save() {
    try {
      const serialized = JSON.stringify(this.data, null, 2);
      if (fs.existsSync(this.dbFile)) {
        try {
          fs.copyFileSync(this.dbFile, this.dbBackup);
        } catch (_) {}
      }
      fs.writeFileSync(this.dbFile, serialized, "utf-8");
    } catch (err) {
      if (err.code === "EBUSY" || err.code === "EPERM") {
        setTimeout(() => {
          try {
            const serialized = JSON.stringify(this.data, null, 2);
            fs.writeFileSync(this.dbFile, serialized, "utf-8");
          } catch (_) {}
        }, 50);
      } else {
        console.error("[Database] Error writing database:", err);
      }
    }
  }

  // ---------- Log & Audit ----------
  log(level, category, message, details = null) {
    const entry = {
      id: "log_" + crypto.randomUUID().slice(0, 8),
      timestamp: new Date().toISOString(),
      level,
      category,
      message,
      details
    };
    this.data.auditLogs.unshift(entry);
    if (this.data.auditLogs.length > 500) {
      this.data.auditLogs = this.data.auditLogs.slice(0, 500);
    }
    this.save();
    return entry;
  }

  getLogs(limit = 100, category = null) {
    let logs = this.data.auditLogs;
    if (category) {
      logs = logs.filter(l => l.category === category);
    }
    return logs.slice(0, limit);
  }

  // ---------- Accounts ----------
  getAccounts() {
    return this.data.accounts;
  }

  getActiveAccountId() {
    return this.data.activeAccountId || "default";
  }

  setActiveAccountId(id) {
    const exists = this.data.accounts.some(a => a.id === id);
    if (exists) {
      this.data.activeAccountId = id;
      this.save();
      this.log("info", "account", `Active account changed to ${id}`);
      return true;
    }
    return false;
  }

  addAccount(name) {
    const cleanName = String(name || "").trim().slice(0, 50);
    if (!cleanName) throw new Error("Account name cannot be empty");
    const id = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "account";
    let uniqueId = id;
    let idx = 2;
    while (this.data.accounts.some(a => a.id === uniqueId)) {
      uniqueId = `${id}-${idx++}`;
    }
    const newAccount = {
      id: uniqueId,
      name: cleanName,
      createdAt: new Date().toISOString()
    };
    this.data.accounts.push(newAccount);
    this.save();
    this.log("info", "account", `Created account: ${cleanName} (${uniqueId})`);
    return newAccount;
  }

  // ---------- OAuth Tokens (Encrypted via Windows DPAPI) ----------
  getOAuthRecord(accountId, platform) {
    const key = `${accountId}:${platform.toLowerCase()}`;
    const raw = this.data.oauth[key];
    if (!raw) return null;
    return unprotectOAuthRecord(raw);
  }

  getRawOAuthRecord(accountId, platform) {
    const key = `${accountId}:${platform.toLowerCase()}`;
    return this.data.oauth[key] || null;
  }

  getAllOAuthForAccount(accountId) {
    const prefix = `${accountId}:`;
    const result = {};
    for (const [key, value] of Object.entries(this.data.oauth)) {
      if (key.startsWith(prefix)) {
        const platform = key.split(":")[1];
        result[platform] = unprotectOAuthRecord(value);
      }
    }
    return result;
  }

  saveOAuthRecord(accountId, platform, record) {
    const key = `${accountId}:${platform.toLowerCase()}`;
    const toStore = protectOAuthRecord({
      accountId,
      platform: platform.toLowerCase(),
      ...record,
      updatedAt: new Date().toISOString()
    });
    this.data.oauth[key] = toStore;
    this.save();
    this.log("info", "oauth", `Saved DPAPI-encrypted OAuth credentials for ${platform} on account ${accountId}`);
    return unprotectOAuthRecord(toStore);
  }

  deleteOAuthRecord(accountId, platform) {
    const key = `${accountId}:${platform.toLowerCase()}`;
    if (this.data.oauth[key]) {
      delete this.data.oauth[key];
      this.save();
      this.log("warn", "oauth", `Removed OAuth record for ${platform} on account ${accountId}`);
      return true;
    }
    return false;
  }

  // ---------- App OAuth Credentials (DPAPI Encrypted Secrets) ----------
  getAppCredential(envKey) {
    const raw = this.data.appCredentials?.[envKey];
    if (raw === undefined || raw === null || raw === "") return "";
    return decryptSecret(raw);
  }

  setAppCredentials(updates = {}) {
    if (!this.data.appCredentials) this.data.appCredentials = {};
    const secretKeys = new Set(["YOUTUBE_CLIENT_SECRET", "META_APP_SECRET", "TIKTOK_CLIENT_SECRET"]);
    for (const [k, v] of Object.entries(updates)) {
      const key = String(k).toUpperCase();
      const val = String(v ?? "").trim();
      if (secretKeys.has(key)) {
        if (!val) continue; // Keep existing secret if blank
        this.data.appCredentials[key] = encryptSecret(val);
      } else {
        this.data.appCredentials[key] = val;
      }
    }
    this.save();
    this.log("info", "oauth", "Saved OAuth application settings (DPAPI encrypted secrets)");
    return true;
  }

  // ---------- Video Library (FIFO Sequence Tracking) ----------
  getVideos(options = {}) {
    const list = [...this.data.videos];
    if (options.order === "fifo") {
      return list.sort((a, b) => (a.sequenceNumber || 0) - (b.sequenceNumber || 0));
    }
    // Default newest-first for UI display, or caller can choose fifo
    return list.sort((a, b) => (b.sequenceNumber || 0) - (a.sequenceNumber || 0));
  }

  getVideoById(id) {
    return this.data.videos.find(v => v.id === id) || null;
  }

  getVideoByHash(hash) {
    return this.data.videos.find(v => v.hash === hash) || null;
  }

  addVideo(video) {
    const seq = this.data.nextVideoSeq || 1;
    this.data.nextVideoSeq = seq + 1;
    const now = new Date().toISOString();

    const newVideo = {
      id: video.id || ("vid_" + crypto.randomUUID().slice(0, 10)),
      sequenceNumber: seq,
      importedAt: video.importedAt || now,
      title: video.title || "Untitled Video",
      hook: video.hook || "",
      description: video.description || "",
      hashtags: Array.isArray(video.hashtags) ? video.hashtags : [],
      filePath: video.filePath,
      duration: video.duration || 0,
      viralScore: typeof video.viralScore === "number" ? video.viralScore : null,
      source: video.source || "manual",
      sourceJobId: video.sourceJobId || null,
      sourceClipIndex: typeof video.sourceClipIndex === "number" ? video.sourceClipIndex : null,
      hash: video.hash || "",
      archiveStatus: "Archived",
      archivedAt: now,
      createdAt: now,
      postedHistory: []
    };
    this.data.videos.push(newVideo);
    this.save();
    this.log("info", "library", `Added video #${seq} to library: "${newVideo.title}" (${newVideo.id})`);
    return newVideo;
  }

  updateVideo(id, updates) {
    const idx = this.data.videos.findIndex(v => v.id === id);
    if (idx === -1) return null;
    this.data.videos[idx] = { ...this.data.videos[idx], ...updates, updatedAt: new Date().toISOString() };
    this.save();
    return this.data.videos[idx];
  }

  deleteVideo(id) {
    const idx = this.data.videos.findIndex(v => v.id === id);
    if (idx === -1) return false;
    const [removed] = this.data.videos.splice(idx, 1);
    // Deleting from the library removes only AutoSocial records. It never
    // calls a platform API or removes an already scheduled/published post.
    this.data.queue = this.data.queue.filter(q => q.videoId !== id);
    this.save();
    this.log("warn", "library", `Deleted video: "${removed.title}" (${id})`);
    return true;
  }

  recordVideoPost(videoId, accountId, platform, postUrl = null, platformPostId = null) {
    const video = this.getVideoById(videoId);
    if (!video) return;
    if (!video.postedHistory) video.postedHistory = [];
    const exists = video.postedHistory.some(
      h => h.accountId === accountId && h.platform === platform && h.platformPostId === platformPostId
    );
    if (!exists) {
      video.postedHistory.push({
        accountId,
        platform,
        postedAt: new Date().toISOString(),
        postUrl,
        platformPostId
      });
      this.save();
    }
  }

  hasBeenPosted(videoId, accountId, platform) {
    const video = this.getVideoById(videoId);
    if (!video || !video.postedHistory) return false;
    return video.postedHistory.some(h => h.accountId === accountId && h.platform === platform);
  }

  // ---------- Clipsmith Bridge Tracking ----------
  getClipsmithImport(key) {
    return this.data.clipsmithImports[key] || null;
  }

  getAllClipsmithImports() {
    return this.data.clipsmithImports || {};
  }

  recordClipsmithImport(key, info) {
    this.data.clipsmithImports[key] = {
      ...info,
      recordedAt: new Date().toISOString()
    };
    this.save();
    return this.data.clipsmithImports[key];
  }

  // ---------- Queue & Scheduling ----------
  getQueue(filter = {}) {
    let result = [...this.data.queue];
    if (filter.accountId) {
      result = result.filter(q => q.accountId === filter.accountId);
    }
    if (filter.platform) {
      result = result.filter(q => q.platform === filter.platform);
    }
    if (filter.status) {
      result = result.filter(q => q.status === filter.status);
    }
    if (typeof filter.archived === "boolean") {
      result = result.filter(q => Boolean(q.archived) === filter.archived);
    }
    // Sort by slotTime ascending, tie-breaking by FIFO sequenceNumber
    return result.sort((a, b) => {
      const timeDiff = new Date(a.slotTime) - new Date(b.slotTime);
      if (timeDiff !== 0) return timeDiff;
      return (a.sequenceNumber || 0) - (b.sequenceNumber || 0);
    });
  }

  getQueueItemById(id) {
    return this.data.queue.find(q => q.id === id) || null;
  }

  addToQueue(item) {
    const video = this.getVideoById(item.videoId);
    const seq = typeof item.sequenceNumber === "number"
      ? item.sequenceNumber
      : (video ? video.sequenceNumber : 0);

    const status = QUEUE_STATES.includes(item.status) ? item.status : "Pending";
    const newItem = {
      id: "q_" + crypto.randomUUID().slice(0, 10),
      videoId: item.videoId,
      sequenceNumber: seq,
      accountId: item.accountId || this.getActiveAccountId(),
      platform: item.platform,
      contentType: item.contentType || (item.platform === "facebook" ? "reel" : "video"),
      scheduleMode: item.scheduleMode || "auto", // "auto" | "manual"
      slotTime: item.slotTime, // ISO string
      slotDate: item.slotDate, // YYYY-MM-DD
      slotIndex: typeof item.slotIndex === "number" ? item.slotIndex : null, // index in the configured day, or null for a custom hour
      status,
      nativeScheduled: Boolean(item.nativeScheduled),
      acceptedPublishAt: item.acceptedPublishAt || null,
      platformPostId: item.platformPostId || null,
      platformUrl: item.platformUrl || null,
      thumbnailStatus: item.thumbnailStatus || null,
      lastConfirmedPlatformState: item.lastConfirmedPlatformState || null,
      lastCheckedAt: item.lastCheckedAt || null,
      archived: Boolean(item.archived),
      archivedAt: item.archivedAt || null,
      attempts: item.attempts || 0,
      maxAttempts: item.maxAttempts || 3,
      lastAttemptAt: null,
      nextRetryAt: null,
      failureKind: item.failureKind || null,
      pausedByDailyLimit: Boolean(item.pausedByDailyLimit),
      lastError: null,
      customCaption: item.customCaption || null,
      createdAt: new Date().toISOString(),
      history: [
        {
          timestamp: new Date().toISOString(),
          event: "Queued",
          message: `Queued (${item.scheduleMode || "auto"}) for ${item.slotTime} (${item.platform})`
        }
      ]
    };

    this.data.queue.push(newItem);
    this.save();
    this.log("info", "queue", `Queued video #${seq} (${newItem.videoId}) for ${newItem.platform} at ${newItem.slotTime}`);
    return newItem;
  }

  updateQueueItem(id, updates) {
    const idx = this.data.queue.findIndex(q => q.id === id);
    if (idx === -1) return null;
    const cur = this.data.queue[idx];

    if (updates.status && !QUEUE_STATES.includes(updates.status)) {
      throw new Error(`Invalid queue status "${updates.status}". Allowed: ${QUEUE_STATES.join(", ")}`);
    }

    if (updates.status && updates.status !== cur.status) {
      if (!cur.history) cur.history = [];
      cur.history.push({
        timestamp: new Date().toISOString(),
        event: "StatusChange",
        message: `Status changed from ${cur.status} to ${updates.status}` + (updates.lastError ? `: ${updates.lastError}` : "")
      });
    }

    this.data.queue[idx] = { ...cur, ...updates, updatedAt: new Date().toISOString() };
    this.save();
    return this.data.queue[idx];
  }

  deleteQueueItem(id) {
    const idx = this.data.queue.findIndex(q => q.id === id);
    if (idx === -1) return false;
    const [removed] = this.data.queue.splice(idx, 1);
    this.save();
    this.log("info", "queue", `Removed queue item ${id} for video ${removed.videoId}`);
    return true;
  }

  // ---------- Schedule Config ----------
  getScheduleConfig() {
    return this.data.scheduleConfig;
  }

  updateScheduleConfig(updates) {
    this.data.scheduleConfig = { ...this.data.scheduleConfig, ...updates };
    this.save();
    this.log("info", "scheduler", "Schedule configuration updated", updates);
    return this.data.scheduleConfig;
  }

  /**
   * Clear all videos, queue items, and Clipsmith import tracking while preserving
   * accounts, OAuth tokens, app credentials, and schedule configuration.
   */
  clearAllContent() {
    const prevVideos = this.data.videos.length;
    const prevQueue = this.data.queue.length;
    this.data.videos = [];
    this.data.queue = [];
    this.data.clipsmithImports = {};
    this.data.platformState = {};
    this.data.nextVideoSeq = 1;
    this.save();
    this.log("warn", "library", `Cleared all content (${prevVideos} videos, ${prevQueue} queue items)`);
    return { clearedVideos: prevVideos, clearedQueue: prevQueue };
  }

  // ---------- Per-Platform State & Daily Limit Pause ----------
  getPlatformState(accountId, platform) {
    const key = `${accountId}:${String(platform || "").toLowerCase()}`;
    return this.data.platformState?.[key] || {
      accountId,
      platform: String(platform || "").toLowerCase(),
      pausedUntil: null,
      pauseReason: null,
      blockedQueueItemId: null,
      blockedVideoSeq: null,
      lastScheduledVideoId: null,
      lastScheduledSeq: null,
      lastScheduledAt: null,
      lastError: null,
      updatedAt: null
    };
  }

  setPlatformState(accountId, platform, updates = {}) {
    if (!this.data.platformState) this.data.platformState = {};
    const normPlat = String(platform || "").toLowerCase();
    const key = `${accountId}:${normPlat}`;
    const current = this.getPlatformState(accountId, normPlat);
    this.data.platformState[key] = {
      ...current,
      ...updates,
      accountId,
      platform: normPlat,
      updatedAt: new Date().toISOString()
    };
    this.save();
    return this.data.platformState[key];
  }

  clearPlatformPause(accountId, platform) {
    return this.setPlatformState(accountId, platform, {
      pausedUntil: null,
      pauseReason: null,
      blockedQueueItemId: null,
      blockedVideoSeq: null
    });
  }

  getAllPlatformStates(accountId) {
    const platforms = ["youtube", "facebook", "tiktok", "instagram"];
    const out = {};
    for (const p of platforms) {
      out[p] = this.getPlatformState(accountId, p);
    }
    return out;
  }
}

const db = new Database();

module.exports = { db, Database, DEFAULT_SLOTS, WEEKDAYS, DEFAULT_WEEKLY_SCHEDULE, QUEUE_STATES };
