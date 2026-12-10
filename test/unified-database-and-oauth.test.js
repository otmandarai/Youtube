const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autosocial-test-db-"));
const testDbFile = path.join(tmpDir, "autosocial-test-db.json");
process.env.AUTOSOCIAL_DB_FILE = testDbFile;

const { db, Database, QUEUE_STATES } = require("../src/database");
const { oauthManager } = require("../src/oauth");
const { isEncrypted, decryptSecret, sanitizeProfileForClient } = require("../src/secure-storage");

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Video state tracking supports all 6 required states (Pending, Uploading, Uploaded, Scheduled, Published, Failed)", () => {
  const expectedStates = ["Pending", "Uploading", "Uploaded", "Scheduled", "Published", "Failed"];
  assert.deepStrictEqual(QUEUE_STATES, expectedStates);

  const v = db.addVideo({ title: "State Tracker Test", filePath: "test.mp4" });
  const q = db.addToQueue({
    videoId: v.id,
    platform: "youtube",
    slotTime: "2026-12-01T08:00:00+01:00",
    slotDate: "2026-12-01",
    slotIndex: 0,
    status: "Pending"
  });

  assert.strictEqual(q.status, "Pending");

  for (const s of expectedStates) {
    const updated = db.updateQueueItem(q.id, { status: s });
    assert.strictEqual(updated.status, s);
  }

  assert.throws(() => db.updateQueueItem(q.id, { status: "InvalidState" }));

  const final = db.getQueueItemById(q.id);
  assert.ok(final.history.length >= expectedStates.length);
});

test("Deduplication prevents posting same video twice to same account/platform", () => {
  const v = db.addVideo({ title: "Dedup Test", filePath: "dedup.mp4" });

  assert.strictEqual(db.hasBeenPosted(v.id, "default", "instagram"), false);
  db.recordVideoPost(v.id, "default", "instagram", "https://instagram.com/p/test123", "post_123");

  assert.strictEqual(db.hasBeenPosted(v.id, "default", "instagram"), true);
  assert.strictEqual(db.hasBeenPosted(v.id, "default", "youtube"), false);
  assert.strictEqual(db.hasBeenPosted(v.id, "brand_2", "instagram"), false);
});

test("OAuth manager encrypts tokens via Windows DPAPI and strips secrets from client status", async () => {
  const platforms = ["youtube", "facebook", "instagram", "tiktok"];

  for (const p of platforms) {
    const prov = oauthManager.getProvider(p);
    assert.ok(prov, `Provider for ${p} must be registered`);

    db.saveOAuthRecord("test_account", p, {
      accessToken: `secret_token_${p}_123`,
      refreshToken: `secret_refresh_${p}_456`,
      expiresAt: Date.now() + 3600000,
      profile: {
        name: `Test ${p} Account`,
        id: `id_${p}`,
        pageId: p === "facebook" ? "pg_1" : undefined,
        pageAccessToken: p === "facebook" ? "fb_page_secret_tok" : undefined,
        availablePages: p === "facebook" ? [{ id: "pg_1", name: "Page 1", accessToken: "fb_page_secret_tok" }] : undefined
      }
    });

    // On disk (raw), tokens must be encrypted
    const raw = db.getRawOAuthRecord("test_account", p);
    assert.ok(isEncrypted(raw.accessToken), `Access token for ${p} must be encrypted on disk`);
    assert.ok(isEncrypted(raw.refreshToken), `Refresh token for ${p} must be encrypted on disk`);
    assert.notStrictEqual(raw.accessToken, `secret_token_${p}_123`);
    assert.strictEqual(decryptSecret(raw.accessToken), `secret_token_${p}_123`);

    if (p === "facebook") {
      assert.ok(isEncrypted(raw.profile.pageAccessToken), "Facebook pageAccessToken must be encrypted on disk");
    }

    // Client status must NOT expose tokens
    const status = await oauthManager.getStatus("test_account", p);
    assert.strictEqual(status.connected, true);
    assert.strictEqual(status.profile.name, `Test ${p} Account`);
    assert.strictEqual(status.accessToken, undefined);
    assert.strictEqual(status.profile.pageAccessToken, undefined);
    if (status.profile.availablePages) {
      assert.strictEqual(status.profile.availablePages[0].accessToken, undefined);
    }

    // Verify persistence across AutoSocial restart
    const reloadedDb = new Database(testDbFile);
    const decrypted = reloadedDb.getOAuthRecord("test_account", p);
    assert.strictEqual(decrypted.accessToken, `secret_token_${p}_123`);
    assert.strictEqual(decrypted.refreshToken, `secret_refresh_${p}_456`);

    const disconnected = oauthManager.disconnect("test_account", p);
    assert.strictEqual(disconnected, true);
  }

  const safeProf = sanitizeProfileForClient({ id: "1", accessToken: "x", pageAccessToken: "y" });
  assert.strictEqual(safeProf.accessToken, undefined);
  assert.strictEqual(safeProf.pageAccessToken, undefined);
});
