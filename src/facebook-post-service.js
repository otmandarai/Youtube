const fs = require("fs");
const path = require("path");
const { missingHashtags } = require("./format-post-caption");
const { db } = require("./database");
const facebookBrowser = require("./facebook-uploader");

/**
 * Facebook Page browser service. Uploads and scheduling must stay in the UI.
 */
async function postSingleVideo({
  videoPath,
  thumbnailPath,
  title,
  description = "",
  hashtags = [],
  publishAt = null,
  resolvePublishAt = null,
  contentType = "reel",
  accountId = "default"
}) {
  const resolvedPath = path.resolve(videoPath);
  if (!fs.existsSync(resolvedPath)) {
    return { ok: false, error: `Video file not found: ${resolvedPath}` };
  }
  if (!thumbnailPath || !fs.existsSync(thumbnailPath)) {
    return { ok: false, error: "Facebook thumbnail file is missing; Reel upload was not started." };
  }

  try {
    const finalTitle = title || path.basename(resolvedPath, path.extname(resolvedPath));
    return await facebookBrowser.uploadReel({
      videoPath: resolvedPath,
      thumbnailPath,
      caption: [finalTitle, description, missingHashtags([finalTitle, description], hashtags).join(" ")].filter(Boolean).join("\n"),
      publishAt,
      resolvePublishAt,
      accountId
    });
  } catch (err) {
    db.log("error", "facebook", `Facebook Page scheduling failed: ${err.message}`);
    return {
      ok: false,
      error: err.message
    };
  }
}

async function checkVideoPublishedStatus(accountId, videoId) {
  return facebookBrowser.verifyScheduledReel({ accountId, videoId });
}

module.exports = {
  postSingleVideo,
  checkVideoPublishedStatus,
  verifyScheduledReelsByCaption: facebookBrowser.verifyScheduledReelsByCaption,
  getLoginSessionStatus: facebookBrowser.getLoginSessionStatus,
};
