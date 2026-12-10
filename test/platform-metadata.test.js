const test = require("node:test");
const assert = require("node:assert/strict");
const { refreshQueueItemMetadata, fetchMetadata } = require("../src/platform-metadata");
const { QueueRunner } = require("../src/queue-runner");
const { Database } = require("../src/database");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("missing TikTok API credentials leave browser scheduling and archive state untouched", async () => {
  const item = { id: "q1", accountId: "acct", platform: "tiktok", platformPostId: "123456789", status: "Scheduled", archived: true };
  let mutations = 0;
  const dbInstance = {
    getQueueItemById: () => item,
    getOAuthRecord: () => null,
    updateQueueItem: () => { mutations++; }
  };
  const result = await refreshQueueItemMetadata(item.id, { dbInstance });
  assert.deepEqual(result, { available: false, reason: "api_not_connected" });
  assert.equal(mutations, 0);
  assert.equal(item.archived, true);
});

test("a confirmed YouTube schedule archives the local row without changing its schedule", async () => {
  const item = { id: "q2", accountId: "acct", platform: "youtube", platformPostId: "M8mQv_9Nmzo", status: "Scheduled", slotTime: "2026-12-15T09:00:00Z", archived: false };
  let updates;
  const dbInstance = {
    getQueueItemById: () => item,
    getOAuthRecord: () => ({ accessToken: "placeholder" }),
    updateQueueItem: (_id, value) => { updates = value; }
  };
  const fetchImpl = async () => ({ ok: true, json: async () => ({ items: [{ status: { privacyStatus: "private", publishAt: item.slotTime }, statistics: { viewCount: "42" } }] }) });
  const result = await refreshQueueItemMetadata(item.id, { dbInstance, oauth: { ensureValidToken: async () => "placeholder" }, fetchImpl });
  assert.equal(result.state, "scheduled");
  assert.equal(result.views, 42);
  assert.equal(updates.archived, true);
  assert.equal(updates.slotTime, undefined);
  assert.equal(updates.status, undefined);
});

test("an API-confirmed public video repairs an uncertain uploaded queue state", async () => {
  const item = { id: "q-public", accountId: "acct", platform: "youtube", platformPostId: "M8mQv_9Nmzo",
    status: "Uploaded", archived: false };
  let updates;
  const dbInstance = {
    getQueueItemById: () => item,
    getOAuthRecord: () => ({ accessToken: "placeholder" }),
    updateQueueItem: (_id, value) => { updates = value; }
  };
  const fetchImpl = async () => ({ ok: true, json: async () => ({ items: [{ status: { privacyStatus: "public" } }] }) });
  await refreshQueueItemMetadata(item.id, { dbInstance, oauth: { ensureValidToken: async () => "placeholder" }, fetchImpl });
  assert.equal(updates.status, "Published");
  assert.equal(updates.archived, true);
  assert.equal(updates.slotTime, undefined);
});

test("TikTok video query reads views without any publishing API call", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    return { ok: true, json: async () => ({ error: { code: "ok" }, data: { videos: [{ id: "123456789", view_count: 125 }] } }) };
  };
  const result = await fetchMetadata("tiktok", "123456789", "token", null, fetchImpl);
  assert.equal(result.state, "published");
  assert.equal(result.views, 125);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v2\/video\/query\//);
});

test("TikTok and Instagram browser schedules do not require API tokens", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "autosocial-browser-schedule-"));
  try {
    const localDb = new Database(path.join(folder, "db.json"));
    const video = localDb.addVideo({ title: "Browser schedule", filePath: __filename });
    const slotTime = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    const calls = [];
    const service = platform => ({ postSingleVideo: async ({ publishAt }) => {
      calls.push(platform);
      return { ok: true, scheduled: true, publishAt, platformState: "schedule_accepted" };
    } });
    const runner = new QueueRunner({
      dbInstance: localDb,
      tiktokService: service("tiktok"),
      instagramService: service("instagram"),
      oauthManager: { getStatus: async () => { throw new Error("API must not be checked"); } }
    });
    for (const platform of ["tiktok", "instagram"]) {
      const item = localDb.addToQueue({ videoId: video.id, platform, slotTime, slotDate: slotTime.slice(0, 10) });
      const result = await runner.attemptNativeSchedule(item);
      assert.equal(result.ok, true);
      assert.equal(localDb.getQueueItemById(item.id).status, "Scheduled");
    }
    assert.deepEqual(calls, ["tiktok", "instagram"]);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("Instagram API links a uniquely matching published Reel to a scheduled row", async () => {
  const slotTime = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const item = { id: "q3", accountId: "acct", platform: "instagram", videoId: "v3", platformPostId: null,
    status: "Scheduled", slotTime, archived: false };
  let updates;
  const dbInstance = {
    getQueueItemById: () => item,
    getVideoById: () => ({ title: "A unique Reel" }),
    getOAuthRecord: () => ({ accessToken: "placeholder", profile: { igUserId: "123456789" } }),
    updateQueueItem: (_id, value) => { updates = value; }
  };
  const fetchImpl = async url => {
    const pathname = new URL(url).pathname;
    const body = pathname.endsWith("/media")
      ? { data: [{ id: "987654321", caption: "A unique Reel", timestamp: slotTime }] }
      : pathname.endsWith("/insights")
        ? { data: [{ name: "views", values: [{ value: 78 }] }] }
        : { id: "987654321", permalink: "https://www.instagram.com/reel/example/" };
    return { ok: true, json: async () => body };
  };
  const result = await refreshQueueItemMetadata(item.id, { dbInstance,
    oauth: { ensureValidToken: async () => "placeholder" }, fetchImpl });
  assert.equal(result.state, "published");
  assert.equal(result.views, 78);
  assert.equal(updates.platformPostId, "987654321");
  assert.equal(updates.archived, true);
});
