const fs = require("fs");
const path = require("path");
const { THUMB_DIR } = require("./video-library");
const { db: defaultDb } = require("./database");
const { oauthManager } = require("./oauth");
const { connectionManager } = require("./connection-manager");
const { reconcileExpiredPendingSlots, ensureNativeScheduleLeadTime } = require("./scheduler");
const youtubePostService = require("./youtube-post-service");
const facebookPostService = require("./facebook-post-service");
const tiktokPostService = require("./tiktok-post-service");
const instagramPostService = require("./instagram-browser-schedule-service");

const DAILY_LIMIT_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 hours
const UPLOAD_VERIFICATION_RETRY_MS = 30 * 1000;
const FACEBOOK_SCHEDULE_LIST_RETRY_MS = 10 * 60 * 1000;

function isFacebookSubmittedButUnlisted(item) {
  return item?.platform === "facebook" && item.status === "Uploaded" && !item.platformPostId &&
    /Facebook scheduled the Reel, but its Post details panel did not expose the ID|The Reel did not appear in Facebook's Scheduled posts list/i.test(item.lastError || "");
}
const YOUTUBE_SCHEDULE_ADJUSTMENT_MS = 10 * 60 * 1000;

function isDailyUploadLimitError(platform, msg) {
  const lower = String(msg || "").toLowerCase();
  if (
    lower.includes("uploadlimitexceeded") ||
    lower.includes("exceeded the number of videos") ||
    lower.includes("daily upload limit") ||
    lower.includes("dailylimitexceeded") ||
    lower.includes("upload limit") ||
    lower.includes("quotaexceeded") ||
    lower.includes("publishing limit") ||
    lower.includes("limit reached")
  ) {
    return true;
  }
  if (platform === "facebook" && (
    lower.includes("(#368)") ||
    lower.includes("(#341)") ||
    lower.includes("(#32)") ||
    lower.includes("(#17)") ||
    lower.includes("(#4)") ||
    lower.includes("too many calls")
  )) {
    return true;
  }
  return false;
}

class QueueRunner {
  constructor(options = {}) {
    this.db = options.dbInstance || defaultDb;
    this.youtubeService = options.youtubeService || youtubePostService;
    this.facebookService = options.facebookService || facebookPostService;
    this.tiktokService = options.tiktokService || tiktokPostService;
    this.instagramService = options.instagramService || instagramPostService;
    this.oauth = options.oauthManager || oauthManager;
    this.connMgr = options.connectionManager || connectionManager;
    this.interval = null;
    this.initialTickTimeout = null;
    this.isRunning = false;
    this.isProcessing = false;
    this.inFlightNativeItems = new Set();
    this.inFlightPlatformQueues = new Set();
  }

  start(intervalMs = 30000) {
    if (this.isRunning) return;
    this.isRunning = true;
    this.interval = setInterval(() => this.tick(), intervalMs);
    this.db.log("info", "runner", `FIFO Smart Queue Runner started (monitoring every ${Math.round(intervalMs / 1000)}s)`);
    this.initialTickTimeout = setTimeout(() => {
      this.initialTickTimeout = null;
      if (this.isRunning) this.tick();
    }, 1500);
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    if (this.initialTickTimeout) {
      clearTimeout(this.initialTickTimeout);
      this.initialTickTimeout = null;
    }
    this.isRunning = false;
    this.db.log("info", "runner", "Queue Runner stopped.");
  }

  async tick() {
    if (this.isProcessing) return;
    const config = this.db.getScheduleConfig();
    if (config.isPaused) return;

    this.isProcessing = true;
    try {
      const accounts = this.db.getAccounts();
      const platforms = (config.autoPlatforms || ["youtube", "facebook", "tiktok", "instagram"])
        .filter(platform => ["youtube", "facebook", "tiktok", "instagram"].includes(platform));

      for (const acct of accounts) {
        const results = await Promise.allSettled(
          platforms.map(platform => this.processPlatformQueue(acct.id, platform))
        );
        for (const [index, result] of results.entries()) {
          if (result.status === "rejected") {
            this.db.log("error", "runner", `${platforms[index]} queue failed: ${result.reason?.message || result.reason}`);
          }
        }
      }

      // Scheduling is the only background task. Do not open platform pages
      // after the scheduled time merely to collect publication status.
    } catch (err) {
      this.db.log("error", "runner", `Unexpected error in queue tick: ${err.message}`);
    } finally {
      this.isProcessing = false;
    }
  }

  /**
   * Sort Pending items strictly by FIFO sequenceNumber ascending, then createdAt ascending.
   */
  getPendingFifo(filter = {}) {
    const items = this.db.getQueue({ ...filter, status: "Pending" });
    return items.sort((a, b) => {
      const seqDiff = (a.sequenceNumber || 0) - (b.sequenceNumber || 0);
      if (seqDiff !== 0) return seqDiff;
      return new Date(a.createdAt || a.slotTime) - new Date(b.createdAt || b.slotTime);
    });
  }

  async verifyFacebookScheduledRows(accountId, items, nowMs = Date.now()) {
    if (!items.length || typeof this.facebookService.verifyScheduledReelsByCaption !== "function") return [];
    const requests = items.map(item => ({
      id: item.id,
      captionKey: item.customCaption || this.db.getVideoById(item.videoId)?.title || "",
      publishAt: item.acceptedPublishAt || item.slotTime
    }));
    const results = await this.facebookService.verifyScheduledReelsByCaption({ accountId, items: requests });
    for (const result of results) {
      const item = items.find(candidate => candidate.id === result.id);
      if (!item) continue;
      if (result.found) {
        this.db.updateQueueItem(item.id, {
          status: "Scheduled", nativeScheduled: true,
          acceptedPublishAt: item.acceptedPublishAt || item.slotTime,
          platformPostId: result.reelId || item.platformPostId || null,
          lastConfirmedPlatformState: "scheduled_verified",
          lastCheckedAt: new Date(nowMs).toISOString(), nextRetryAt: null,
          failureKind: null, lastError: null,
          archived: true, archivedAt: item.archivedAt || new Date(nowMs).toISOString()
        });
        this.db.log("info", "runner", `Facebook Scheduled posts confirmed #${item.sequenceNumber} by title and Casablanca time without opening insights.`);
      } else if (item.status === "Uploaded") {
        this.db.updateQueueItem(item.id, {
          lastCheckedAt: new Date(nowMs).toISOString(),
          nextRetryAt: new Date(nowMs + FACEBOOK_SCHEDULE_LIST_RETRY_MS).toISOString()
        });
      }
    }
    return results;
  }

  /**
   * Process a single (accountId, platform) queue independently in strict FIFO order,
   * honoring 24-hour daily upload limit cooldowns without blocking other platforms.
   */
  async processPlatformQueue(accountId, platform, nowMs = Date.now()) {
    const config = this.db.getScheduleConfig();
    if (config.isPaused) {
      return { processed: 0, skipped: true, reason: "scheduler_paused" };
    }
    if (Array.isArray(config.autoPlatforms) && !config.autoPlatforms.includes(platform)) {
      return { processed: 0, skipped: true, reason: "platform_auto_disabled" };
    }
    const lockKey = `${accountId}:${platform}`;
    if (this.inFlightPlatformQueues.has(lockKey)) {
      return { processed: 0, skipped: true, reason: "platform_queue_already_running" };
    }
    this.inFlightPlatformQueues.add(lockKey);
    try {
      return await this._processPlatformQueue(accountId, platform, nowMs);
    } finally {
      this.inFlightPlatformQueues.delete(lockKey);
    }
  }

  async _processPlatformQueue(accountId, platform, nowMs = Date.now()) {
    const config = this.db.getScheduleConfig();
    const pState = this.db.getPlatformState(accountId, platform);
    let resumedFromDailyLimit = false;

    if (pState.pausedUntil) {
      const pausedUntilMs = new Date(pState.pausedUntil).getTime();
      if (!Number.isNaN(pausedUntilMs) && nowMs < pausedUntilMs) {
        // Still inside 24h daily limit cooldown for this platform ONLY
        return { skipped: true, reason: "daily_limit_paused", pausedUntil: pState.pausedUntil };
      }

      // 24h cooldown elapsed — resume from the blocked FIFO head item!
      this.db.clearPlatformPause(accountId, platform);
      resumedFromDailyLimit = true;
      this.db.log("info", "runner", `24h daily upload limit cooldown ended for ${platform} (${accountId}). Resuming FIFO queue.`);
    }

    // Reconcile any expired Pending slots (e.g. after 24h pause or app restart)
    reconcileExpiredPendingSlots({
      accountId,
      platform,
      afterDailyLimitPause: resumedFromDailyLimit,
      nowMs,
      dbInstance: this.db
    });

    let unresolvedNative = ["youtube", "facebook", "tiktok", "instagram"].includes(platform)
      ? this.db.getQueue({ accountId, platform })
          .filter((item) => ["Uploading", "Uploaded"].includes(item.status))
          .sort((a, b) => (a.sequenceNumber || 0) - (b.sequenceNumber || 0))
      : [];

    // Reconcile previously uploaded native videos before deciding whether the
    // FIFO is blocked. A known YouTube Draft can be scheduled in place using
    // its existing ID; unknown uploads remain blocked and are never repeated.
    for (const item of unresolvedNative) {
      if (!["youtube", "facebook"].includes(platform) || item.status !== "Uploaded" || !item.platformPostId) continue;
      if (item.nextRetryAt && nowMs < new Date(item.nextRetryAt).getTime()) continue;
      try {
        const existing = platform === "youtube"
          ? await this.youtubeService.checkVideoPublishedStatus(item.accountId, item.platformPostId)
          : await this.facebookService.checkVideoPublishedStatus(item.accountId, item.platformPostId);
        if (existing?.isPublic) {
          this.db.updateQueueItem(item.id, {
            status: "Published",
            nativeScheduled: true,
            lastConfirmedPlatformState: platform === "youtube" ? "public" : "published",
            lastCheckedAt: new Date(nowMs).toISOString(),
            lastError: null,
            nextRetryAt: null
          });
          this.db.recordVideoPost(item.videoId, item.accountId, platform, existing.permalinkUrl || item.platformUrl, item.platformPostId);
          continue;
        }

        const confirmedTime = platform === "youtube" ? existing?.publishAt : existing?.scheduledPublishTime;
        const requestedMs = new Date(item.slotTime).getTime();
        const confirmedMs = confirmedTime ? new Date(confirmedTime).getTime() : NaN;
        const scheduleDifferenceMs = Math.abs(requestedMs - confirmedMs);
        const timeMatches = Number.isFinite(requestedMs) && Number.isFinite(confirmedMs) && scheduleDifferenceMs <= 120000;
        const adjustedYouTubeTime = platform === "youtube" && existing?.source === "youtube_api" &&
          Number.isFinite(requestedMs) && Number.isFinite(confirmedMs) &&
          scheduleDifferenceMs > 120000 && scheduleDifferenceMs <= YOUTUBE_SCHEDULE_ADJUSTMENT_MS;
        if (existing?.exists && existing?.isScheduled && (timeMatches || adjustedYouTubeTime)) {
          this.db.updateQueueItem(item.id, {
            status: "Scheduled",
            nativeScheduled: true,
            ...(adjustedYouTubeTime ? { requestedSlotTime: item.slotTime, slotTime: confirmedTime } : {}),
            acceptedPublishAt: confirmedTime,
            thumbnailStatus: item.thumbnailStatus || null,
            lastConfirmedPlatformState: adjustedYouTubeTime ? "scheduled_time_adjusted" : "scheduled_verified",
            lastCheckedAt: new Date(nowMs).toISOString(),
            nextRetryAt: null,
            failureKind: null,
            lastError: adjustedYouTubeTime
              ? `YouTube confirmed ${confirmedTime}; requested ${item.slotTime}.`
              : null
          });
          this.db.recordVideoPost(item.videoId, item.accountId, platform, existing.permalinkUrl || item.platformUrl, item.platformPostId);
          if (adjustedYouTubeTime) this.db.log("warn", "runner", `YouTube #${item.sequenceNumber} scheduled at ${confirmedTime} instead of ${item.slotTime}.`);
          continue;
        }

        if (existing?.exists && existing?.isScheduled) {
          this.db.updateQueueItem(item.id, {
            lastConfirmedPlatformState: "scheduled_time_unverified",
            lastCheckedAt: new Date(nowMs).toISOString(),
            nextRetryAt: new Date(nowMs + UPLOAD_VERIFICATION_RETRY_MS).toISOString(),
            lastError: confirmedTime
              ? `Platform schedule time ${confirmedTime} differs from requested ${item.slotTime}; manual review is required.`
              : `Platform shows ${item.platformPostId} as Scheduled, but did not expose its time; manual review is required.`
          });
          continue;
        }

        if (platform === "youtube" && existing?.exists && existing?.isDraft &&
            typeof this.youtubeService.scheduleExistingDraft === "function") {
          const recovered = await this.youtubeService.scheduleExistingDraft({
            accountId: item.accountId,
            videoId: item.platformPostId,
            thumbnailPath: path.join(THUMB_DIR, `${item.videoId}.jpg`),
            publishAt: item.slotTime,
            resolvePublishAt: () => ensureNativeScheduleLeadTime({ itemId: item.id, dbInstance: this.db }).slotTime
          });
          if (recovered?.ok && recovered.scheduled) {
            this.db.updateQueueItem(item.id, {
              status: "Scheduled",
              nativeScheduled: true,
              acceptedPublishAt: recovered.publishAt || item.slotTime,
              thumbnailStatus: recovered.thumbnailSelected ? "selected_in_composer" : item.thumbnailStatus || null,
              lastConfirmedPlatformState: "scheduled_verified",
              lastCheckedAt: new Date(nowMs).toISOString(),
              nextRetryAt: null,
              failureKind: null,
              lastError: null
            });
            this.db.recordVideoPost(item.videoId, item.accountId, platform, recovered.postUrl || item.platformUrl, item.platformPostId);
            this.db.log("info", "runner", `Recovered existing YouTube Draft into a verified schedule: #${item.sequenceNumber}`, {
              queueItemId: item.id,
              platformPostId: item.platformPostId,
              publishAt: recovered.publishAt || item.slotTime
            });
            continue;
          }
          this.db.updateQueueItem(item.id, {
            lastCheckedAt: new Date(nowMs).toISOString(),
            nextRetryAt: new Date(nowMs + UPLOAD_VERIFICATION_RETRY_MS).toISOString(),
            lastError: recovered?.error || `YouTube Draft ${item.platformPostId} could not be scheduled; no duplicate upload was attempted.`
          });
        }
      } catch (error) {
        this.db.updateQueueItem(item.id, {
          lastCheckedAt: new Date(nowMs).toISOString(),
          nextRetryAt: new Date(nowMs + UPLOAD_VERIFICATION_RETRY_MS).toISOString(),
          lastError: `Could not verify existing ${platform} upload ${item.platformPostId}: ${error.message}`
        });
        this.db.log("warn", "runner", `Could not reconcile existing ${platform} upload ${item.platformPostId}: ${error.message}`);
      }
    }
    unresolvedNative = ["youtube", "facebook", "tiktok", "instagram"].includes(platform)
      ? this.db.getQueue({ accountId, platform })
          .filter((item) => ["Uploading", "Uploaded"].includes(item.status))
          .sort((a, b) => (a.sequenceNumber || 0) - (b.sequenceNumber || 0))
      : [];
    const pending = this.getPendingFifo({ accountId, platform });
    if (!pending.length) return { processed: 0 };

    // Completed but unverified Facebook uploads stay quarantined individually.
    // They must not block a different Reel when the user defers their review.
    // An active browser upload still blocks concurrent work.
    const firstUnresolved = platform === "facebook"
      ? unresolvedNative.find(item => item.status === "Uploading")
      : unresolvedNative[0];
    if (firstUnresolved && (firstUnresolved.sequenceNumber || 0) <= (pending[0].sequenceNumber || 0)) {
      this.db.log("warn", "runner", `Holding ${platform} FIFO at #${firstUnresolved.sequenceNumber}; its upload is still active or unconfirmed.`, {
        queueItemId: firstUnresolved.id,
        nextPendingQueueItemId: pending[0].id
      });
      return { processed: 0, skipped: true, reason: "earlier_native_upload_unconfirmed", blockingQueueItemId: firstUnresolved.id };
    }

    // If a specific blockedQueueItemId was stored, ensure it stays at the head
    if (pState.blockedQueueItemId) {
      const idx = pending.findIndex(q => q.id === pState.blockedQueueItemId);
      if (idx > 0) {
        const [head] = pending.splice(idx, 1);
        pending.unshift(head);
      }
    }

    let processed = 0;

    for (const item of pending) {
      if (this.db.getScheduleConfig().isPaused) break;
      if (item.nextRetryAt && nowMs < new Date(item.nextRetryAt).getTime()) {
        // Head item is waiting for transient retry — do NOT skip ahead to newer items!
        break;
      }

      const slotTimeMs = new Date(item.slotTime).getTime();
      const isNativePlatform = ["youtube", "facebook", "tiktok", "instagram"].includes(platform);

      if (isNativePlatform) {
        // These platforms are scheduled through their browser UIs.
        // Never fall through to the immediate publish path for a near/past slot.
        const minimumLeadMs = 30 * 60 * 1000;
        if (!config.autoNativeSchedule || slotTimeMs <= nowMs + minimumLeadMs) break;
        if (platform === "tiktok" && slotTimeMs > nowMs + 10 * 24 * 60 * 60 * 1000) break;
        const service = platform === "youtube" ? this.youtubeService :
          platform === "facebook" ? this.facebookService :
            platform === "tiktok" ? this.tiktokService : this.instagramService;
        const session = await service.getLoginSessionStatus({ accountId });
        if (!session?.saved && !session?.open) break;
        const res = await this.attemptNativeSchedule(item, nowMs);
        processed++;
        // Advance one browser upload per tick on these platforms.
        if (["tiktok", "instagram"].includes(platform)) break;
        // Once a browser upload has started but its platform schedule is not
        // confirmed, hold FIFO at that item. Do not create additional unscheduled
        // drafts while the first Reel still needs verification or recovery.
        if (!res.ok && (res.failureKind === "daily_limit" || res.failureKind === "transient" ||
            res.failureKind === "verification_pending" || res.uploaded || res.status === "Uploaded")) break;
        if (platform === "facebook") {
          const awaitingList = this.db.getQueue({ accountId, platform: "facebook", status: "Scheduled" })
            .filter(previous => previous.lastConfirmedPlatformState === "schedule_accepted");
          if (awaitingList.length >= 2) break;
        }
      } else if (nowMs >= slotTimeMs) {
        const res = await this.publishItem(item, nowMs);
        processed++;
        if (!res.ok && (res.failureKind === "daily_limit" || res.failureKind === "transient")) {
          break;
        }
      } else {
        // Slot is in the future for a platform without native browser scheduling.
        break;
      }
    }

    return { processed };
  }

  /**
   * Backward-compatible wrappers for daemon controllers
   */
  async processPendingNativeSchedules(filter = {}) {
    const accountId = filter.accountId || this.db.getActiveAccountId();
    const platforms = filter.platform ? [filter.platform] : ["youtube", "facebook", "tiktok", "instagram"];
    for (const p of platforms) {
      await this.processPlatformQueue(accountId, p);
    }
  }

  async processDuePosts(filter = {}) {
    const accountId = filter.accountId || this.db.getActiveAccountId();
    const platforms = filter.platform ? [filter.platform] : ["youtube", "facebook", "tiktok", "instagram"];
    for (const p of platforms) {
      await this.processPlatformQueue(accountId, p);
    }
  }

  async attemptNativeSchedule(item, nowMs = Date.now(), options = {}) {
    const lockKey = `${item.accountId}:${item.id}`;
    if (this.inFlightNativeItems.has(lockKey)) {
      return { ok: false, skipped: true, failureKind: "transient", error: "This native schedule is already being processed; duplicate upload was prevented." };
    }
    this.inFlightNativeItems.add(lockKey);
    try {
      return await this._attemptNativeSchedule(item, nowMs, options);
    } finally {
      this.inFlightNativeItems.delete(lockKey);
    }
  }

  async _attemptNativeSchedule(item, nowMs = Date.now(), options = {}) {
    if (["Scheduled", "Published"].includes(item.status)) {
      return { ok: false, status: item.status, error: "This video is already accepted or published; it will not be uploaded again." };
    }
    if (item.status === "Uploaded" && !item.platformPostId) {
      if (item.platform !== "facebook" || options.manualRetryUnverified !== true) {
        return { ok: false, status: "Uploaded", failureKind: "verification_pending", error: `Upload state is uncertain; automatic re-upload to ${item.platform} is disabled until reviewed.` };
      }
      const active = this.db.getQueue({ accountId: item.accountId, platform: "facebook", status: "Uploading" })
        .find(previous => previous.id !== item.id);
      if (active) {
        return { ok: false, status: "Uploaded", failureKind: "verification_pending",
          error: `Facebook Reel #${active.sequenceNumber} is still uploading; wait before retrying.` };
      }
      item = this.db.updateQueueItem(item.id, {
        status: "Pending", platformPostId: null, platformUrl: null,
        lastConfirmedPlatformState: null, lastCheckedAt: null,
        nextRetryAt: null, failureKind: null, lastError: null,
        nativeScheduled: false, acceptedPublishAt: null,
        archived: false, archivedAt: null
      });
      this.db.log("warn", "runner", `Manual Facebook re-upload requested for reviewed Reel #${item.sequenceNumber}.`, {
        queueItemId: item.id
      });
    }
    if (item.platform === "facebook" && item.status === "Pending") {
      const earlier = this.db.getQueue({ accountId: item.accountId, platform: "facebook" })
        .filter(previous => previous.sequenceNumber < item.sequenceNumber && previous.status === "Uploading")
        .sort((a, b) => a.sequenceNumber - b.sequenceNumber);
      if (earlier.length) {
        return { ok: false, status: "Pending", failureKind: "verification_pending",
          error: `Facebook Reel #${earlier[0].sequenceNumber} is still uploading; wait before submitting another.` };
      }
    }
    const video = this.db.getVideoById(item.videoId);
    if (!video || !fs.existsSync(video.filePath)) {
      this.db.updateQueueItem(item.id, {
        status: "Failed",
        failureKind: "permanent",
        lastError: "Video file missing on disk"
      });
      return { ok: false, failureKind: "permanent", error: "Video file missing on disk" };
    }
    const expectedThumbnail = path.join(THUMB_DIR, `${video.id}.jpg`);
    const thumbnailPath = fs.existsSync(expectedThumbnail) ? expectedThumbnail : null;

    // Prevent duplicate uploads: reconcile an existing platform video first.
    if (item.platformPostId) {
      try {
        const existing = item.platform === "youtube"
          ? await this.youtubeService.checkVideoPublishedStatus(item.accountId, item.platformPostId)
          : item.platform === "facebook"
            ? await this.facebookService.checkVideoPublishedStatus(item.accountId, item.platformPostId)
            : null;

        if (!existing) {
          throw new Error("Could not verify the previously uploaded platform video; refusing to upload it again.");
        }

        if (existing.isPublic) {
          const checkedAt = new Date(nowMs).toISOString();
          this.db.updateQueueItem(item.id, {
            status: "Published",
            nativeScheduled: true,
            lastConfirmedPlatformState: item.platform === "youtube" ? "public" : "published",
            lastCheckedAt: checkedAt,
            lastError: null,
            nextRetryAt: null
          });
          this.db.recordVideoPost(item.videoId, item.accountId, item.platform, existing.permalinkUrl || item.platformUrl, item.platformPostId);
          this.db.log("info", "runner", `Existing platform video confirmed Published: ${item.platform} #${item.sequenceNumber}`, {
            queueItemId: item.id,
            platformPostId: item.platformPostId
          });
          return { ok: true, status: "Published", platformPostId: item.platformPostId };
        }

        const confirmedTime = item.platform === "youtube"
          ? existing.publishAt
          : existing.scheduledPublishTime;
        const requestedMs = new Date(item.slotTime).getTime();
        const confirmedMs = confirmedTime ? new Date(confirmedTime).getTime() : NaN;
        const scheduleDifferenceMs = Math.abs(requestedMs - confirmedMs);
        const timeMatches = Number.isFinite(requestedMs) && Number.isFinite(confirmedMs) && scheduleDifferenceMs <= 120000;
        const adjustedYouTubeTime = item.platform === "youtube" && existing.source === "youtube_api" &&
          Number.isFinite(requestedMs) && Number.isFinite(confirmedMs) &&
          scheduleDifferenceMs > 120000 && scheduleDifferenceMs <= YOUTUBE_SCHEDULE_ADJUSTMENT_MS;

        if (existing.exists && existing.isScheduled && (timeMatches || adjustedYouTubeTime)) {
          const checkedAt = new Date(nowMs).toISOString();
          this.db.updateQueueItem(item.id, {
            status: "Scheduled",
            nativeScheduled: true,
            ...(adjustedYouTubeTime ? { requestedSlotTime: item.slotTime, slotTime: confirmedTime } : {}),
            acceptedPublishAt: confirmedTime,
            thumbnailStatus: item.thumbnailStatus || null,
            lastConfirmedPlatformState: adjustedYouTubeTime ? "scheduled_time_adjusted" : "scheduled_verified",
            lastCheckedAt: checkedAt,
            nextRetryAt: null,
            failureKind: null,
            lastError: adjustedYouTubeTime
              ? `YouTube confirmed ${confirmedTime}; requested ${item.slotTime}.`
              : null
          });
          this.db.log("info", "runner", `Existing platform schedule verified without re-upload: ${item.platform} #${item.sequenceNumber}`, {
            queueItemId: item.id,
            platformPostId: item.platformPostId,
            publishAt: confirmedTime
          });
          return { ok: true, status: "Scheduled", platformPostId: item.platformPostId, publishAt: confirmedTime };
        }

        // A YouTube upload can succeed but remain a private Draft when Studio
        // does not expand/save its schedule controls. Recover that same video
        // ID through Studio; never upload a second copy to resolve a Draft.
        if (existing.exists && existing.isDraft && item.platform === "youtube" &&
            typeof this.youtubeService.scheduleExistingDraft === "function") {
          const recovered = await this.youtubeService.scheduleExistingDraft({
            accountId: item.accountId,
            videoId: item.platformPostId,
            thumbnailPath,
            publishAt: item.slotTime,
            resolvePublishAt: () => ensureNativeScheduleLeadTime({ itemId: item.id, dbInstance: this.db }).slotTime
          });
          if (!recovered?.ok || !recovered.scheduled) {
            throw new Error(recovered?.error || `YouTube Draft ${item.platformPostId} could not be scheduled; refusing duplicate upload.`);
          }
          const checkedAt = new Date(nowMs).toISOString();
          this.db.updateQueueItem(item.id, {
            status: "Scheduled",
            nativeScheduled: true,
            acceptedPublishAt: recovered.publishAt || item.slotTime,
            thumbnailStatus: recovered.thumbnailSelected ? "selected_in_composer" : item.thumbnailStatus || null,
            lastConfirmedPlatformState: "scheduled_verified",
            lastCheckedAt: checkedAt,
            nextRetryAt: null,
            failureKind: null,
            lastError: null
          });
          this.db.recordVideoPost(item.videoId, item.accountId, item.platform, recovered.postUrl, item.platformPostId);
          this.db.log("info", "runner", `Recovered existing YouTube Draft into a verified schedule: #${item.sequenceNumber}`, {
            queueItemId: item.id,
            platformPostId: item.platformPostId,
            publishAt: recovered.publishAt || item.slotTime
          });
          return { ok: true, status: "Scheduled", platformPostId: item.platformPostId, publishAt: recovered.publishAt || item.slotTime };
        }

        if (existing.exists) {
          throw new Error("Video " + item.platformPostId + " was previously uploaded to " + item.platform + "; schedule state could not be verified. Refusing duplicate upload.");
        }

        throw new Error("Previously uploaded video could not be confirmed in " + item.platform + "; refusing to upload it again.");
      } catch (err) {
        return this.handlePublishError(item, err, nowMs);
      }
    }
    this.db.updateQueueItem(item.id, {
      status: "Uploading",
      lastAttemptAt: new Date(nowMs).toISOString()
    });

    try {
      let res = null;
      if (item.platform === "youtube") {
        res = await this.youtubeService.postSingleVideo({
          videoPath: video.filePath,
          thumbnailPath,
          title: item.customCaption || video.title,
          description: video.description,
          hashtags: video.hashtags,
          publishAt: item.slotTime,
          resolvePublishAt: () => ensureNativeScheduleLeadTime({ itemId: item.id, dbInstance: this.db }).slotTime,
          accountId: item.accountId
        });
      } else if (item.platform === "facebook") {
        res = await this.facebookService.postSingleVideo({
          videoPath: video.filePath,
          thumbnailPath,
          title: item.customCaption || video.title,
          description: video.description,
          hashtags: video.hashtags,
          publishAt: item.slotTime,
          resolvePublishAt: () => ensureNativeScheduleLeadTime({ itemId: item.id, dbInstance: this.db }).slotTime,
          contentType: item.contentType || "reel",
          accountId: item.accountId
        });
      } else if (item.platform === "tiktok") {
        res = await this.tiktokService.postSingleVideo({
          videoPath: video.filePath,
          thumbnailPath,
          title: item.customCaption || video.title,
          description: video.description,
          hashtags: video.hashtags,
          publishAt: item.slotTime,
          resolvePublishAt: () => ensureNativeScheduleLeadTime({ itemId: item.id, dbInstance: this.db }).slotTime,
          accountId: item.accountId
        });
      } else if (item.platform === "instagram") {
        res = await this.instagramService.postSingleVideo({
          videoPath: video.filePath,
          title: item.customCaption || video.title,
          description: video.description,
          hashtags: video.hashtags,
          publishAt: item.slotTime,
          accountId: item.accountId
        });
      } else {
        throw new Error(`Native cloud scheduling is not supported for ${item.platform}.`);
      }

      if (!res || !res.ok) {
        if (res && res.uploaded) {
          const verificationStartedAt = Math.max(nowMs, Date.now());
          this.db.updateQueueItem(item.id, {
            status: "Uploaded",
            platformPostId: res.platformPostId || item.platformPostId || null,
            platformUrl: res.postUrl || item.platformUrl || null,
            lastConfirmedPlatformState: "upload_state_unconfirmed",
            lastCheckedAt: new Date(verificationStartedAt).toISOString(),
            nextRetryAt: new Date(verificationStartedAt + UPLOAD_VERIFICATION_RETRY_MS).toISOString(),
            lastError: res.error || "Upload started; schedule acceptance is uncertain. Automatic re-upload is disabled."
          });
          this.db.log("warn", "runner", "Keeping " + item.platform + " #" + item.sequenceNumber + " out of retry after an uncertain browser upload.", { queueItemId: item.id });
          return { ok: false, failureKind: "verification_pending", error: res.error || "Schedule acceptance is uncertain; retry disabled." };
        }
        throw new Error(res?.error || "Platform upload/schedule failed");
      }

      this.db.updateQueueItem(item.id, {
        status: "Uploaded",
        platformPostId: res.platformPostId,
        platformUrl: res.postUrl,
        thumbnailStatus: res.thumbnailSelected ? "selected_in_composer" : null,
        lastConfirmedPlatformState: res.platformState || "uploaded",
        lastCheckedAt: new Date(nowMs).toISOString(),
        lastError: null
      });

      if (!res.scheduled || !res.publishAt) {
        throw new Error(`Platform ${item.platform} uploaded video (${res.platformPostId}) but did not confirm schedule acceptance.`);
      }

      const archivedAt = new Date(nowMs).toISOString();
      this.db.updateQueueItem(item.id, {
        status: "Scheduled",
        nativeScheduled: true,
        slotTime: res.publishAt,
        acceptedPublishAt: res.publishAt,
        platformPostId: res.platformPostId,
        platformUrl: res.postUrl,
        thumbnailStatus: res.thumbnailSelected ? "selected_in_composer" : null,
        lastConfirmedPlatformState: res.platformState || "scheduled",
        lastCheckedAt: archivedAt,
        archived: true,
        archivedAt,
        nextRetryAt: null,
        failureKind: null,
        pausedByDailyLimit: false,
        lastError: null
      });

      // Clear any previous platform block & track last successfully scheduled video
      this.db.setPlatformState(item.accountId, item.platform, {
        pausedUntil: null,
        pauseReason: null,
        blockedQueueItemId: null,
        blockedVideoSeq: null,
        lastScheduledVideoId: item.videoId,
        lastScheduledSeq: item.sequenceNumber,
        lastScheduledAt: archivedAt,
        lastError: null
      });

      this.db.log("info", "runner", `Confirmed native schedule on ${item.platform}: #${item.sequenceNumber} "${video.title}" at ${res.publishAt}`, {
        queueItemId: item.id,
        platformPostId: res.platformPostId,
        postUrl: res.postUrl
      });

      if (item.platform === "facebook" && res.platformState === "schedule_accepted") {
        const earlier = this.db.getQueue({ accountId: item.accountId, platform: "facebook", status: "Scheduled" })
          .filter(previous => previous.sequenceNumber < item.sequenceNumber &&
            previous.lastConfirmedPlatformState === "schedule_accepted")
          .sort((a, b) => a.sequenceNumber - b.sequenceNumber);
        if (earlier.length) {
          try {
            await this.verifyFacebookScheduledRows(item.accountId, earlier);
          } catch (error) {
            this.db.log("warn", "runner", `Previous Facebook Reel verification deferred: ${error.message}`);
          }
        }
      }

      return { ok: true, status: "Scheduled", platformPostId: res.platformPostId, publishAt: res.publishAt };
    } catch (err) {
      return this.handlePublishError(item, err, nowMs);
    }
  }

  async publishItem(item, nowMs = Date.now()) {
    if (["youtube", "facebook", "tiktok", "instagram"].includes(item.platform)) {
      return this.handlePublishError(item, new Error("Immediate publishing is disabled. Use a future browser schedule."), nowMs);
    }
    const video = this.db.getVideoById(item.videoId);
    if (!video || !fs.existsSync(video.filePath)) {
      this.db.updateQueueItem(item.id, {
        status: "Failed",
        failureKind: "permanent",
        lastError: "Video file missing on disk"
      });
      return { ok: false, failureKind: "permanent", error: "Video file missing on disk" };
    }

    this.db.updateQueueItem(item.id, {
      status: "Uploading",
      lastAttemptAt: new Date(nowMs).toISOString()
    });

    try {
      const result = await this.dispatchImmediatePublish(item, video);

      this.db.updateQueueItem(item.id, {
        status: "Uploaded",
        platformPostId: result.platformPostId || null,
        platformUrl: result.postUrl || null,
        lastConfirmedPlatformState: result.platformState || "uploaded",
        lastCheckedAt: new Date(nowMs).toISOString(),
        lastError: null
      });

      const nowIso = new Date(nowMs).toISOString();
      this.db.updateQueueItem(item.id, {
        status: "Published",
        platformPostId: result.platformPostId || null,
        platformUrl: result.postUrl || null,
        lastConfirmedPlatformState: result.platformState || "published",
        lastCheckedAt: nowIso,
        archived: true,
        archivedAt: nowIso,
        nextRetryAt: null,
        failureKind: null,
        pausedByDailyLimit: false,
        lastError: null
      });

      this.db.recordVideoPost(item.videoId, item.accountId, item.platform, result.postUrl, result.platformPostId);
      this.db.setPlatformState(item.accountId, item.platform, {
        pausedUntil: null,
        pauseReason: null,
        blockedQueueItemId: null,
        blockedVideoSeq: null,
        lastScheduledVideoId: item.videoId,
        lastScheduledSeq: item.sequenceNumber,
        lastScheduledAt: nowIso,
        lastError: null
      });

      this.db.log("info", "runner", `Published #${item.sequenceNumber} "${video.title}" to ${item.platform}`, {
        platformPostId: result.platformPostId,
        url: result.postUrl
      });
      return { ok: true, ...result };
    } catch (err) {
      return this.handlePublishError(item, err, nowMs);
    }
  }

  async dispatchImmediatePublish(item, video) {
    const { platform, accountId } = item;

    if (platform === "youtube") {
      throw new Error("Immediate YouTube publishing is disabled. A future YouTube Studio schedule is required.");
    }

    if (platform === "facebook") {
      throw new Error("Immediate Facebook publishing is disabled. A future Reel schedule is required.");
    }

    if (platform === "tiktok") throw new Error("Immediate TikTok publishing is disabled. Use a future browser schedule.");

    if (platform === "instagram") throw new Error("Immediate Instagram publishing is disabled. Use a future browser schedule.");

    throw new Error(`Unsupported platform: ${platform}`);
  }

  async syncScheduledStatuses(filter = {}) {
    const scheduled = this.db.getQueue({ ...filter, status: "Scheduled" });
    const now = Date.now();
    const checked = [];

    for (const item of scheduled) {
      if (!item.platformPostId) continue;
      if (!["youtube", "facebook"].includes(item.platform)) continue;

      const targetMs = new Date(item.acceptedPublishAt || item.slotTime).getTime();
      if (now + 2 * 60 * 1000 < targetMs) continue;

      try {
        let statusInfo = null;
        if (item.platform === "youtube") {
          statusInfo = await this.youtubeService.checkVideoPublishedStatus(item.accountId, item.platformPostId);
        } else if (item.platform === "facebook") {
          statusInfo = await this.facebookService.checkVideoPublishedStatus(item.accountId, item.platformPostId);
        }

        const nowIso = new Date().toISOString();
        if (statusInfo && statusInfo.isPublic) {
          this.db.updateQueueItem(item.id, {
            status: "Published",
            lastConfirmedPlatformState: item.platform === "youtube" ? "public" : "published",
            lastCheckedAt: nowIso,
            platformUrl: statusInfo.permalinkUrl || item.platformUrl
          });
          this.db.recordVideoPost(item.videoId, item.accountId, item.platform, item.platformUrl, item.platformPostId);
          this.db.log("info", "runner", `Platform confirmed Published for ${item.platform} item ${item.id} (${item.platformPostId})`);
          checked.push({ id: item.id, status: "Published" });
        } else if (statusInfo) {
          this.db.updateQueueItem(item.id, {
            lastConfirmedPlatformState: statusInfo.privacyStatus || statusInfo.videoStatus || "scheduled",
            lastCheckedAt: nowIso
          });
          checked.push({ id: item.id, status: "Scheduled" });
        }
      } catch (err) {
        this.db.log("warn", "runner", `Status sync failed for ${item.platform} (${item.platformPostId}): ${err.message}`);
      }
    }

    return checked;
  }

  handlePublishError(item, err, nowMs = Date.now()) {
    const errorMsg = err.message || String(err);

    // Keep uploaded native videos at the FIFO head until platform state is verified.
    if (item.platformPostId && ["youtube", "facebook"].includes(item.platform)) {
      const attempts = (item.attempts || 0) + 1;
      const nextRetryAt = nowMs + UPLOAD_VERIFICATION_RETRY_MS;

      this.db.updateQueueItem(item.id, {
        status: "Pending",
        failureKind: "verification_pending",
        attempts,
        nextRetryAt,
        lastError: `Platform video ${item.platformPostId} is awaiting schedule verification. No re-upload will be attempted.`
      });

      this.db.setPlatformState(item.accountId, item.platform, {
        blockedQueueItemId: item.id,
        blockedVideoSeq: item.sequenceNumber,
        lastError: errorMsg
      });

      this.db.log("warn", "runner", `Keeping ${item.platform} #${item.sequenceNumber} at FIFO head for verification; re-upload prohibited.`, {
        queueItemId: item.id,
        platformPostId: item.platformPostId,
        attempts
      });

      return { ok: false, failureKind: "transient", error: errorMsg };
    }

    // 1. Daily Upload Limit (YouTube uploadLimitExceeded / Facebook daily limit)
    if (isDailyUploadLimitError(item.platform, errorMsg)) {
      const resumeAt = new Date(nowMs + DAILY_LIMIT_COOLDOWN_MS).toISOString();
      this.db.updateQueueItem(item.id, {
        status: "Pending",
        failureKind: "daily_limit",
        pausedByDailyLimit: true,
        nextRetryAt: nowMs + DAILY_LIMIT_COOLDOWN_MS,
        lastError: `Daily upload limit reached on ${item.platform}. Paused 24h until ${resumeAt}; keeping #${item.sequenceNumber} at head of queue.`
      });

      this.db.setPlatformState(item.accountId, item.platform, {
        pausedUntil: resumeAt,
        pauseReason: `Daily upload limit reached: ${errorMsg}`,
        blockedQueueItemId: item.id,
        blockedVideoSeq: item.sequenceNumber,
        lastError: errorMsg
      });

      this.db.log("warn", "runner", `${item.platform} reached daily upload limit on #${item.sequenceNumber}. Pausing ${item.platform} for 24h until ${resumeAt}.`, {
        queueItemId: item.id,
        videoId: item.videoId,
        error: errorMsg
      });

      return { ok: false, failureKind: "daily_limit", pausedUntil: resumeAt, error: errorMsg };
    }

    // 2. Transient Network/Rate Errors
    const attempts = (item.attempts || 0) + 1;
    const isTransient = this.isTransientError(errorMsg);

    this.db.log("error", "runner", `Operation failed for ${item.platform} item ${item.id} (#${item.sequenceNumber}): ${errorMsg}`, {
      attempts,
      isTransient
    });

    if (isTransient && attempts < (item.maxAttempts || 3)) {
      const delayMinutes = attempts * 10;
      const nextRetryAt = nowMs + (delayMinutes * 60 * 1000);
      this.db.updateQueueItem(item.id, {
        status: "Pending",
        failureKind: "transient",
        attempts,
        nextRetryAt,
        lastError: `Attempt ${attempts} failed: ${errorMsg}. Auto-retrying in ${delayMinutes}m (holding FIFO head).`
      });
      return { ok: false, failureKind: "transient", error: errorMsg };
    }

    // 3. Permanent Error (needs user attention; video preserved safely in Library/Archive)
    this.db.updateQueueItem(item.id, {
      status: "Failed",
      failureKind: "permanent",
      attempts,
      nextRetryAt: null,
      pausedByDailyLimit: false,
      lastError: errorMsg
    });
    this.db.setPlatformState(item.accountId, item.platform, {
      lastError: errorMsg
    });
    return { ok: false, failureKind: "permanent", error: errorMsg };
  }

  isTransientError(msg) {
    const lower = String(msg || "").toLowerCase();
    return (
      lower.includes("timeout") ||
      lower.includes("econnreset") ||
      lower.includes("etimedout") ||
      lower.includes("429") ||
      lower.includes("rate limit") ||
      lower.includes("500") ||
      lower.includes("502") ||
      lower.includes("503") ||
      lower.includes("504") ||
      lower.includes("temporary")
    );
  }
}

const queueRunner = new QueueRunner();

module.exports = { queueRunner, QueueRunner, DAILY_LIMIT_COOLDOWN_MS, isDailyUploadLimitError };
