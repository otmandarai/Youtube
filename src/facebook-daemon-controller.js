const { db } = require("./database");
const { queueRunner } = require("./queue-runner");
const { oauthManager } = require("./oauth");
const { DEFAULT_SLOTS } = require("./scheduler");

function nowIso() {
  return new Date().toISOString();
}

/**
 * Facebook Pages Native Schedule Controller (Meta Graph API v21.0 — Videos & Reels).
 */
class FacebookDaemonController {
  constructor(options = {}) {
    this.accountId = options.accountId || "default";
    this.interval = null;
    this.isPosting = false;
    this.lastRunAt = null;
    this.lastResult = null;
    this.logs = [];
    this.schedulePlan = { type: "native-cloud", slots: DEFAULT_SLOTS, timezone: "Africa/Casablanca" };
  }

  log(message, level = "info") {
    const entry = { at: nowIso(), level, message };
    this.logs.unshift(entry);
    this.logs = this.logs.slice(0, 50);
    db.log(level, "facebook", `[${this.accountId}] ${message}`);
  }

  async runOnce(source = "manual") {
    if (this.isPosting) {
      return { ok: false, skipped: true, reason: "Facebook sync/upload already in progress." };
    }

    this.isPosting = true;
    this.lastRunAt = nowIso();
    this.log(`Facebook native schedule sync triggered by ${source}.`);

    try {
      await queueRunner.processPendingNativeSchedules({ accountId: this.accountId, platform: "facebook" });
      await queueRunner.processDuePosts({ accountId: this.accountId, platform: "facebook" });
      const result = { ok: true };
      this.lastResult = result;
      return result;
    } catch (error) {
      const failedResult = { ok: false, error: error.message || "Facebook API sync failed" };
      this.lastResult = failedResult;
      this.log(`Facebook sync error: ${failedResult.error}`, "error");
      return failedResult;
    } finally {
      this.isPosting = false;
    }
  }

  start() {
    if (this.interval) {
      return { ok: true, alreadyRunning: true };
    }
    this.interval = setInterval(() => {
      this.runOnce("native-sync");
    }, 60000);
    this.log("Facebook Pages native schedule monitor started (Meta Graph API).");
    return { ok: true, alreadyRunning: false };
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    this.log("Facebook Pages native schedule monitor stopped.");
    return { ok: true };
  }

  async getStatus() {
    const oauthStatus = await oauthManager.getStatus(this.accountId, "facebook");
    const queue = db.getQueue({ accountId: this.accountId, platform: "facebook" });
    return {
      running: Boolean(this.interval),
      mode: "oauth-native-schedule",
      accountId: this.accountId,
      connected: oauthStatus.connected,
      page: oauthStatus.profile || null,
      isPosting: this.isPosting,
      lastRunAt: this.lastRunAt,
      lastResult: this.lastResult,
      schedulePlan: this.schedulePlan,
      counts: {
        pending: queue.filter(q => q.status === "Pending").length,
        uploading: queue.filter(q => q.status === "Uploading").length,
        uploaded: queue.filter(q => q.status === "Uploaded").length,
        scheduled: queue.filter(q => q.status === "Scheduled").length,
        published: queue.filter(q => q.status === "Published").length,
        failed: queue.filter(q => q.status === "Failed").length
      },
      logs: this.logs
    };
  }
}

module.exports = { FacebookDaemonController };
