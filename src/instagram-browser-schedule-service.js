const fs = require("fs");
const path = require("path");
const metaBrowser = require("./facebook-uploader");

async function postSingleVideo({ videoPath, title, description = "", hashtags = [], publishAt, accountId }) {
  const resolved = path.resolve(videoPath);
  if (!fs.existsSync(resolved)) return { ok: false, error: "Video file missing on disk" };
  const result = await metaBrowser.uploadReel({
    videoPath: resolved,
    caption: [title, description, ...hashtags.map(tag => `#${String(tag).replace(/^#/, "")}`)].filter(Boolean).join("\n"),
    publishAt,
    accountId,
    targetPlatform: "instagram"
  });
  // The composer may return a Facebook Reel ID even for an Instagram-only
  // destination. Never treat that ID as an Instagram media ID for API queries.
  return { ...result, platformPostId: null, postUrl: null };
}

module.exports = { postSingleVideo, getLoginSessionStatus: metaBrowser.getLoginSessionStatus };
