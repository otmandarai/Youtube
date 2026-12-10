const { db } = require("./database");
const { oauthManager } = require("./oauth");
const { getFacebookOAuthConfig, getInstagramOAuthConfig } = require("./oauth-config");

const PLATFORMS = new Set(["youtube", "facebook", "instagram", "tiktok"]);
const ID_PATTERN = /^[A-Za-z0-9_-]{5,100}$/;

async function requestJson(url, options = {}, fetchImpl = fetch) {
  const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(12000) });
  const body = await response.json();
  if (!response.ok || (body.error && body.error.code !== "ok")) {
    throw new Error(`Platform API returned ${response.status || "an error"}`);
  }
  return body;
}

function metricValue(data, name) {
  const metric = (data?.data || []).find(entry => entry.name === name);
  const value = metric?.values?.[0]?.value;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function expectedCaption(item, video) {
  return [item.customCaption || video?.title, video?.description,
    ...(video?.hashtags || []).map(tag => `#${String(tag).replace(/^#/, "")}`)]
    .filter(Boolean).join("\n").replace(/\s+/g, " ").trim();
}

async function resolvePublishedId(item, record, token, dbInstance, fetchImpl) {
  if (!["instagram", "tiktok"].includes(item.platform)) return null;
  const slot = Date.parse(item.acceptedPublishAt || item.slotTime);
  if (!Number.isFinite(slot) || slot > Date.now()) return null;
  const caption = expectedCaption(item, dbInstance.getVideoById(item.videoId));
  if (!caption) return null;
  let videos;
  if (item.platform === "instagram") {
    const userId = record.profile?.igUserId;
    if (!userId || !/^\d+$/.test(String(userId))) return null;
    const url = new URL(`https://graph.facebook.com/${getInstagramOAuthConfig().apiVersion}/${userId}/media`);
    url.searchParams.set("fields", "id,caption,timestamp,permalink");
    url.searchParams.set("limit", "100");
    videos = (await requestJson(url, { headers: { Authorization: `Bearer ${token}` } }, fetchImpl)).data || [];
  } else {
    const url = new URL("https://open.tiktokapis.com/v2/video/list/");
    url.searchParams.set("fields", "id,video_description,create_time,share_url,view_count");
    const body = await requestJson(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ max_count: 20 })
    }, fetchImpl);
    videos = body.data?.videos || [];
  }
  const matches = videos.filter(entry => {
    const text = String(entry.caption || entry.video_description || "").replace(/\s+/g, " ").trim();
    const publishedAt = item.platform === "tiktok" ? Number(entry.create_time) * 1000 : Date.parse(entry.timestamp);
    return text === caption && Number.isFinite(publishedAt) && Math.abs(publishedAt - slot) <= 60 * 60 * 1000;
  });
  return matches.length === 1 && ID_PATTERN.test(String(matches[0].id)) ? String(matches[0].id) : null;
}

async function fetchMetadata(platform, id, token, pageToken, fetchImpl) {
  if (platform === "youtube") {
    const url = new URL("https://www.googleapis.com/youtube/v3/videos");
    url.searchParams.set("part", "status,statistics");
    url.searchParams.set("id", id);
    const body = await requestJson(url, { headers: { Authorization: `Bearer ${token}` } }, fetchImpl);
    const video = body.items?.[0];
    if (!video) return { state: "not_found", views: null, confirmed: false };
    const status = video.status || {};
    const state = status.privacyStatus === "public" ? "published" :
      status.publishAt && status.privacyStatus === "private" ? "scheduled" :
        status.uploadStatus === "uploaded" ? "draft" : "unknown";
    return { state, views: video.statistics?.viewCount == null ? null : Number(video.statistics.viewCount), confirmed: ["published", "scheduled"].includes(state) };
  }
  if (platform === "facebook") {
    const apiVersion = getFacebookOAuthConfig().apiVersion;
    const auth = pageToken || token;
    const videoUrl = new URL(`https://graph.facebook.com/${apiVersion}/${id}`);
    videoUrl.searchParams.set("fields", "id,published,permalink_url");
    const video = await requestJson(videoUrl, { headers: { Authorization: `Bearer ${auth}` } }, fetchImpl);
    let views = null;
    if (video.published === true) {
      const insightsUrl = new URL(`https://graph.facebook.com/${apiVersion}/${id}/video_insights`);
      insightsUrl.searchParams.set("metric", "fb_reels_total_plays");
      const insights = await requestJson(insightsUrl, { headers: { Authorization: `Bearer ${auth}` } }, fetchImpl).catch(() => null);
      views = metricValue(insights, "fb_reels_total_plays");
    }
    return { state: video.published === true ? "published" : "unknown", views, confirmed: video.published === true, url: video.permalink_url || null };
  }
  if (platform === "instagram") {
    const apiVersion = getInstagramOAuthConfig().apiVersion;
    const mediaUrl = new URL(`https://graph.facebook.com/${apiVersion}/${id}`);
    mediaUrl.searchParams.set("fields", "id,permalink,media_type");
    const media = await requestJson(mediaUrl, { headers: { Authorization: `Bearer ${token}` } }, fetchImpl);
    const insightsUrl = new URL(`https://graph.facebook.com/${apiVersion}/${id}/insights`);
    insightsUrl.searchParams.set("metric", "views");
    const insights = await requestJson(insightsUrl, { headers: { Authorization: `Bearer ${token}` } }, fetchImpl).catch(() => null);
    return { state: media.id && media.permalink ? "published" : "unknown", views: metricValue(insights, "views"), confirmed: Boolean(media.id && media.permalink), url: media.permalink || null };
  }
  const url = new URL("https://open.tiktokapis.com/v2/video/query/");
  url.searchParams.set("fields", "id,view_count,share_url");
  const body = await requestJson(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ filters: { video_ids: [id] } })
  }, fetchImpl);
  if (body.error?.code && body.error.code !== "ok") throw new Error("TikTok video query failed");
  const video = body.data?.videos?.find(entry => String(entry.id) === id);
  return video ? { state: "published", views: video.view_count == null ? null : Number(video.view_count), confirmed: true, url: video.share_url || null }
    : { state: "not_found", views: null, confirmed: false };
}

async function refreshQueueItemMetadata(itemId, { dbInstance = db, oauth = oauthManager, fetchImpl = fetch } = {}) {
  const item = dbInstance.getQueueItemById(itemId);
  if (!item) return { available: false, reason: "not_found" };
  if (!PLATFORMS.has(item.platform)) {
    return { available: false, reason: "missing_platform_id" };
  }
  const record = dbInstance.getOAuthRecord(item.accountId, item.platform);
  if (!record?.accessToken) return { available: false, reason: "api_not_connected" };
  try {
    const token = await oauth.ensureValidToken(item.accountId, item.platform);
    const id = item.platformPostId || await resolvePublishedId(item, record, token, dbInstance, fetchImpl);
    if (!id || !ID_PATTERN.test(String(id))) {
      dbInstance.updateQueueItem(item.id, { apiMetadata: { ...item.apiMetadata, lastAttemptAt: new Date().toISOString() } });
      return { available: false, reason: "missing_platform_id" };
    }
    const result = await fetchMetadata(item.platform, String(id), token,
      record.profile?.pageAccessToken, fetchImpl);
    const checkedAt = new Date().toISOString();
    const updates = { apiMetadata: { state: result.state, views: result.views, confirmed: result.confirmed, checkedAt, lastAttemptAt: checkedAt } };
    if (!item.platformPostId && result.confirmed) updates.platformPostId = id;
    // API confirmation may add archival certainty; an unavailable API must never
    // revoke a browser-confirmed schedule or trigger another upload.
    if (result.state === "published" && ["Uploaded", "Scheduled", "Failed"].includes(item.status)) {
      updates.status = "Published";
      updates.archived = true;
      updates.archivedAt = item.archivedAt || checkedAt;
      updates.lastConfirmedPlatformState = "api_published";
      updates.lastCheckedAt = checkedAt;
      updates.lastError = null;
      updates.failureKind = null;
      updates.nextRetryAt = null;
    } else if (result.confirmed && item.status === "Scheduled") {
      updates.archived = true;
      updates.archivedAt = item.archivedAt || checkedAt;
    }
    dbInstance.updateQueueItem(item.id, updates);
    if (result.state === "published" && typeof dbInstance.recordVideoPost === "function") {
      dbInstance.recordVideoPost(item.videoId, item.accountId, item.platform,
        result.url || item.platformUrl || null, id);
    }
    return { available: true, ...updates.apiMetadata };
  } catch (_) {
    dbInstance.updateQueueItem(item.id, { apiMetadata: { ...item.apiMetadata, lastAttemptAt: new Date().toISOString() } });
    return { available: false, reason: "api_unavailable" };
  }
}

function startMetadataPolling({ dbInstance = db, refresh = refreshQueueItemMetadata, intervalMs = 10 * 60 * 1000 } = {}) {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const due = dbInstance.getQueue()
        .filter(item => ["Uploaded", "Scheduled", "Published", "Failed"].includes(item.status))
        .filter(item => item.platformPostId || (["instagram", "tiktok"].includes(item.platform) && Date.parse(item.slotTime) <= Date.now()))
        .filter(item => !item.apiMetadata?.lastAttemptAt || Date.now() - Date.parse(item.apiMetadata.lastAttemptAt) > 60 * 60 * 1000)
        .filter(item => Boolean(dbInstance.getOAuthRecord(item.accountId, item.platform)?.accessToken))
        .sort((a, b) => Date.parse(a.apiMetadata?.lastAttemptAt || 0) - Date.parse(b.apiMetadata?.lastAttemptAt || 0))
        .slice(0, 3);
      for (const item of due) await refresh(item.id);
    } catch {
      // Read-only API polling must never interrupt browser scheduling.
    } finally {
      running = false;
    }
  }
  const initial = setTimeout(tick, 30000);
  const interval = setInterval(tick, intervalMs);
  initial.unref?.();
  interval.unref?.();
  return () => { clearTimeout(initial); clearInterval(interval); };
}

module.exports = { refreshQueueItemMetadata, startMetadataPolling, fetchMetadata, metricValue };
