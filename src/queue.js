const fs = require("fs/promises");
const path = require("path");
const { config } = require("./config");

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".avi", ".mkv"]);

function getCaptionPaths(videoPath) {
  const parsed = path.parse(videoPath);
  return [
    path.join(parsed.dir, `${parsed.name}.description`),
    path.join(parsed.dir, `${parsed.name}.txt`),
  ];
}

async function readCaption(videoPath) {
  const captionPaths = getCaptionPaths(videoPath);
  for (const cp of captionPaths) {
    try {
      const text = await fs.readFile(cp, "utf8");
      return text.trim();
    } catch {
      // try next
    }
  }
  return "";
}

/**
 * Strict FIFO listing: oldest arrival/creation timestamp first (no random, no alphabetical).
 */
async function listQueueVideos(queueDir) {
  const dir = queueDir || config.queueDir;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .filter((entry) => VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
    .map((entry) => path.join(dir, entry.name));

  const withTimes = await Promise.all(
    files.map(async (filePath) => {
      try {
        const stat = await fs.stat(filePath);
        const arrivalMs = (stat.birthtimeMs && stat.birthtimeMs > 0) ? stat.birthtimeMs : stat.mtimeMs;
        return { filePath, arrivalMs };
      } catch {
        return { filePath, arrivalMs: Number.MAX_SAFE_INTEGER };
      }
    })
  );

  withTimes.sort((a, b) => a.arrivalMs - b.arrivalMs);
  return withTimes.map((x) => x.filePath);
}

function pickNextVideo(videos) {
  if (videos.length === 0) {
    return null;
  }
  // Strict FIFO: always pick the oldest video first
  return videos[0];
}

async function getNextQueuedItem(queueDir) {
  const videos = await listQueueVideos(queueDir);
  const videoPath = pickNextVideo(videos);
  if (!videoPath) {
    return null;
  }

  const caption = await readCaption(videoPath);
  return {
    videoPath,
    caption,
    captionPaths: getCaptionPaths(videoPath),
  };
}

module.exports = {
  getNextQueuedItem,
  getCaptionPaths,
  listQueueVideos,
  VIDEO_EXTENSIONS,
};
