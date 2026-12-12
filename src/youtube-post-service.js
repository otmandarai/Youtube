const fs = require("fs");
const path = require("path");
const { missingHashtags } = require("./format-post-caption");
const { db } = require("./database");
const { oauthManager } = require("./oauth");
const youtubeBrowser = require("./youtube-uploader");

async function confirmBrowserSchedule(accountId, result) {
  if (!result?.ok || !result.scheduled) return result;
  const id = result.platformPostId;
  if (!id) return { ...result, ok: false, uploaded: true, scheduled: false, error: "YouTube did not expose a video ID to verify its schedule." };
  try {
    const token = await oauthManager.ensureValidToken(accountId, "youtube");
    let actual = null;
    const requestedMs = new Date(result.publishAt).getTime();
    const deadline = Date.now() + 30000;
    do {
      actual = await oauthManager.getProvider("youtube").getVideoStatus(token, id);
      const actualMs = new Date(actual.publishAt).getTime();
      if (actual.isScheduled && Number.isFinite(requestedMs) && Number.isFinite(actualMs) &&
          Math.abs(requestedMs - actualMs) <= 10 * 60 * 1000) {
        return { ...result, publishAt: actual.publishAt, platformState: "scheduled_verified" };
      }
      if (actual.isPublic) break;
      if (Date.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 3000));
    } while (true);
    return { ...result, ok: false, uploaded: true, scheduled: false,
      error: `YouTube saved ${id} with ${actual.publishAt || "no schedule"} instead of ${result.publishAt}; the existing video needs correction.` };
  } catch (error) {
    return { ...result, ok: false, uploaded: true, scheduled: false,
      error: `Could not verify YouTube schedule for ${id}: ${error.message}` };
  }
}

/**
 * YouTube Studio browser service. Uploads and scheduling must stay in the UI.
 */
async function postSingleVideo({
  videoPath,
  thumbnailPath,
  title,
  description = "",
  hashtags = [],
  publishAt = null,
  resolvePublishAt = null,
  accountId = "default",
  caption = ""
}) {
  const resolvedPath = path.resolve(videoPath);
  if (!fs.existsSync(resolvedPath)) {
    return { ok: false, error: `Video file not found: ${resolvedPath}` };
  }
  if (!thumbnailPath || !fs.existsSync(thumbnailPath)) {
    return { ok: false, error: "YouTube thumbnail file is missing; video upload was not started." };
  }

  try {
    const suppliedTitle = String(title || caption || path.basename(resolvedPath, path.extname(resolvedPath))).trim();
    const titleLines = suppliedTitle.split(/\r?\n/);
    const finalTitle = titleLines.shift().trim().slice(0, 100);
    const suppliedTags = missingHashtags([finalTitle, description, ...titleLines], hashtags);
    const trailingDescription = titleLines.filter(line => line.trim() && !line.trim().split(/\s+/).every(part => part.startsWith("#")));
    const tagLine = suppliedTags.length
      ? suppliedTags.join(" ")
      : titleLines.filter(line => line.trim().split(/\s+/).every(part => part.startsWith("#"))).join(" ");
    const descriptionParts = [description, ...trailingDescription, tagLine]
      .map(value => String(value || "").trim())
      .filter(Boolean);
    const finalDescription = [...new Set(descriptionParts)].join("\n");
    const browserResult = await youtubeBrowser.uploadVideo({
      videoPath: resolvedPath,
      thumbnailPath,
      title: finalTitle,
      description: finalDescription,
      publishAt,
      resolvePublishAt,
      accountId
    });
    const confirmed = await confirmBrowserSchedule(accountId, browserResult);
    return confirmed;
  } catch (err) {
    db.log("error", "youtube", `YouTube Studio scheduling failed: ${err.message}`);
    return {
      ok: false,
      error: err.message
    };
  }
}

async function checkVideoPublishedStatus(accountId, videoId) {
  // A browser status check creates and closes a visible Studio tab. Prefer the
  // existing read-only OAuth connection for exact publishAt when available.
  if (db.getOAuthRecord(accountId, "youtube")?.accessToken) {
    const token = await oauthManager.ensureValidToken(accountId, "youtube");
    const status = await oauthManager.getProvider("youtube").getVideoStatus(token, videoId);
    if (status.isScheduled || status.isPublic) {
      return { ...status, source: "youtube_api", permalinkUrl: `https://www.youtube.com/watch?v=${videoId}` };
    }
    if (status.exists && status.privacyStatus === "private" && !status.publishAt) {
      // A just-uploaded video may not appear in Studio's Shorts list yet.
      // Its API ID and private/no-publishAt state are enough to open the
      // existing video's editor without another upload or repeated list tabs.
      return { ...status, isDraft: true, source: "youtube_api", permalinkUrl: `https://www.youtube.com/watch?v=${videoId}` };
    }
  }
  return youtubeBrowser.verifyScheduledVideo({ accountId, videoId });
}

async function scheduleExistingDraft({ accountId, videoId, publishAt, resolvePublishAt, thumbnailPath }) {
  const browserResult = await youtubeBrowser.scheduleExistingDraft({ accountId, videoId, thumbnailPath, publishAt, resolvePublishAt });
  return confirmBrowserSchedule(accountId, browserResult);
}

async function postFromManualInput(videoPath, caption, options = {}) {
  return postSingleVideo({
    videoPath,
    caption: caption || "",
    title: options.title || caption || "",
    description: options.description || caption || "",
    hashtags: options.hashtags || [],
    publishAt: options.publishAt || null,
    accountId: options.accountId || db.getActiveAccountId()
  });
}

module.exports = {
  postSingleVideo,
  checkVideoPublishedStatus,
  postFromManualInput,
  scheduleExistingDraft,
  getLoginSessionStatus: youtubeBrowser.getLoginSessionStatus,
};
