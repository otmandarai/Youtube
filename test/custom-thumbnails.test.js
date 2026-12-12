const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Database } = require("../src/database");
const { QueueRunner } = require("../src/queue-runner");
const { THUMB_DIR } = require("../src/video-library");
const { requireThumbnail, uploadCustomCover, __test: coverUi } = require("../src/custom-cover-ui");
const facebookPostService = require("../src/facebook-post-service");
const tiktokPostService = require("../src/tiktok-post-service");
const youtubePostService = require("../src/youtube-post-service");

test("the queued Reel receives its own thumbnail path before scheduling", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "autosocial-cover-"));
  let thumbnailPath;
  try {
    const localDb = new Database(path.join(folder, "db.json"));
    const videoPath = path.join(folder, "clip.mp4");
    fs.writeFileSync(videoPath, "video fixture");
    const video = localDb.addVideo({ title: "Cover test", filePath: videoPath });
    thumbnailPath = path.join(THUMB_DIR, `${video.id}.jpg`);
    fs.writeFileSync(thumbnailPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const slotTime = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    const item = localDb.addToQueue({ videoId: video.id, platform: "facebook", slotTime, slotDate: slotTime.slice(0, 10) });
    let received;
    const runner = new QueueRunner({ dbInstance: localDb, facebookService: {
      postSingleVideo: async args => {
        received = args;
        return { ok: true, scheduled: true, publishAt: slotTime, platformState: "scheduled_verified", thumbnailSelected: true };
      }
    } });
    const result = await runner.attemptNativeSchedule(item);
    assert.equal(result.ok, true);
    assert.equal(received.thumbnailPath, thumbnailPath);
    assert.equal(localDb.getQueueItemById(item.id).thumbnailStatus, "selected_in_composer");
  } finally {
    if (thumbnailPath) fs.rmSync(thumbnailPath, { force: true });
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("Facebook cover selection ignores the Add Photos file input", async () => {
  const scope = details => ({ locator: () => ({
    evaluateAll: async () => details,
    nth: index => ({ index })
  }) });
  const photoOnly = await coverUi.findImageInput([scope([
    { index: 0, accept: "image/*", context: "Add Photos" }
  ])], "facebook");
  assert.equal(photoOnly, null);
  const cover = await coverUi.findImageInput([scope([
    { index: 0, accept: "image/*", context: "Add Photos" },
    { index: 1, accept: "image/jpeg", context: "Thumbnail Upload Image" }
  ])], "facebook");
  assert.deepEqual(cover, { index: 1 });
  const unrelatedTikTokImage = await coverUi.findImageInput([scope([
    { index: 0, accept: "image/*", context: "Profile photo" }
  ])], "tiktok");
  assert.equal(unrelatedTikTokImage, null);
});

test("Facebook opens Upload image tab then uses its blue Thumbnail upload", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "autosocial-fb-cover-"));
  const thumbnailPath = path.join(folder, "cover.jpg");
  fs.writeFileSync(thumbnailPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const clicks = [];
  let selectedPath = null;
  const tab = { isVisible: async () => true, click: async () => { clicks.push("tab"); } };
  const blue = { isVisible: async () => true, click: async () => { clicks.push("blue"); } };
  const page = {
    frames: () => [],
    locator: selector => selector === 'input[type="file"]' ? {
      evaluateAll: async () => []
    } : { innerText: async () => "Thumbnail Upload image" },
    getByText: pattern => String(pattern).includes("thumbnail|miniature") ? {
      first: () => ({ isVisible: async () => true })
    } : {
      first: () => tab,
      last: () => blue,
      count: async () => 3
    },
    getByRole: role => role === "dialog" ? { count: async () => 0 } : null,
    waitForEvent: async () => ({ setFiles: async value => { selectedPath = value; } }),
    waitForTimeout: async () => {}
  };
  try {
    const result = await uploadCustomCover(page, thumbnailPath, "facebook");
    assert.deepEqual(clicks, ["tab", "blue"]);
    assert.equal(selectedPath, thumbnailPath);
    assert.equal(result.selected, true);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("a missing thumbnail is rejected before a platform upload starts", () => {
  assert.throws(() => requireThumbnail(null, "Facebook"), /thumbnail JPG is missing/);
});

test("all three platforms stop before video upload when the thumbnail is missing", async () => {
  const videoPath = __filename;
  const youtube = await youtubePostService.postSingleVideo({ videoPath, thumbnailPath: null });
  const facebook = await facebookPostService.postSingleVideo({ videoPath, thumbnailPath: null });
  const tiktok = await tiktokPostService.postSingleVideo({ videoPath, thumbnailPath: null });
  assert.equal(youtube.ok, false);
  assert.equal(facebook.ok, false);
  assert.equal(tiktok.ok, false);
  assert.match(youtube.error, /thumbnail file is missing/);
  assert.match(facebook.error, /thumbnail file is missing/);
  assert.match(tiktok.error, /thumbnail JPG is missing/);
});

test("YouTube chooses its cover in Chrome without clicking the video Save button", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "autosocial-yt-cover-"));
  const thumbnailPath = path.join(folder, "cover.jpg");
  fs.writeFileSync(thumbnailPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  let selectedPath = null;
  let globalSaveClicks = 0;
  const imageInput = {
    setInputFiles: async value => { selectedPath = value; },
    evaluate: async () => true
  };
  const page = {
    frames: () => [],
    locator: selector => selector === 'input[type="file"]' ? {
      evaluateAll: async () => [{ index: 0, accept: "image/jpeg", context: "Thumbnail Upload" }],
      nth: () => imageInput
    } : { innerText: async () => "Thumbnail ready" },
    getByRole: role => role === "dialog" ? { count: async () => 0 } : {
      click: async () => { globalSaveClicks += 1; }
    },
    waitForTimeout: async () => {}
  };
  try {
    const result = await uploadCustomCover(page, thumbnailPath, "youtube");
    assert.equal(result.selected, true);
    assert.equal(selectedPath, thumbnailPath);
    assert.equal(globalSaveClicks, 0);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("YouTube clicks Upload file only inside Thumbnail, then selects the image", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "autosocial-yt-tile-"));
  const thumbnailPath = path.join(folder, "cover.jpg");
  fs.writeFileSync(thumbnailPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  let selectedPath = null;
  let clicked = false;
  const page = {
    frames: () => [],
    locator: selector => selector === 'input[type="file"]' ? {
      evaluateAll: async () => []
    } : { innerText: async () => "Thumbnail ready" },
    getByText: () => ({
      count: async () => 1,
      nth: () => ({
        isVisible: async () => true,
        evaluate: async () => "Thumbnail Upload file",
        click: async () => { clicked = true; }
      })
    }),
    getByRole: role => role === "dialog" ? { count: async () => 0 } : {
      click: async () => { throw new Error("Global Save must not be clicked"); }
    },
    waitForEvent: async () => ({ setFiles: async value => { selectedPath = value; } }),
    waitForTimeout: async () => {}
  };
  try {
    const result = await uploadCustomCover(page, thumbnailPath, "youtube");
    assert.equal(clicked, true);
    assert.equal(selectedPath, thumbnailPath);
    assert.equal(result.selected, true);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("YouTube records a cover selected in the composer with a confirmed schedule", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "autosocial-cover-status-"));
  let thumbnailPath;
  try {
    const localDb = new Database(path.join(folder, "db.json"));
    const video = localDb.addVideo({ title: "Cover test", filePath: __filename });
    thumbnailPath = path.join(THUMB_DIR, `${video.id}.jpg`);
    fs.writeFileSync(thumbnailPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const slotTime = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    const item = localDb.addToQueue({ videoId: video.id, platform: "youtube", slotTime, slotDate: slotTime.slice(0, 10) });
    const runner = new QueueRunner({ dbInstance: localDb, youtubeService: {
      postSingleVideo: async args => {
        assert.equal(args.thumbnailPath, thumbnailPath);
        return { ok: true, scheduled: true, publishAt: slotTime,
          platformPostId: "YT_COVER", platformState: "scheduled_verified", thumbnailSelected: true };
      }
    } });
    const result = await runner.attemptNativeSchedule(item);
    assert.equal(result.ok, true);
    const saved = localDb.getQueueItemById(item.id);
    assert.equal(saved.status, "Scheduled");
    assert.equal(saved.thumbnailStatus, "selected_in_composer");
    assert.equal(saved.lastConfirmedPlatformState, "scheduled_verified");
  } finally {
    if (thumbnailPath) fs.rmSync(thumbnailPath, { force: true });
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
