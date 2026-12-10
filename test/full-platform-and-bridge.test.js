const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autosocial-test-full-"));
const dbFile = path.join(tmpDir, "full-test-db.json");
process.env.AUTOSOCIAL_DB_FILE = dbFile;
process.env.YOUTUBE_CLIENT_ID = "test_yt_client";
process.env.YOUTUBE_CLIENT_SECRET = "test_yt_secret";
process.env.META_APP_ID = "test_meta_app";
process.env.META_APP_SECRET = "test_meta_secret";

const { db, Database } = require("../src/database");
const { oauthManager } = require("../src/oauth");
const { createOAuthState, consumeOAuthState } = require("../src/oauth-state");
const { connectionManager } = require("../src/connection-manager");
const { ClipsmithBridge } = require("../src/clipsmith-bridge");
const { listQueueVideos } = require("../src/youtube-queue");
const youtubePostService = require("../src/youtube-post-service");

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("OAuth CSRF state validation prevents cross-platform replay and tampering", () => {
  const state = createOAuthState({ accountId: "brand_a", platform: "facebook", redirectUri: "http://127.0.0.1:3000/api/oauth/facebook/callback" });
  assert.throws(() => consumeOAuthState(state, "youtube"), /mismatch/i);

  const state2 = createOAuthState({ accountId: "brand_a", platform: "youtube", redirectUri: "http://127.0.0.1:3000/api/oauth/callback/youtube" });
  const consumed = consumeOAuthState(state2, "youtube");
  assert.strictEqual(consumed.accountId, "brand_a");
  assert.strictEqual(consumed.redirectUri, "http://127.0.0.1:3000/api/oauth/callback/youtube");

  // Single-use: second consume must fail
  assert.throws(() => consumeOAuthState(state2, "youtube"), /Invalid or expired/);
});

test("YouTube OAuth verifies channel access, while API uploads remain disabled", async () => {
  const ytProv = oauthManager.getProvider("youtube");
  const authUrl = ytProv.generateAuthUrl("default", "http://127.0.0.1:3000/api/oauth/callback/youtube");
  assert.ok(authUrl.includes("youtube.upload"));
  assert.ok(authUrl.includes("youtube.readonly"));

  // Create dummy MP4 file
  const dummyMp4 = path.join(tmpDir, "yt_clip.mp4");
  fs.writeFileSync(dummyMp4, Buffer.from("fake-mp4-bytes"));

  const originalFetch = global.fetch;
  let capturedInitBody = null;
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("oauth2.googleapis.com/token")) {
      return {
        ok: true,
        json: async () => ({
          access_token: "yt_refreshed_access_token",
          expires_in: 3600,
          token_type: "Bearer"
        })
      };
    }
    if (u.includes("youtube/v3/channels")) {
      return {
        ok: true,
        json: async () => ({
          items: [{
            id: "UC_TEST_CHANNEL_01",
            snippet: {
              title: "AutoSocial Test Channel",
              customUrl: "@autosocialtest",
              thumbnails: { high: { url: "https://example.com/yt-avatar.jpg" } }
            },
            statistics: { subscriberCount: "1500" }
          }]
        })
      };
    }
    if (u.includes("upload/youtube/v3/videos")) {
      capturedInitBody = JSON.parse(init.body);
      return {
        ok: true,
        headers: { get: (h) => h.toLowerCase() === "location" ? "https://upload.youtube.local/session/1" : null }
      };
    }
    if (u.includes("upload.youtube.local/session/1")) {
      return {
        ok: true,
        json: async () => ({
          id: "YT_VID_999",
          status: { privacyStatus: "private", publishAt: capturedInitBody.status.publishAt, uploadStatus: "uploaded" }
        })
      };
    }
    if (u.includes("youtube/v3/videos?part=status")) {
      return {
        ok: true,
        json: async () => ({
          items: [{
            id: "YT_VID_999",
            status: { privacyStatus: "private", publishAt: capturedInitBody.status.publishAt, uploadStatus: "processed" },
            processingDetails: { processingStatus: "succeeded" }
          }]
        })
      };
    }
    throw new Error("Unexpected fetch URL: " + u);
  };

  try {
    // Save expired token with refreshToken to verify auto-refresh!
    db.saveOAuthRecord("default", "youtube", {
      accessToken: "expired_yt_tok",
      refreshToken: "valid_yt_refresh_tok",
      expiresAt: Date.now() - 10000,
      profile: { id: "UC_TEST_CHANNEL_01", channelId: "UC_TEST_CHANNEL_01", name: "AutoSocial Test Channel" }
    });

    const verified = await connectionManager.verifyConnectionForPublishing("default", "youtube", { liveVerify: true });
    assert.strictEqual(verified.accessToken, "yt_refreshed_access_token");
    assert.strictEqual(verified.profile.channelId, "UC_TEST_CHANNEL_01");
    assert.strictEqual(verified.profile.avatarUrl, "https://example.com/yt-avatar.jpg");

    const futureIso = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    await assert.rejects(ytProv.uploadAndSchedule({
      accessToken: verified.accessToken,
      videoPath: dummyMp4,
      title: "My Scheduled Short",
      description: "Test desc",
      hashtags: ["shorts", "ai"],
      publishAt: futureIso
    }), /API upload\/scheduling is disabled/);
    assert.strictEqual(capturedInitBody, null);
  } finally {
    global.fetch = originalFetch;
  }
});

test("YouTube verification reads the confirmed schedule without opening Studio", async () => {
  const provider = oauthManager.getProvider("youtube");
  const originalGetVideoStatus = provider.getVideoStatus;
  let checkedVideoId = null;
  db.saveOAuthRecord("default", "youtube", {
    accessToken: "read_only_test_token",
    expiresAt: Date.now() + 3600000,
    profile: { id: "UC_TEST_CHANNEL_01", channelId: "UC_TEST_CHANNEL_01" }
  });
  provider.getVideoStatus = async (_token, videoId) => {
    checkedVideoId = videoId;
    return { exists: true, isScheduled: true, isPublic: false, publishAt: "2027-06-01T17:05:00Z" };
  };
  try {
    const status = await youtubePostService.checkVideoPublishedStatus("default", "YT_SCHEDULED_ID");
    assert.strictEqual(checkedVideoId, "YT_SCHEDULED_ID");
    assert.strictEqual(status.source, "youtube_api");
    assert.strictEqual(status.publishAt, "2027-06-01T17:05:00Z");
  } finally {
    provider.getVideoStatus = originalGetVideoStatus;
  }
});

test("A private YouTube upload with an ID and no publish time is recovered as the existing Draft", async () => {
  const provider = oauthManager.getProvider("youtube");
  const originalGetVideoStatus = provider.getVideoStatus;
  db.saveOAuthRecord("default", "youtube", {
    accessToken: "draft_status_test_token",
    expiresAt: Date.now() + 3600000,
    profile: { id: "UC_TEST_CHANNEL_01", channelId: "UC_TEST_CHANNEL_01" }
  });
  provider.getVideoStatus = async () => ({
    exists: true, isScheduled: false, isPublic: false,
    privacyStatus: "private", publishAt: null
  });
  try {
    const status = await youtubePostService.checkVideoPublishedStatus("default", "YT_DRAFT_ID");
    assert.strictEqual(status.exists, true);
    assert.strictEqual(status.isDraft, true);
    assert.strictEqual(status.source, "youtube_api");
  } finally {
    provider.getVideoStatus = originalGetVideoStatus;
  }
});

test("Facebook Page selection works, while API uploads remain disabled", async () => {
  const fbProv = oauthManager.getProvider("facebook");
  const dummyMp4 = path.join(tmpDir, "fb_reel.mp4");
  fs.writeFileSync(dummyMp4, Buffer.from("fake-reel-bytes"));

  const originalFetch = global.fetch;
  let finishUrl = "";
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/me/accounts")) {
      return {
        ok: true,
        json: async () => ({
          data: [
            { id: "PAGE_1", name: "First Page", category: "Media", access_token: "tok_p1", picture: { data: { url: "https://img/p1.png" } } },
            { id: "PAGE_2", name: "Second Page", category: "Creator", access_token: "tok_p2", picture: { data: { url: "https://img/p2.png" } } }
          ]
        })
      };
    }
    if (u.includes("/PAGE_2/video_reels") && u.includes("upload_phase=start")) {
      return {
        ok: true,
        json: async () => ({ video_id: "FB_REEL_777", upload_url: "https://rupload.facebook.local/video-upload/FB_REEL_777" })
      };
    }
    if (u.includes("rupload.facebook.local")) {
      return { ok: true, json: async () => ({ success: true }) };
    }
    if (u.includes("/PAGE_2/video_reels") && u.includes("upload_phase=finish")) {
      finishUrl = u;
      return { ok: true, json: async () => ({ success: true }) };
    }
    if (u.includes("/FB_REEL_777?fields=")) {
      return {
        ok: true,
        json: async () => ({
          id: "FB_REEL_777",
          published: false,
          scheduled_publish_time: Math.floor((Date.now() + 3600 * 1000) / 1000),
          status: { video_status: "ready" },
          permalink_url: "/reel/FB_REEL_777"
        })
      };
    }
    throw new Error("Unexpected FB fetch URL: " + u);
  };

  try {
    db.saveOAuthRecord("default", "facebook", {
      accessToken: "fb_user_long_token",
      expiresAt: Date.now() + 3600000,
      profile: { id: "PAGE_1", pageId: "PAGE_1", pageAccessToken: "tok_p1", name: "First Page" }
    });

    // Select second Facebook Page
    const selectedProfile = await oauthManager.selectFacebookPage("default", "PAGE_2");
    assert.strictEqual(selectedProfile.pageId, "PAGE_2");
    assert.strictEqual(selectedProfile.name, "Second Page");
    assert.strictEqual(selectedProfile.pageAccessToken, undefined);

    const conn = await connectionManager.verifyConnectionForPublishing("default", "facebook");
    assert.strictEqual(conn.pageId, "PAGE_2");
    assert.strictEqual(conn.pageAccessToken, "tok_p2");

    const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
    await assert.rejects(fbProv.uploadAndSchedule({
      pageAccessToken: conn.pageAccessToken,
      pageId: conn.pageId,
      videoPath: dummyMp4,
      title: "FB Reel Test",
      description: "Desc",
      hashtags: ["reels"],
      publishAt: futureIso,
      contentType: "reel"
    }), /API upload\/scheduling is disabled/);
    assert.strictEqual(finishUrl, "");
  } finally {
    global.fetch = originalFetch;
  }
});

test("ClipsmithBridge watches jobs dir, imports in FIFO arrival order, deduplicates, and queues YouTube + Facebook", async () => {
  const bridgeDir = path.join(tmpDir, "bridge_test");
  const jobsRoot = path.join(bridgeDir, "jobs");
  const jobOlder = path.join(jobsRoot, "aaaaaaaaaa");
  const jobNewer = path.join(jobsRoot, "bbbbbbbbbb");
  fs.mkdirSync(jobOlder, { recursive: true });
  fs.mkdirSync(jobNewer, { recursive: true });

  fs.writeFileSync(path.join(jobOlder, "clip_01.mp4"), Buffer.from("older-clip-bytes"));
  fs.writeFileSync(path.join(jobNewer, "clip_01.mp4"), Buffer.from("newer-clip-bytes"));

  fs.writeFileSync(path.join(jobOlder, "job.json"), JSON.stringify({
    id: "aaaaaaaaaa",
    status: "done",
    created: 1700000100,
    clips: [{ title: "Zzz Older Clip", hook: "Hook 1", description: "Desc 1", hashtags: ["tag1"], score: 92, video: "/media/aaaaaaaaaa/clip_01.mp4" }]
  }));
  fs.writeFileSync(path.join(jobNewer, "job.json"), JSON.stringify({
    id: "bbbbbbbbbb",
    status: "done",
    created: 1700000200,
    clips: [{ title: "Aaa Newer Clip", hook: "Hook 2", description: "Desc 2", hashtags: ["tag2"], score: 88, video: "/media/bbbbbbbbbb/clip_01.mp4" }]
  }));

  const cfgPath = path.join(bridgeDir, "clipsmith-bridge-config.json");
  fs.writeFileSync(cfgPath, JSON.stringify({
    enabled: true,
    jobsDir: jobsRoot,
    targetPlatforms: ["youtube", "facebook"],
    facebookContentType: "reel",
    autoSchedule: true,
    accountId: "default"
  }));

  const localDb = new Database(path.join(bridgeDir, "bridge-db.json"));
  const bridge = new ClipsmithBridge({ configPath: cfgPath, dbInstance: localDb });

  const scan1 = await bridge.scanJobs();
  assert.strictEqual(scan1.imported.length, 2);
  // Older job must be imported before newer job despite title "Zzz" vs "Aaa"
  assert.strictEqual(scan1.imported[0].title, "Zzz Older Clip");
  assert.strictEqual(scan1.imported[1].title, "Aaa Newer Clip");
  assert.deepStrictEqual(scan1.imported[0].queuedPlatforms, ["youtube", "facebook"]);

  // Second scan must not duplicate!
  const scan2 = await bridge.scanJobs();
  assert.strictEqual(scan2.imported.length, 0);

  // Cleanup copied dummy files in media_library
  for (const v of localDb.getVideos()) {
    if (v.filePath && fs.existsSync(v.filePath)) {
      fs.unlinkSync(v.filePath);
    }
  }
});

test("File queue (youtube-queue.js) uses strict FIFO arrival order rather than alphabetical", async () => {
  const qDir = path.join(tmpDir, "fifo_dir");
  fs.mkdirSync(qDir, { recursive: true });
  const olderPath = path.join(qDir, "z_older.mp4");
  const newerPath = path.join(qDir, "a_newer.mp4");

  fs.writeFileSync(olderPath, "1");
  await new Promise(r => setTimeout(r, 40));
  fs.writeFileSync(newerPath, "2");

  const list = await listQueueVideos(qDir);
  assert.strictEqual(path.basename(list[0]), "z_older.mp4");
  assert.strictEqual(path.basename(list[1]), "a_newer.mp4");
});
