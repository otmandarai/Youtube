const { db: defaultDb, DEFAULT_SLOTS, WEEKDAYS } = require("./database");

const TIMEZONE = "Africa/Casablanca";
const DEFAULT_HORIZON_DAYS = 30;

function getWeekdayKey(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  // getUTCDay(): 0 = Sunday, 1 = Monday ... 6 = Saturday
  const jsDay = dt.getUTCDay();
  const idx = jsDay === 0 ? 6 : jsDay - 1;
  return WEEKDAYS[idx];
}

function getSlotsForDate(dateStr, config = {}) {
  const dayKey = getWeekdayKey(dateStr);
  const weekly = config.weeklySchedule;
  if (weekly && Array.isArray(weekly[dayKey]) && weekly[dayKey].length > 0) {
    return weekly[dayKey];
  }
  return (config.slots && config.slots.length) ? config.slots : DEFAULT_SLOTS;
}

/**
 * Get current Moroccan local time components
 */
function getMoroccoDate(date = new Date()) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });

  const parts = formatter.formatToParts(date);
  const map = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }

  const offsetString = formatOffsetFromDate(date);

  return {
    year: parseInt(map.year, 10),
    month: parseInt(map.month, 10),
    day: parseInt(map.day, 10),
    hour: parseInt(map.hour === "24" ? "00" : map.hour, 10),
    minute: parseInt(map.minute, 10),
    second: parseInt(map.second, 10),
    dateString: `${map.year}-${map.month}-${map.day}`,
    timeString: `${map.hour === "24" ? "00" : map.hour}:${map.minute}`,
    offsetString
  };
}

function getTzParts(date) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
  const map = {};
  for (const p of formatter.formatToParts(date)) {
    map[p.type] = p.value;
  }
  const h = map.hour === "24" ? "00" : map.hour;
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(h),
    minute: Number(map.minute),
    second: Number(map.second)
  };
}

function formatOffsetMinutes(diffMinutes) {
  const sign = diffMinutes >= 0 ? "+" : "-";
  const absMinutes = Math.abs(diffMinutes);
  const offH = String(Math.floor(absMinutes / 60)).padStart(2, "0");
  const offM = String(absMinutes % 60).padStart(2, "0");
  return `${sign}${offH}:${offM}`;
}

function formatOffsetFromDate(date) {
  const parts = getTzParts(date);
  const wallAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  const diffMinutes = Math.round((wallAsUtc - date.getTime()) / 60000);
  return formatOffsetMinutes(diffMinutes);
}

/**
 * Compute accurate Africa/Casablanca offset (e.g. +01:00 or +00:00) for a target date & time
 */
function getMoroccoOffsetForDate(dateStr, timeStr = "12:00") {
  const [y, m, d] = dateStr.split("-").map(Number);
  const [hh, mm] = timeStr.split(":").map(Number);
  const desiredUtcWall = Date.UTC(y, m - 1, d, hh, mm, 0);

  // Two-pass fixed-point to handle DST/Ramadan transitions cleanly
  let guess = desiredUtcWall;
  for (let i = 0; i < 2; i++) {
    const parts = getTzParts(new Date(guess));
    const gotWall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0);
    const offsetMs = gotWall - guess;
    guess = desiredUtcWall - offsetMs;
  }

  return formatOffsetFromDate(new Date(guess));
}

/**
 * Format a slot into an ISO string with Morocco timezone offset
 */
function buildSlotDateTime(dateStr, slotTimeStr, offsetStr = null) {
  const off = offsetStr || getMoroccoOffsetForDate(dateStr, slotTimeStr);
  return `${dateStr}T${slotTimeStr}:00${off}`;
}

/**
 * Add days to YYYY-MM-DD
 */
function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  const yOut = dt.getUTCFullYear();
  const mOut = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dOut = String(dt.getUTCDate()).padStart(2, "0");
  return `${yOut}-${mOut}-${dOut}`;
}

/**
 * Compare two times "HH:MM"
 */
function timeToMinutes(t) {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
}

function normalizeTimeString(timeStr) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(timeStr || "").trim());
  if (!match) {
    throw new Error(`Invalid time "${timeStr}". Use HH:MM (24h).`);
  }
  return `${match[1].padStart(2, "0")}:${match[2]}`;
}

function normalizeDateString(dateStr) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || "").trim());
  if (!match) {
    throw new Error(`Invalid date "${dateStr}". Use YYYY-MM-DD.`);
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

/**
 * Distribute a batch of video IDs onto the 7-slot Morocco calendar in strict FIFO order.
 *
 * - Sorts videos by monotonic sequenceNumber ascending (oldest imported first)
 * - Respects already-confirmed Scheduled/Published items & manual schedules
 * - Prevents newer videos from jumping ahead of older Pending videos
 * - Extends seamlessly beyond 30 days when slots fill up
 */
function allocateSlotsForVideos({
  videoIds,
  accountId,
  platform,
  allowDuplicates = false,
  startFromDate = null,
  contentType = null,
  dbInstance = defaultDb
}) {
  const config = dbInstance.getScheduleConfig();
  const slots = (config.slots && config.slots.length) ? config.slots : DEFAULT_SLOTS;
  const now = new Date();
  const nowMorocco = getMoroccoDate(now);

  // Active statuses that hold a slot reservation (Scheduled & Published are immutable)
  const activeStatuses = new Set(["Pending", "Uploading", "Uploaded", "Scheduled", "Published"]);
  const allPlatformQueue = dbInstance.getQueue({ accountId, platform });
  const existingQueue = allPlatformQueue.filter(
    item => activeStatuses.has(item.status)
  );
  const permanentlyFailedVideoIds = new Set(allPlatformQueue
    .filter(item => item.status === "Failed" && item.failureKind === "permanent")
    .map(item => String(item.videoId)));

  const bookedSlotsByDate = {};
  const bookedTimestamps = new Set();
  for (const item of existingQueue) {
    if (!bookedSlotsByDate[item.slotDate]) {
      bookedSlotsByDate[item.slotDate] = new Set();
    }
    if (typeof item.slotIndex === "number" && item.slotIndex >= 0) {
      bookedSlotsByDate[item.slotDate].add(item.slotIndex);
    }
    const tsMs = new Date(item.slotTime).getTime();
    if (!Number.isNaN(tsMs)) {
      bookedTimestamps.add(tsMs);
    }
  }

  // Sort requested videos strictly by FIFO sequenceNumber ascending (oldest arrival first)
  const orderedVideoEntries = videoIds
    .map(id => ({ id, video: dbInstance.getVideoById(id) }))
    .sort((a, b) => {
      const seqA = a.video ? (a.video.sequenceNumber || 0) : Number.MAX_SAFE_INTEGER;
      const seqB = b.video ? (b.video.sequenceNumber || 0) : Number.MAX_SAFE_INTEGER;
      return seqA - seqB;
    });
  const requestedVideoIds = new Set(videoIds.map(String));

  let currentDate = startFromDate || nowMorocco.dateString;
  const currentMinutes = timeToMinutes(
    `${String(nowMorocco.hour).padStart(2, "0")}:${String(nowMorocco.minute).padStart(2, "0")}`
  );
  const scheduledItems = [];
  const skippedVideos = [];

  for (const entry of orderedVideoEntries) {
    const { id: videoId, video } = entry;
    if (!video) {
      skippedVideos.push({ videoId, reason: "Video not found in library" });
      continue;
    }

    if (!allowDuplicates && dbInstance.hasBeenPosted(videoId, accountId, platform)) {
      skippedVideos.push({
        videoId,
        title: video.title,
        reason: `Video already posted to ${platform} on this account`
      });
      continue;
    }

    const olderUnqueued = dbInstance.getVideos({ order: "fifo" }).find(candidate =>
      (candidate.sequenceNumber || 0) < (video.sequenceNumber || 0) &&
      !dbInstance.hasBeenPosted(candidate.id, accountId, platform) &&
      !existingQueue.some(q => q.videoId === candidate.id) &&
      !permanentlyFailedVideoIds.has(String(candidate.id)) &&
      !requestedVideoIds.has(candidate.id)
    );
    if (olderUnqueued) {
      skippedVideos.push({
        videoId,
        title: video.title,
        reason: `Older FIFO video #${olderUnqueued.sequenceNumber} must be scheduled first`
      });
      continue;
    }

    // Also skip if already actively queued for this account + platform unless allowDuplicates
    if (!allowDuplicates && existingQueue.some(q => q.videoId === videoId)) {
      skippedVideos.push({
        videoId,
        title: video.title,
        reason: `Video is already queued or scheduled on ${platform}`
      });
      continue;
    }

    // FIFO guard: cannot jump ahead of any older Pending/Uploading video on this account/platform
    let minAllowedTimestamp = 0;
    for (const q of existingQueue) {
      if (["Pending", "Uploading", "Uploaded", "Scheduled"].includes(q.status) && (q.sequenceNumber || 0) < (video.sequenceNumber || 0)) {
        const qMs = new Date(q.slotTime).getTime();
        if (!Number.isNaN(qMs) && qMs > minAllowedTimestamp) {
          minAllowedTimestamp = qMs;
        }
      }
    }

    let searchDate = currentDate;
    let slotFound = false;
    let daysSearched = 0;

    while (!slotFound && daysSearched < 365) {
      if (!bookedSlotsByDate[searchDate]) {
        bookedSlotsByDate[searchDate] = new Set();
      }

      const daySlots = getSlotsForDate(searchDate, config);
      for (let sIdx = 0; sIdx < daySlots.length; sIdx++) {
        const slotTimeStr = daySlots[sIdx];
        const slotMins = timeToMinutes(slotTimeStr);

        const isToday = (searchDate === nowMorocco.dateString);
        const minLeadMs = ["youtube", "facebook", "tiktok", "instagram"].includes(platform) ? 30 * 60 * 1000 : 5 * 60 * 1000;
        const isBooked = bookedSlotsByDate[searchDate].has(sIdx);

        const baseSlotTime = buildSlotDateTime(searchDate, slotTimeStr);
        const jitterMinutes = Math.floor(Math.random() * 20) + 1;
        const slotMs = new Date(baseSlotTime).getTime() + jitterMinutes * 60 * 1000;
        const isPast = isToday && new Date(baseSlotTime).getTime() <= now.getTime() + minLeadMs;
        const isoSlotTime = new Date(slotMs).toISOString();
        const isTimestampTaken = bookedTimestamps.has(slotMs);
        const violatesFifo = minAllowedTimestamp > 0 && slotMs < minAllowedTimestamp;

        if (!isPast && !isBooked && !isTimestampTaken && !violatesFifo) {
          bookedSlotsByDate[searchDate].add(sIdx);
          bookedTimestamps.add(slotMs);

          const qItem = dbInstance.addToQueue({
            videoId,
            sequenceNumber: video.sequenceNumber,
            accountId,
            platform,
            contentType: contentType || (platform === "facebook" ? "reel" : "video"),
            scheduleMode: "auto",
            baseSlotTime,
            jitterMinutes,
            slotTime: isoSlotTime,
            slotDate: searchDate,
            slotIndex: sIdx,
            status: "Pending"
          });

          existingQueue.push(qItem);
          scheduledItems.push(qItem);
          currentDate = searchDate;
          slotFound = true;
          break;
        }
      }

      if (!slotFound) {
        searchDate = addDays(searchDate, 1);
        daysSearched++;
      }
    }

    if (!slotFound) {
      skippedVideos.push({
        videoId,
        title: video.title,
        reason: "No free slot available within 365-day search window"
      });
    }
  }

  dbInstance.log("info", "scheduler", `Allocated ${scheduledItems.length} videos on ${platform} (FIFO)`, {
    totalRequested: videoIds.length,
    scheduled: scheduledItems.length,
    skipped: skippedVideos.length
  });

  return {
    scheduledItems,
    skippedVideos,
    totalScheduled: scheduledItems.length
  };
}

/**
 * Manually schedule a single video for a specific date and time (Africa/Casablanca).
 */
function scheduleVideoManually({
  videoId,
  accountId,
  platform,
  dateStr,
  timeStr,
  contentType = null,
  customCaption = null,
  allowDuplicate = false,
  dbInstance = defaultDb
}) {
  const video = dbInstance.getVideoById(videoId);
  if (!video) {
    throw new Error(`Video ${videoId} not found in library.`);
  }

  const normalizedDate = normalizeDateString(dateStr);
  const normalizedTime = normalizeTimeString(timeStr);
  const isoSlotTime = buildSlotDateTime(normalizedDate, normalizedTime);
  const slotMs = new Date(isoSlotTime).getTime();
  const nowMs = Date.now();

  if (slotMs <= nowMs + 60 * 1000) {
    throw new Error("Scheduled date/time must be in the future (Africa/Casablanca).");
  }

  if (platform === "facebook" && slotMs < nowMs + 10 * 60 * 1000) {
    throw new Error("Facebook requires scheduled posts to be at least 10 minutes in the future.");
  }

  if (!allowDuplicate && dbInstance.hasBeenPosted(videoId, accountId, platform)) {
    throw new Error(`Video "${video.title}" was already posted to ${platform} on this account.`);
  }

  const activeStatuses = new Set(["Pending", "Uploading", "Uploaded", "Scheduled", "Published"]);
  const existing = dbInstance.getQueue({ accountId, platform }).filter(q => activeStatuses.has(q.status));

  const olderUnqueued = dbInstance.getVideos({ order: "fifo" }).find(candidate =>
    (candidate.sequenceNumber || 0) < (video.sequenceNumber || 0) &&
    !dbInstance.hasBeenPosted(candidate.id, accountId, platform) &&
    !existing.some(q => q.videoId === candidate.id)
  );
  if (olderUnqueued) {
    throw new Error(`FIFO: schedule older video #${olderUnqueued.sequenceNumber} first on ${platform}.`);
  }

  const latestOlderSlot = existing
    .filter(q => (q.sequenceNumber || 0) < (video.sequenceNumber || 0) && ["Pending", "Uploading", "Uploaded", "Scheduled"].includes(q.status))
    .reduce((max, q) => Math.max(max, new Date(q.slotTime).getTime() || 0), 0);
  if (latestOlderSlot && slotMs < latestOlderSlot) {
    throw new Error("FIFO: this video cannot be scheduled before an older video already in the queue.");
  }

  // Prevent overwriting/colliding with an existing confirmed/queued item at the exact same timestamp
  const collision = existing.find(q => new Date(q.slotTime).getTime() === slotMs);
  if (collision) {
    throw new Error(`Time slot ${normalizedDate} ${normalizedTime} is already booked on ${platform}.`);
  }

  const config = dbInstance.getScheduleConfig();
  const slots = getSlotsForDate(normalizedDate, config);
  const matchedIdx = slots.indexOf(normalizedTime);

  const qItem = dbInstance.addToQueue({
    videoId,
    sequenceNumber: video.sequenceNumber,
    accountId,
    platform,
    contentType: contentType || (platform === "facebook" ? "reel" : "video"),
    scheduleMode: "manual",
    slotTime: isoSlotTime,
    slotDate: normalizedDate,
    slotIndex: matchedIdx >= 0 ? matchedIdx : null,
    customCaption: customCaption || null,
    status: "Pending"
  });

  return qItem;
}

/**
 * Get summary of 7-slot schedule for a specific date and platform (or all platforms).
 */
function getDailyScheduleSummary(dateStr, accountId, platform, dbInstance = defaultDb) {
  const config = dbInstance.getScheduleConfig();
  const slots = getSlotsForDate(dateStr, config);
  const filter = { accountId };
  if (platform && platform !== "all") {
    filter.platform = platform;
  }

  const queue = dbInstance.getQueue(filter).filter(q => q.slotDate === dateStr);
  const slotGrid = slots.map((time, index) => {
    const items = queue.filter(q => q.slotIndex === index);
    const primary = items[0] || null;
    const video = primary ? dbInstance.getVideoById(primary.videoId) : null;

    return {
      slotIndex: index,
      time,
      isBooked: items.length > 0,
      bookedCount: items.length,
      queueItem: primary,
      queueItems: items.map(it => ({ ...it, video: dbInstance.getVideoById(it.videoId) })),
      video
    };
  });

  // Include custom-hour manual items (where slotIndex === null)
  const customItems = queue
    .filter(q => q.slotIndex === null || q.slotIndex === undefined)
    .map(it => ({ ...it, video: dbInstance.getVideoById(it.videoId) }));

  return {
    date: dateStr,
    platform: platform || "all",
    accountId,
    slots: slotGrid,
    customItems,
    bookedCount: slotGrid.filter(s => s.isBooked).length,
    totalSlots: slots.length
  };
}

/**
 * Build 30-day Casablanca schedule calendar showing booked and free slots.
 */
function getMonthScheduleCalendar({
  accountId,
  platform = "all",
  startFromDate = null,
  days = DEFAULT_HORIZON_DAYS,
  dbInstance = defaultDb
}) {
  const morocco = getMoroccoDate(new Date());
  const startDate = startFromDate || morocco.dateString;
  const horizon = Math.min(90, Math.max(1, Number(days) || DEFAULT_HORIZON_DAYS));

  const calendarDays = [];
  let totalSlots = 0;
  let totalBookedSlots = 0;
  const statusCounts = {
    Pending: 0,
    Uploading: 0,
    Uploaded: 0,
    Scheduled: 0,
    Published: 0,
    Failed: 0
  };

  for (let i = 0; i < horizon; i++) {
    const dateStr = addDays(startDate, i);
    const daySummary = getDailyScheduleSummary(dateStr, accountId, platform, dbInstance);
    totalSlots += daySummary.totalSlots;
    totalBookedSlots += daySummary.bookedCount;

    for (const slot of daySummary.slots) {
      for (const qi of slot.queueItems) {
        if (statusCounts[qi.status] !== undefined) {
          statusCounts[qi.status] += 1;
        }
      }
    }
    for (const ci of daySummary.customItems) {
      if (statusCounts[ci.status] !== undefined) {
        statusCounts[ci.status] += 1;
      }
    }

    calendarDays.push(daySummary);
  }

  return {
    timezone: TIMEZONE,
    accountId,
    platform,
    startDate,
    days: horizon,
    totalSlots,
    bookedSlots: totalBookedSlots,
    freeSlots: totalSlots - totalBookedSlots,
    statusCounts,
    calendar: calendarDays
  };
}

/**
 * Reconcile expired Pending slots (e.g. after a 24h daily limit cooldown or app restart)
 * while preserving strict FIFO order and never altering confirmed Scheduled/Published items.
 */
function ensureNativeScheduleLeadTime({ itemId, nowMs = Date.now(), dbInstance = defaultDb }) {
  const item = dbInstance.getQueueItemById(itemId);
  if (!item) throw new Error(`Queue item ${itemId} was not found.`);
  if (!["youtube", "facebook", "tiktok", "instagram"].includes(item.platform)) return item;
  if (["Scheduled", "Published"].includes(item.status)) return item;

  const minimumTime = nowMs + 30 * 60 * 1000;
  if (new Date(item.slotTime).getTime() > minimumTime) return item;

  const reserved = dbInstance.getQueue({ accountId: item.accountId, platform: item.platform })
    .filter(q => q.id !== item.id && ["Pending", "Uploading", "Uploaded", "Scheduled", "Published"].includes(q.status));
  const olderTime = Math.max(0, ...reserved
    .filter(q => (q.sequenceNumber || 0) < (item.sequenceNumber || 0))
    .map(q => new Date(q.slotTime).getTime())
    .filter(Number.isFinite));
  const immovable = reserved.filter(q => q.status !== "Pending" ||
    (q.sequenceNumber || 0) < (item.sequenceNumber || 0));
  const startDate = getMoroccoDate(new Date(nowMs)).dateString;
  const config = dbInstance.getScheduleConfig();

  for (let day = 0; day < 365; day++) {
    const date = addDays(startDate, day);
    for (const [slotIndex, slot] of getSlotsForDate(date, config).entries()) {
      const slotTime = new Date(buildSlotDateTime(date, slot)).toISOString();
      const candidateMs = new Date(slotTime).getTime();
      if (candidateMs <= minimumTime || candidateMs <= olderTime) continue;
      if (immovable.some(q => q.slotDate === date && q.slotIndex === slotIndex)) continue;
      const updated = dbInstance.updateQueueItem(item.id, {
        slotTime,
        slotDate: date,
        slotIndex,
        rescheduledFrom: item.slotTime
      });
      dbInstance.log("info", "scheduler", `Moved ${item.platform} #${item.sequenceNumber} from ${item.slotTime} to ${slotTime}; less than 30 minutes remained.`);
      reconcileExpiredPendingSlots({ accountId: item.accountId, platform: item.platform, nowMs, dbInstance });
      return dbInstance.getQueueItemById(updated.id);
    }
  }
  throw new Error(`No ${item.platform} slot is available within 365 days for queue item ${item.id}.`);
}

function reconcileExpiredPendingSlots({
  accountId,
  platform,
  afterDailyLimitPause = false,
  nowMs = Date.now(),
  dbInstance = defaultDb
}) {
  const config = dbInstance.getScheduleConfig();
  const allItems = dbInstance.getQueue({ accountId, platform });
  const lockedStatuses = new Set(["Uploading", "Uploaded", "Scheduled", "Published"]);

  const bookedSlotsByDate = {};
  const bookedTimestamps = new Set();
  for (const item of allItems) {
    if (!lockedStatuses.has(item.status)) continue;
    if (!bookedSlotsByDate[item.slotDate]) bookedSlotsByDate[item.slotDate] = new Set();
    if (typeof item.slotIndex === "number" && item.slotIndex >= 0) {
      bookedSlotsByDate[item.slotDate].add(item.slotIndex);
    }
    const ts = new Date(item.slotTime).getTime();
    if (!Number.isNaN(ts)) bookedTimestamps.add(ts);
  }

  const pendingItems = allItems
    .filter(q => q.status === "Pending")
    .sort((a, b) => {
      const seqDiff = (a.sequenceNumber || 0) - (b.sequenceNumber || 0);
      if (seqDiff !== 0) return seqDiff;
      return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
    });

  if (!pendingItems.length) return { shiftedCount: 0, items: [] };

  const minLeadMs = ["youtube", "facebook", "tiktok", "instagram"].includes(platform)
    ? 30 * 60 * 1000
    : -2 * 60 * 1000;

  let needsCascade = false;
  let prevValidMs = Math.max(0, ...allItems
    .filter(q => lockedStatuses.has(q.status) && (q.sequenceNumber || 0) < (pendingItems[0].sequenceNumber || 0))
    .map(q => new Date(q.slotTime).getTime())
    .filter(Number.isFinite));
  for (const item of pendingItems) {
    const slotMs = new Date(item.slotTime).getTime();
    const isExpired = Number.isNaN(slotMs) || slotMs <= (nowMs + minLeadMs) || (item.pausedByDailyLimit && slotMs <= nowMs + minLeadMs);
    const outOfFifoOrder = prevValidMs > 0 && slotMs <= prevValidMs;
    if (isExpired || outOfFifoOrder) {
      needsCascade = true;
      break;
    }
    prevValidMs = slotMs;
  }

  if (!needsCascade) {
    return { shiftedCount: 0, items: pendingItems };
  }

  const nowMorocco = getMoroccoDate(new Date(nowMs));
  const currentMinutes = timeToMinutes(
    `${String(nowMorocco.hour).padStart(2, "0")}:${String(nowMorocco.minute).padStart(2, "0")}`
  );
  const nativeLeadMs = ["youtube", "facebook", "tiktok", "instagram"].includes(platform) ? 30 * 60 * 1000 : 5 * 60 * 1000;

  let searchDate = nowMorocco.dateString;
  let lastAssignedMs = Math.max(0, ...allItems
    .filter(q => lockedStatuses.has(q.status) && (q.sequenceNumber || 0) < (pendingItems[0].sequenceNumber || 0))
    .map(q => new Date(q.slotTime).getTime())
    .filter(Number.isFinite));
  let shiftedCount = 0;

  for (const item of pendingItems) {
    const itemMs = new Date(item.slotTime).getTime();
    const isStillValidFuture =
      !Number.isNaN(itemMs) &&
      itemMs > (nowMs + nativeLeadMs) &&
      itemMs > lastAssignedMs &&
      !bookedTimestamps.has(itemMs) &&
      !item.pausedByDailyLimit;

    if (isStillValidFuture) {
      if (!bookedSlotsByDate[item.slotDate]) bookedSlotsByDate[item.slotDate] = new Set();
      if (typeof item.slotIndex === "number" && item.slotIndex >= 0) {
        bookedSlotsByDate[item.slotDate].add(item.slotIndex);
      }
      bookedTimestamps.add(itemMs);
      lastAssignedMs = itemMs;
      continue;
    }

    // Find first available future slot strictly >= lastAssignedMs
    let assigned = false;
    let daysSearched = 0;
    while (!assigned && daysSearched < 365) {
      if (!bookedSlotsByDate[searchDate]) bookedSlotsByDate[searchDate] = new Set();
      const daySlots = getSlotsForDate(searchDate, config);

      for (let sIdx = 0; sIdx < daySlots.length; sIdx++) {
        const slotTimeStr = daySlots[sIdx];
        const slotMins = timeToMinutes(slotTimeStr);
        const isToday = (searchDate === nowMorocco.dateString);
        const baseSlotTime = buildSlotDateTime(searchDate, slotTimeStr);
        const jitterMinutes = Math.floor(Math.random() * 20) + 1;
        const slotMs = new Date(baseSlotTime).getTime() + jitterMinutes * 60 * 1000;
        const isPast = isToday && new Date(baseSlotTime).getTime() <= nowMs + nativeLeadMs;
        const isoSlotTime = new Date(slotMs).toISOString();

        if (
          !isPast &&
          !bookedSlotsByDate[searchDate].has(sIdx) &&
          !bookedTimestamps.has(slotMs) &&
          slotMs > lastAssignedMs
        ) {
          bookedSlotsByDate[searchDate].add(sIdx);
          bookedTimestamps.add(slotMs);
          lastAssignedMs = slotMs;

          if (item.slotTime !== isoSlotTime || item.pausedByDailyLimit) {
            dbInstance.updateQueueItem(item.id, {
              slotTime: isoSlotTime,
              slotDate: searchDate,
              slotIndex: sIdx,
              pausedByDailyLimit: false
            });
            shiftedCount++;
          }
          assigned = true;
          break;
        }
      }

      if (!assigned) {
        searchDate = addDays(searchDate, 1);
        daysSearched++;
      }
    }
  }

  if (shiftedCount > 0) {
    dbInstance.log("info", "scheduler", `Reconciled ${shiftedCount} expired Pending slot(s) on ${platform} preserving FIFO order`);
  }

  return {
    shiftedCount,
    items: dbInstance.getQueue({ accountId, platform, status: "Pending" })
  };
}

module.exports = {
  TIMEZONE,
  DEFAULT_SLOTS,
  DEFAULT_HORIZON_DAYS,
  getWeekdayKey,
  getSlotsForDate,
  getMoroccoDate,
  getMoroccoOffsetForDate,
  buildSlotDateTime,
  addDays,
  allocateSlotsForVideos,
  scheduleVideoManually,
  getDailyScheduleSummary,
  getMonthScheduleCalendar,
  ensureNativeScheduleLeadTime,
  reconcileExpiredPendingSlots
};
