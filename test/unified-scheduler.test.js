const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autosocial-test-sched-"));
const testDbFile = path.join(tmpDir, "autosocial-sched-db.json");

const { Database, WEEKDAYS } = require("../src/database");
const {
  getMoroccoDate,
  DEFAULT_SLOTS,
  getSlotsForDate,
  buildSlotDateTime,
  allocateSlotsForVideos,
  ensureNativeScheduleLeadTime,
  scheduleVideoManually,
  getMonthScheduleCalendar
} = require("../src/scheduler");

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Casablanca timezone calculation returns accurate date and time components", () => {
  const morocco = getMoroccoDate(new Date());
  assert.ok(morocco.year >= 2026);
  assert.ok(morocco.month >= 1 && morocco.month <= 12);
  assert.ok(morocco.day >= 1 && morocco.day <= 31);
  assert.ok(morocco.hour >= 0 && morocco.hour <= 23);
  assert.ok(morocco.minute >= 0 && morocco.minute <= 59);
  assert.match(morocco.offsetString, /^[+-]\d{2}:\d{2}$/);
});

test("Default schedule has four daily Casablanca slot bases", () => {
  assert.strictEqual(DEFAULT_SLOTS.length, 4);
  assert.deepStrictEqual(DEFAULT_SLOTS, [
    "09:00",
    "13:00",
    "17:00",
    "21:00"
  ]);
});

test("Native schedule moves to the next slot at the 30-minute boundary and cascades younger videos", () => {
  const localDb = new Database(path.join(tmpDir, "native-thirty-minute-db.json"));
  const date = "2027-06-01";
  const slot13 = new Date(buildSlotDateTime(date, "13:00")).toISOString();
  const slot17 = new Date(buildSlotDateTime(date, "17:00")).toISOString();
  const slot21 = new Date(buildSlotDateTime(date, "21:00")).getTime();
  const firstVideo = localDb.addVideo({ title: "First", filePath: "first.mp4" });
  const secondVideo = localDb.addVideo({ title: "Second", filePath: "second.mp4" });
  const first = localDb.addToQueue({ videoId: firstVideo.id, platform: "youtube", slotDate: date, slotIndex: 1, slotTime: slot13 });
  const second = localDb.addToQueue({ videoId: secondVideo.id, platform: "youtube", slotDate: date, slotIndex: 2, slotTime: slot17 });

  const thirtyMinutesAndOneSecond = new Date(buildSlotDateTime(date, "12:29")).getTime() + 59 * 1000;
  assert.strictEqual(ensureNativeScheduleLeadTime({ itemId: first.id, nowMs: thirtyMinutesAndOneSecond, dbInstance: localDb }).slotTime, slot13);

  const exactlyThirtyMinutes = new Date(buildSlotDateTime(date, "12:30")).getTime();
  const moved = ensureNativeScheduleLeadTime({ itemId: first.id, nowMs: exactlyThirtyMinutes, dbInstance: localDb });
  assert.strictEqual(moved.slotTime, slot17);
  assert.strictEqual(moved.rescheduledFrom, slot13);
  assert.strictEqual(localDb.getQueueItemById(second.id).slotIndex, 3);
  assert.ok(new Date(localDb.getQueueItemById(second.id).slotTime).getTime() >= slot21);
});

test("Strict FIFO ordering: oldest video always scheduled before newer videos regardless of filename or input order", () => {
  const localDb = new Database(testDbFile);
  const v1 = localDb.addVideo({ title: "Zebra First Arrived", filePath: "z_first.mp4" });
  const v2 = localDb.addVideo({ title: "Alpha Second Arrived", filePath: "a_second.mp4" });
  const v3 = localDb.addVideo({ title: "Middle Third Arrived", filePath: "m_third.mp4" });

  assert.strictEqual(v1.sequenceNumber < v2.sequenceNumber, true);
  assert.strictEqual(v2.sequenceNumber < v3.sequenceNumber, true);

  // Even if passed in reverse order, allocateSlotsForVideos enforces FIFO sequenceNumber
  const res = allocateSlotsForVideos({
    videoIds: [v3.id, v1.id, v2.id],
    accountId: "default",
    platform: "youtube",
    startFromDate: "2027-01-10",
    dbInstance: localDb
  });

  assert.strictEqual(res.scheduledItems.length, 3);
  assert.strictEqual(res.scheduledItems[0].videoId, v1.id);
  assert.strictEqual(res.scheduledItems[1].videoId, v2.id);
  assert.strictEqual(res.scheduledItems[2].videoId, v3.id);
});

test("30-day schedule overflow test: 220 videos fill 30 days (120 slots) and roll over", () => {
  const localDb = new Database(path.join(tmpDir, "overflow-db.json"));
  const videoIds = [];
  for (let i = 1; i <= 220; i++) {
    const v = localDb.addVideo({
      title: `Overflow Video #${i}`,
      filePath: `C:\\dummy\\v_${i}.mp4`
    });
    videoIds.push(v.id);
  }

  const result = allocateSlotsForVideos({
    videoIds,
    accountId: "default",
    platform: "facebook",
    allowDuplicates: true,
    startFromDate: "2027-02-01",
    dbInstance: localDb
  });

  assert.strictEqual(result.scheduledItems.length, 220);

  const cal = getMonthScheduleCalendar({
    accountId: "default",
    platform: "facebook",
    startFromDate: "2027-02-01",
    days: 30,
    dbInstance: localDb
  });

  assert.strictEqual(cal.totalSlots, 120);
  assert.strictEqual(cal.bookedSlots, 120);
  assert.strictEqual(cal.freeSlots, 0);

  // Four slots per day remain in FIFO order after the first 30 days.
  const day31Items = result.scheduledItems.filter(q => q.slotDate === "2027-03-03");
  const day32Items = result.scheduledItems.filter(q => q.slotDate === "2027-03-04");
  assert.strictEqual(day31Items.length, 4);
  assert.strictEqual(day32Items.length, 4);
});

test("Manual per-video scheduling combines cleanly with auto-scheduling without overwriting confirmed slots", () => {
  const localDb = new Database(path.join(tmpDir, "manual-combo-db.json"));
  const vManual = localDb.addVideo({ title: "Manual Primetime", filePath: "m.mp4" });
  const vAuto1 = localDb.addVideo({ title: "Auto 1", filePath: "a1.mp4" });
  const vAuto2 = localDb.addVideo({ title: "Auto 2", filePath: "a2.mp4" });

  // Manually reserve 09:00 on 2027-03-01 and mark Scheduled (confirmed by platform)
  const manualItem = scheduleVideoManually({
    videoId: vManual.id,
    accountId: "default",
    platform: "youtube",
    dateStr: "2027-03-01",
    timeStr: "09:00",
    dbInstance: localDb
  });
  localDb.updateQueueItem(manualItem.id, { status: "Scheduled", nativeScheduled: true, archived: true });

  // Auto-schedule remaining videos starting same day: skip 09:00 and use 13:00 & 17:00.
  const autoRes = allocateSlotsForVideos({
    videoIds: [vAuto1.id, vAuto2.id],
    accountId: "default",
    platform: "youtube",
    startFromDate: "2027-03-01",
    dbInstance: localDb
  });

  assert.strictEqual(autoRes.scheduledItems.length, 2);
  assert.strictEqual(autoRes.scheduledItems[0].slotIndex, 1);
  assert.strictEqual(autoRes.scheduledItems[1].slotIndex, 2);

  // Confirmed manual item must remain untouched
  const checkManual = localDb.getQueueItemById(manualItem.id);
  assert.strictEqual(checkManual.status, "Scheduled");
  assert.strictEqual(checkManual.archived, true);
});

test("Weekly schedule covers all 7 days with 4 slots/day and clearAllContent preserves OAuth/accounts", () => {
  const localDb = new Database(path.join(tmpDir, "weekly-clear-db.json"));
  const cfg = localDb.getScheduleConfig();
  assert.strictEqual(WEEKDAYS.length, 7);
  for (const day of WEEKDAYS) {
    assert.deepStrictEqual(cfg.weeklySchedule[day], DEFAULT_SLOTS);
  }
  assert.deepStrictEqual(getSlotsForDate("2027-04-05", cfg), DEFAULT_SLOTS); // Monday
  assert.deepStrictEqual(getSlotsForDate("2027-04-11", cfg), DEFAULT_SLOTS); // Sunday

  localDb.saveOAuthRecord("default", "youtube", { accessToken: "keep_tok", expiresAt: Date.now() + 3600000 });
  const v = localDb.addVideo({ title: "Temp", filePath: "t.mp4" });
  localDb.addToQueue({ videoId: v.id, platform: "youtube", slotTime: "2027-04-05T08:00:00+01:00", slotDate: "2027-04-05", slotIndex: 0 });

  const cleared = localDb.clearAllContent();
  assert.strictEqual(cleared.clearedVideos, 1);
  assert.strictEqual(cleared.clearedQueue, 1);
  assert.strictEqual(localDb.getVideos().length, 0);
  assert.strictEqual(localDb.getQueue().length, 0);
  assert.strictEqual(localDb.data.nextVideoSeq, 1);
  // OAuth must still be preserved
  assert.strictEqual(localDb.getOAuthRecord("default", "youtube").accessToken, "keep_tok");
});
