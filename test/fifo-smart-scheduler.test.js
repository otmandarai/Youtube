const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autosocial-smart-fifo-"));

const { Database } = require("../src/database");
const { allocateSlotsForVideos } = require("../src/scheduler");
const { QueueRunner, DAILY_LIMIT_COOLDOWN_MS, isDailyUploadLimitError } = require("../src/queue-runner");
const { ClipsmithBridge } = require("../src/clipsmith-bridge");

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Daily upload limit detection recognizes YouTube and Facebook cap errors", () => {
  assert.strictEqual(isDailyUploadLimitError("youtube", "YouTube upload initiation failed (403): uploadLimitExceeded"), true);
  assert.strictEqual(isDailyUploadLimitError("youtube", "The user has exceeded the number of videos they may upload."), true);
  assert.strictEqual(isDailyUploadLimitError("facebook", "Facebook Reels finish/schedule failed: (#368) Action attempted has been deemed abusive or limit reached"), true);
  assert.strictEqual(isDailyUploadLimitError("youtube", "Invalid video title"), false);
});

test("A paused scheduler also blocks the direct platform queue used by daemons", async () => {
  const localDb = new Database(path.join(tmpDir, "paused-daemon-db.json"));
  localDb.updateScheduleConfig({ isPaused: true });
  const runner = new QueueRunner({ dbInstance: localDb });
  let entered = false;
  runner._processPlatformQueue = async () => { entered = true; return { processed: 1 }; };
  const result = await runner.processPlatformQueue("default", "facebook");
  await runner.processPendingNativeSchedules({ accountId: "default", platform: "youtube" });
  await runner.processDuePosts({ accountId: "default", platform: "facebook" });
  assert.deepStrictEqual(result, { processed: 0, skipped: true, reason: "scheduler_paused" });
  assert.strictEqual(entered, false);
});

test("Automatic scheduling can run Facebook without resuming YouTube", async () => {
  const localDb = new Database(path.join(tmpDir, "facebook-only-auto-db.json"));
  localDb.updateScheduleConfig({ isPaused: false, autoPlatforms: ["facebook"] });
  const runner = new QueueRunner({ dbInstance: localDb });
  const processed = [];
  runner._processPlatformQueue = async (_accountId, platform) => {
    processed.push(platform);
    return { processed: 0 };
  };
  await runner.tick();
  assert.deepStrictEqual(processed, ["facebook"]);
  assert.equal((await runner.processPlatformQueue("default", "youtube")).reason, "platform_auto_disabled");
});

test("Background queue ticks do not inspect already scheduled posts", async () => {
  const localDb = new Database(path.join(tmpDir, "schedule-only-db.json"));
  const runner = new QueueRunner({ dbInstance: localDb });
  let statusSyncCalls = 0;
  runner.processPlatformQueue = async () => ({ processed: 0 });
  runner.syncScheduledStatuses = async () => { statusSyncCalls += 1; };
  await runner.tick();
  assert.strictEqual(statusSyncCalls, 0);
});

test("Delayed Facebook list check confirms an earlier upload without re-uploading it", async () => {
  const localDb = new Database(path.join(tmpDir, "delayed-facebook-db.json"));
  const video = localDb.addVideo({ title: "أنا مغربي", filePath: "already-uploaded.mp4" });
  const item = localDb.addToQueue({
    videoId: video.id, accountId: "default", platform: "facebook",
    status: "Uploaded", slotDate: "2027-06-01", slotTime: "2027-06-01T17:00:00Z"
  });
  let checks = 0;
  const runner = new QueueRunner({
    dbInstance: localDb,
    facebookService: { verifyScheduledReelsByCaption: async ({ items }) => {
      checks += 1;
      assert.equal(items[0].captionKey, "أنا مغربي");
      return [{ id: item.id, found: true, reelId: null }];
    } }
  });
  const result = await runner.verifyFacebookScheduledRows("default", [item]);
  assert.equal(result[0].found, true);
  assert.equal(checks, 1);
  assert.equal(localDb.getQueueItemById(item.id).status, "Scheduled");
  assert.equal(localDb.getQueueItemById(item.id).platformPostId, null);
});

test("Manual Facebook upload can continue past older unverified Reels but waits for an active upload", async () => {
  const localDb = new Database(path.join(tmpDir, "facebook-deferred-review-db.json"));
  const video = localDb.addVideo({ title: "Next Reel", filePath: __filename });
  const slotTime = "2027-06-01T17:00:00Z";
  for (let sequenceNumber = 11; sequenceNumber <= 16; sequenceNumber++) {
    localDb.addToQueue({
      videoId: video.id, accountId: "default", platform: "facebook", sequenceNumber,
      status: "Uploaded", slotDate: "2027-06-01", slotTime,
      lastError: "Schedule needs later verification"
    });
  }
  const next = localDb.addToQueue({
    videoId: video.id, accountId: "default", platform: "facebook", sequenceNumber: 17,
    status: "Pending", slotDate: "2027-06-01", slotTime
  });
  let uploadCalls = 0;
  const runner = new QueueRunner({
    dbInstance: localDb,
    facebookService: {
      postSingleVideo: async () => {
        uploadCalls++;
        return { ok: true, scheduled: true, publishAt: slotTime,
          platformPostId: "FB_NEW", platformState: "scheduled_verified" };
      }
    }
  });
  const result = await runner.attemptNativeSchedule(next);
  assert.equal(result.ok, true);
  assert.equal(uploadCalls, 1);
  assert.equal(localDb.getQueueItemById(next.id).status, "Scheduled");
  assert.equal(localDb.getQueue({ platform: "facebook" }).filter(item => item.status === "Uploaded").length, 6);

  const following = localDb.addToQueue({
    videoId: video.id, accountId: "default", platform: "facebook", sequenceNumber: 18,
    status: "Pending", slotDate: "2027-06-01", slotTime
  });
  const uploading = localDb.getQueue({ platform: "facebook" }).find(item => item.sequenceNumber === 16);
  localDb.updateQueueItem(uploading.id, { status: "Uploading" });
  const blocked = await runner.attemptNativeSchedule(following);
  assert.equal(blocked.failureKind, "verification_pending");
  assert.match(blocked.error, /still uploading/);
  assert.equal(uploadCalls, 1);
});

test("An unverified Facebook Reel is retried only by an explicit manual request", async () => {
  const localDb = new Database(path.join(tmpDir, "facebook-manual-retry-db.json"));
  const video = localDb.addVideo({ title: "Reviewed Reel", filePath: __filename });
  const slotTime = "2027-06-01T17:00:00Z";
  const item = localDb.addToQueue({
    videoId: video.id, accountId: "default", platform: "facebook", sequenceNumber: 11,
    status: "Uploaded", slotDate: "2027-06-01", slotTime,
    lastError: "Schedule not confirmed"
  });
  let uploadCalls = 0;
  const runner = new QueueRunner({
    dbInstance: localDb,
    facebookService: { postSingleVideo: async () => {
      uploadCalls++;
      return { ok: true, scheduled: true, publishAt: slotTime,
        platformPostId: "FB_RETRIED", platformState: "scheduled_verified" };
    } }
  });
  const automatic = await runner.attemptNativeSchedule(item);
  assert.equal(automatic.failureKind, "verification_pending");
  assert.equal(uploadCalls, 0);
  assert.equal(localDb.getQueueItemById(item.id).status, "Uploaded");

  const manual = await runner.attemptNativeSchedule(item, Date.now(), { manualRetryUnverified: true });
  assert.equal(manual.ok, true);
  assert.equal(uploadCalls, 1);
  assert.equal(localDb.getQueueItemById(item.id).status, "Scheduled");
  assert.equal(localDb.getQueueItemById(item.id).platformPostId, "FB_RETRIED");
});

test("Existing uploaded video verification backs off without opening Chrome every tick", async () => {
  const localDb = new Database(path.join(tmpDir, "verification-backoff-db.json"));
  const video = localDb.addVideo({ title: "Existing upload", filePath: "already-uploaded.mp4" });
  const item = localDb.addToQueue({
    videoId: video.id,
    accountId: "default",
    platform: "youtube",
    status: "Uploaded",
    platformPostId: "EXISTING_ID",
    slotDate: "2027-06-01",
    slotTime: "2027-06-01T17:00:00Z"
  });
  let verificationCalls = 0;
  const runner = new QueueRunner({
    dbInstance: localDb,
    youtubeService: {
      checkVideoPublishedStatus: async () => {
        verificationCalls++;
        throw new Error("Chrome could not start");
      }
    }
  });
  const now = Date.parse("2027-05-01T12:00:00Z");
  await runner.processPlatformQueue("default", "youtube", now);
  assert.strictEqual(verificationCalls, 1);
  assert.strictEqual(Date.parse(localDb.getQueueItemById(item.id).nextRetryAt), now + 30 * 1000);
  await runner.processPlatformQueue("default", "youtube", now + 29 * 1000);
  assert.strictEqual(verificationCalls, 1);
  await runner.processPlatformQueue("default", "youtube", now + 30 * 1000);
  assert.strictEqual(verificationCalls, 2);
  assert.strictEqual(localDb.getQueueItemById(item.id).status, "Uploaded");
});

test("A Scheduled platform row without its time remains unconfirmed and backs off", async () => {
  const localDb = new Database(path.join(tmpDir, "schedule-time-backoff-db.json"));
  const video = localDb.addVideo({ title: "Unverified schedule", filePath: "already-uploaded.mp4" });
  const item = localDb.addToQueue({
    videoId: video.id,
    accountId: "default",
    platform: "facebook",
    status: "Uploaded",
    platformPostId: "REEL_ID",
    slotDate: "2027-06-01",
    slotTime: "2027-06-01T17:00:00Z"
  });
  let verificationCalls = 0;
  const runner = new QueueRunner({
    dbInstance: localDb,
    facebookService: {
      checkVideoPublishedStatus: async () => {
        verificationCalls++;
        return { exists: true, isScheduled: true, scheduledPublishTime: null };
      }
    }
  });
  const now = Date.parse("2027-05-01T12:00:00Z");
  await runner.processPlatformQueue("default", "facebook", now);
  const saved = localDb.getQueueItemById(item.id);
  assert.strictEqual(saved.status, "Uploaded");
  assert.strictEqual(saved.lastConfirmedPlatformState, "scheduled_time_unverified");
  assert.strictEqual(Date.parse(saved.nextRetryAt), now + 30 * 1000);
  await runner.processPlatformQueue("default", "facebook", now + 29 * 1000);
  assert.strictEqual(verificationCalls, 1);
  await runner.processPlatformQueue("default", "facebook", now + 30 * 1000);
  assert.strictEqual(verificationCalls, 2);
});

test("Authoritative YouTube schedule five minutes late is recorded at its actual time", async () => {
  const localDb = new Database(path.join(tmpDir, "youtube-actual-schedule-db.json"));
  const video = localDb.addVideo({ title: "Actual schedule", filePath: "already-uploaded.mp4" });
  const requestedTime = "2027-06-01T17:00:00Z";
  const actualTime = "2027-06-01T17:05:00Z";
  const item = localDb.addToQueue({
    videoId: video.id,
    accountId: "default",
    platform: "youtube",
    status: "Uploaded",
    platformPostId: "YT_SCHEDULED_ID",
    slotDate: "2027-06-01",
    slotTime: requestedTime
  });
  const runner = new QueueRunner({
    dbInstance: localDb,
    youtubeService: {
      checkVideoPublishedStatus: async () => ({
        exists: true, isScheduled: true, isPublic: false,
        source: "youtube_api", publishAt: actualTime
      })
    }
  });
  await runner.processPlatformQueue("default", "youtube", Date.parse("2027-05-01T12:00:00Z"));
  const saved = localDb.getQueueItemById(item.id);
  assert.strictEqual(saved.status, "Scheduled");
  assert.strictEqual(saved.requestedSlotTime, requestedTime);
  assert.strictEqual(saved.slotTime, actualTime);
  assert.strictEqual(saved.acceptedPublishAt, actualTime);
  assert.strictEqual(saved.lastConfirmedPlatformState, "scheduled_time_adjusted");
  assert.match(saved.lastError, /requested/);
});

test("Pending queue respects an ISO retry time before attempting another upload", async () => {
  const localDb = new Database(path.join(tmpDir, "pending-retry-backoff-db.json"));
  const video = localDb.addVideo({ title: "Pending retry", filePath: "pending.mp4" });
  const item = localDb.addToQueue({
    videoId: video.id,
    accountId: "default",
    platform: "youtube",
    slotDate: "2027-06-01",
    slotTime: "2027-06-01T17:00:00Z"
  });
  const now = Date.parse("2027-05-01T12:00:00Z");
  localDb.updateQueueItem(item.id, { nextRetryAt: new Date(now + 10 * 60 * 1000).toISOString() });
  let browserChecks = 0;
  const runner = new QueueRunner({
    dbInstance: localDb,
    youtubeService: {
      getLoginSessionStatus: async () => {
        browserChecks++;
        return { saved: true };
      }
    }
  });
  await runner.processPlatformQueue("default", "youtube", now + 30 * 1000);
  assert.strictEqual(browserChecks, 0);
  assert.strictEqual(localDb.getQueueItemById(item.id).status, "Pending");
});

test("A known platform video awaiting verification retries after 30 seconds", () => {
  const localDb = new Database(path.join(tmpDir, "known-video-retry-db.json"));
  const video = localDb.addVideo({ title: "Known video", filePath: "known.mp4" });
  const item = localDb.addToQueue({
    videoId: video.id,
    accountId: "default",
    platform: "youtube",
    platformPostId: "KNOWN_ID",
    slotDate: "2027-06-01",
    slotTime: "2027-06-01T17:00:00Z"
  });
  const now = Date.parse("2027-05-01T12:00:00Z");
  const runner = new QueueRunner({ dbInstance: localDb });
  runner.handlePublishError(item, new Error("Could not verify schedule"), now);
  const saved = localDb.getQueueItemById(item.id);
  assert.strictEqual(saved.status, "Pending");
  assert.strictEqual(saved.failureKind, "verification_pending");
  assert.strictEqual(saved.nextRetryAt, now + 30 * 1000);
  assert.strictEqual(saved.platformPostId, "KNOWN_ID");
});

test("FIFO Smart Scheduler: 24h pause on YouTube daily limit keeps #8 at head, lets Facebook keep running, reconciles expired slots after 24h & restart", async () => {
  const dbPath = path.join(tmpDir, "smart-fifo-db.json");
  const localDb = new Database(dbPath);

  // Save valid dummy OAuth records for YouTube and Facebook
  localDb.saveOAuthRecord("default", "youtube", {
    accessToken: "yt_tok",
    refreshToken: "yt_ref",
    expiresAt: Date.now() + 3600000,
    profile: { id: "UC_1", channelId: "UC_1", name: "Test YT" }
  });
  localDb.saveOAuthRecord("default", "facebook", {
    accessToken: "fb_tok",
    expiresAt: Date.now() + 3600000,
    profile: { id: "PG_1", pageId: "PG_1", pageAccessToken: "pg_tok", name: "Test FB" }
  });

  // Create 10 real dummy MP4 files and videos #1..#10
  const videoIds = [];
  for (let i = 1; i <= 10; i++) {
    const mp4 = path.join(tmpDir, `clip_${i}.mp4`);
    fs.writeFileSync(mp4, Buffer.from(`clip-data-${i}`));
    const v = localDb.addVideo({ title: `Clip #${i}`, filePath: mp4 });
    assert.strictEqual(v.archiveStatus, "Archived");
    videoIds.push(v.id);
  }

  // Schedule starting far-future Thursday 2027-04-08 (Day 1 = 1..7, Day 2 = 8..10)
  allocateSlotsForVideos({
    videoIds,
    accountId: "default",
    platform: "youtube",
    startFromDate: "2027-04-08",
    dbInstance: localDb
  });
  allocateSlotsForVideos({
    videoIds,
    accountId: "default",
    platform: "facebook",
    startFromDate: "2027-04-08",
    dbInstance: localDb
  });

  // Simulate Day 1 = 2027-04-07 20:00Z (so 2027-04-08 08:00..21:00 are all in future)
  const day1NowMs = Date.parse("2027-04-07T20:00:00Z");

  let ytUploadsAttempted = [];
  let ytShouldLimitOn8 = true;
  let fbUploadsSucceeded = [];

  const mockOAuth = {
    getStatus: async (_acct, p) => ({
      connected: true,
      profile: p === "facebook" ? { pageId: "PG_1" } : { channelId: "UC_1" }
    })
  };

  const mockYtService = {
    getLoginSessionStatus: async () => ({ saved: true }),
    postSingleVideo: async ({ title, publishAt }) => {
      ytUploadsAttempted.push(title);
      if (ytShouldLimitOn8 && title === "Clip #8") {
        return { ok: false, error: "YouTube videos.insert initiation failed (403): uploadLimitExceeded" };
      }
      return {
        ok: true,
        scheduled: true,
        platformPostId: `yt_${title}`,
        postUrl: `https://youtu.be/${title}`,
        publishAt,
        platformState: "private_scheduled"
      };
    }
  };

  const mockFbService = {
    getLoginSessionStatus: async () => ({ saved: true }),
    postSingleVideo: async ({ title, publishAt }) => {
      fbUploadsSucceeded.push(title);
      return {
        ok: true,
        scheduled: true,
        platformPostId: `fb_${title}`,
        postUrl: `https://fb.com/${title}`,
        publishAt,
        platformState: "reel_scheduled"
      };
    }
  };

  const runner1 = new QueueRunner({
    dbInstance: localDb,
    youtubeService: mockYtService,
    facebookService: mockFbService,
    oauthManager: mockOAuth
  });

  // Run YouTube: #1..#7 succeed, #8 hits daily upload limit -> #9 and #10 MUST NOT run!
  const ytRes1 = await runner1.processPlatformQueue("default", "youtube", day1NowMs);
  assert.deepStrictEqual(ytUploadsAttempted, [
    "Clip #1", "Clip #2", "Clip #3", "Clip #4", "Clip #5", "Clip #6", "Clip #7", "Clip #8"
  ]);

  const ytState = localDb.getPlatformState("default", "youtube");
  assert.ok(ytState.pausedUntil, "YouTube must be paused for 24h");
  assert.strictEqual(ytState.blockedVideoSeq, 8);
  assert.strictEqual(ytState.lastScheduledSeq, 7);

  // Immediately run YouTube again 1 hour later: must remain paused!
  const ytResDuringCooldown = await runner1.processPlatformQueue("default", "youtube", day1NowMs + 3600 * 1000);
  assert.strictEqual(ytResDuringCooldown.skipped, true);
  assert.strictEqual(ytResDuringCooldown.reason, "daily_limit_paused");

  // Meanwhile Facebook MUST NOT be paused and schedules all 10 clips independently!
  await runner1.processPlatformQueue("default", "facebook", day1NowMs);
  assert.strictEqual(fbUploadsSucceeded.length, 10);

  // Simulate AutoSocial restart by creating a fresh Database & QueueRunner from disk!
  const restartedDb = new Database(dbPath);
  ytShouldLimitOn8 = false;
  ytUploadsAttempted = [];

  const runner2 = new QueueRunner({
    dbInstance: restartedDb,
    youtubeService: mockYtService,
    facebookService: mockFbService,
    oauthManager: mockOAuth
  });

  // Advance clock by 24h + 1 minute -> 2027-04-08T20:01Z
  // Note: 2027-04-08 slots are now expired/in the past relative to 2027-04-08T20:01Z,
  // while #8 was originally booked for 2027-04-09 08:00 (still valid future) or if we test 2027-04-09 15:00Z!
  // Let's jump 48h past day1NowMs (2027-04-09T20:00Z) so 2027-04-09 slots ARE expired and MUST shift!
  const afterCooldownNowMs = day1NowMs + DAILY_LIMIT_COOLDOWN_MS + (24 * 3600 * 1000);
  await runner2.processPlatformQueue("default", "youtube", afterCooldownNowMs);

  // #8 must be retried FIRST, followed by #9 and #10!
  assert.deepStrictEqual(ytUploadsAttempted, ["Clip #8", "Clip #9", "Clip #10"]);

  const allYt = restartedDb.getQueue({ accountId: "default", platform: "youtube" });
  assert.strictEqual(allYt.filter(q => q.status === "Scheduled").length, 10);

  // Clips #8, #9, #10 must have shifted to future valid slots (> afterCooldownNowMs) preserving FIFO order
  const q8 = allYt.find(q => q.sequenceNumber === 8);
  const q9 = allYt.find(q => q.sequenceNumber === 9);
  const q10 = allYt.find(q => q.sequenceNumber === 10);
  assert.ok(Date.parse(q8.slotTime) > afterCooldownNowMs);
  assert.ok(Date.parse(q9.slotTime) > Date.parse(q8.slotTime));
  assert.ok(Date.parse(q10.slotTime) > Date.parse(q9.slotTime));
});

test("ClipsmithBridge imports completed clips sequentially even while job is still running", async () => {
  const bDir = path.join(tmpDir, "prog_bridge");
  const jobsRoot = path.join(bDir, "jobs");
  const jobDir = path.join(jobsRoot, "1122334455");
  fs.mkdirSync(jobDir, { recursive: true });

  fs.writeFileSync(path.join(jobDir, "clip_01.mp4"), Buffer.from("clip1-bytes"));
  fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify({
    id: "1122334455",
    status: "running",
    created: 1700000300,
    clips: [{ title: "English Clip 1", hook: "Watch This", description: "English desc", hashtags: ["shorts"], video: "/media/1122334455/clip_01.mp4" }]
  }));

  const cfgPath = path.join(bDir, "bridge-cfg.json");
  fs.writeFileSync(cfgPath, JSON.stringify({
    enabled: true,
    jobsDir: jobsRoot,
    targetPlatforms: ["youtube", "facebook"],
    autoSchedule: true,
    accountId: "default"
  }));

  const localDb = new Database(path.join(bDir, "prog-db.json"));
  const bridge = new ClipsmithBridge({ configPath: cfgPath, dbInstance: localDb });
  const scan = await bridge.scanJobs();

  assert.strictEqual(scan.imported.length, 1);
  assert.strictEqual(scan.imported[0].title, "English Clip 1");
  assert.deepStrictEqual(scan.imported[0].queuedPlatforms, ["youtube", "facebook"]);
  assert.strictEqual(localDb.getVideos()[0].archiveStatus, "Archived");

  for (const v of localDb.getVideos()) {
    if (v.filePath && fs.existsSync(v.filePath)) fs.unlinkSync(v.filePath);
  }
});
