const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Database } = require("../src/database");
const { QueueRunner } = require("../src/queue-runner");
const { ClipsmithBridge } = require("../src/clipsmith-bridge");
const { _private: tiktokUi } = require("../src/tiktok-uploader");

test("TikTok rounds a scheduled instant to its five-minute picker", () => {
  const fields = tiktokUi.tiktokScheduleFields("2026-12-10T21:04:00Z");
  assert.equal(fields.publishAt, "2026-12-10T21:05:00.000Z");
  assert.equal(fields.date, "2026-12-10");
  assert.equal(fields.time, "21:05");
  assert.equal(fields.offsetMinutes, 0);
});

test("TikTok continues when content check is no longer in progress", async () => {
  const page = {
    url: () => "https://www.tiktok.com/tiktokstudio/upload",
    locator: () => ({ innerText: async () => "Content check lite\nYour video is ready to schedule." }),
    waitForTimeout: async () => { throw new Error("Should not wait for a finished check."); }
  };
  assert.equal(await tiktokUi.waitForTikTokContentCheck(page), "ready");
  assert.equal(await tiktokUi.waitForTikTokContentCheck({
    url: () => "https://www.tiktok.com/tiktokstudio/content"
  }), "scheduled_externally");
});

test("TikTok waits for a newly scheduled row to appear in Posts", async () => {
  const target = tiktokUi.tiktokScheduleFields("2026-12-14T17:06:00Z");
  let reads = 0;
  const page = {
    url: () => "https://www.tiktok.com/tiktokstudio/content",
    locator: () => ({
      first: () => ({ waitFor: async () => {} }),
      allInnerTexts: async () => {
        reads++;
        return reads === 1 ? ["Dec 14, 1:20 PM (GMT+0) Casablanca"]
          : ["Dec 14, 5:10\u202fPM (GMT+0) Casablanca"];
      }
    }),
    waitForTimeout: async () => {}
  };
  await tiktokUi.verifyTikTokScheduledRow(page, target);
  assert.equal(reads, 2);
});

test("new Clipsmith bridge defaults include TikTok", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "autosocial-tiktok-bridge-"));
  try {
    const bridge = new ClipsmithBridge({ configPath: path.join(folder, "missing.json") });
    assert.deepEqual(bridge.config.targetPlatforms, ["youtube", "facebook", "tiktok"]);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test("TikTok browser queue schedules one video per tick and holds an unconfirmed upload", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "autosocial-tiktok-queue-"));
  try {
    const db = new Database(path.join(folder, "db.json"));
    db.updateScheduleConfig({ autoPlatforms: ["tiktok"], isPaused: false });
    const now = Date.now();
    const items = [];
    for (let i = 0; i < 3; i++) {
      const video = db.addVideo({ title: `TikTok ${i}`, filePath: __filename });
      const slotTime = new Date(now + (2 + i) * 24 * 60 * 60 * 1000).toISOString();
      items.push(db.addToQueue({ videoId: video.id, platform: "tiktok", slotTime, slotDate: slotTime.slice(0, 10) }));
    }
    let uploads = 0;
    const runner = new QueueRunner({ dbInstance: db, tiktokService: {
      getLoginSessionStatus: async () => ({ saved: true }),
      postSingleVideo: async ({ publishAt }) => {
        uploads++;
        return { ok: true, scheduled: true, publishAt, platformState: "schedule_accepted" };
      }
    } });
    await runner.processPlatformQueue("default", "tiktok");
    assert.equal(uploads, 1);
    assert.equal(db.getQueueItemById(items[0].id).status, "Scheduled");
    db.updateQueueItem(items[1].id, { status: "Uploaded", platformPostId: null });
    const blocked = await runner.processPlatformQueue("default", "tiktok");
    assert.equal(blocked.reason, "earlier_native_upload_unconfirmed");
    assert.equal(uploads, 1);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test("TikTok queue starts while Facebook is still processing", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "autosocial-parallel-platforms-"));
  try {
    const db = new Database(path.join(folder, "db.json"));
    db.updateScheduleConfig({ autoPlatforms: ["facebook", "tiktok"], isPaused: false });
    const runner = new QueueRunner({ dbInstance: db });
    let finishFacebook;
    let tiktokStarted = false;
    runner.processPlatformQueue = async (_accountId, platform) => {
      if (platform === "facebook") await new Promise(resolve => { finishFacebook = resolve; });
      if (platform === "tiktok") tiktokStarted = true;
    };
    const tick = runner.tick();
    assert.equal(tiktokStarted, true);
    finishFacebook();
    await tick;
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});
