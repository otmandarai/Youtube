const fs = require("fs");
const path = require("path");
const { missingHashtags } = require("./format-post-caption");
const browser = require("./tiktok-uploader");
const { requireThumbnail } = require("./custom-cover-ui");

async function postSingleVideo({ videoPath, thumbnailPath, title, description = "", hashtags = [], publishAt, resolvePublishAt, accountId }) {
  const resolved = path.resolve(videoPath);
  if (!fs.existsSync(resolved)) return { ok: false, error: "Video file missing on disk" };
  try { requireThumbnail(thumbnailPath, "TikTok"); }
  catch (error) { return { ok: false, error: error.message }; }
  return browser.scheduleVideo({
    videoPath: resolved,
    thumbnailPath,
    caption: [title, description, missingHashtags([title, description], hashtags).join(" ")].filter(Boolean).join("\n"),
    publishAt,
    resolvePublishAt,
    accountId
  });
}

module.exports = { postSingleVideo, getLoginSessionStatus: browser.getLoginSessionStatus };
