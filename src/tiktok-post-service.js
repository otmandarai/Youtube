const fs = require("fs");
const path = require("path");
const browser = require("./tiktok-uploader");

async function postSingleVideo({ videoPath, title, description = "", hashtags = [], publishAt, accountId }) {
  const resolved = path.resolve(videoPath);
  if (!fs.existsSync(resolved)) return { ok: false, error: "Video file missing on disk" };
  return browser.scheduleVideo({
    videoPath: resolved,
    caption: [title, description, ...hashtags.map(tag => `#${String(tag).replace(/^#/, "")}`)].filter(Boolean).join("\n"),
    publishAt,
    accountId
  });
}

module.exports = { postSingleVideo, getLoginSessionStatus: browser.getLoginSessionStatus };
