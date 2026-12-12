const fs = require("fs");
const path = require("path");
const { missingHashtags } = require("./format-post-caption");
const browser = require("./tiktok-uploader");

async function postSingleVideo({ videoPath, title, description = "", hashtags = [], publishAt, resolvePublishAt, accountId }) {
  const resolved = path.resolve(videoPath);
  if (!fs.existsSync(resolved)) return { ok: false, error: "Video file missing on disk" };
  return browser.scheduleVideo({
    videoPath: resolved,
    caption: [title, description, missingHashtags([title, description], hashtags).join(" ")].filter(Boolean).join("\n"),
    publishAt,
    resolvePublishAt,
    accountId
  });
}

module.exports = { postSingleVideo, getLoginSessionStatus: browser.getLoginSessionStatus };
