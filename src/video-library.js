const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { db } = require("./database");

const MEDIA_DIR = path.resolve(__dirname, "..", "media_library");
const THUMB_DIR = path.join(MEDIA_DIR, "thumbnails");
const INBOX_DIR = path.join(MEDIA_DIR, "inbox");

// Ensure directories
for (const dir of [MEDIA_DIR, THUMB_DIR, INBOX_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Compute SHA256 checksum of a file
 */
function computeFileHash(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

/**
 * Probe video duration and resolution with ffprobe or ffmpeg
 */
function probeVideoMetadata(filePath) {
  return new Promise((resolve) => {
    const proc = spawn("ffprobe", [
      "-v", "error",
      "-show_entries", "format=duration:stream=width,height",
      "-of", "json",
      filePath
    ]);

    let stdout = "";
    proc.stdout.on("data", chunk => { stdout += chunk; });
    proc.on("close", (code) => {
      if (code === 0 && stdout) {
        try {
          const parsed = JSON.parse(stdout);
          const duration = parseFloat(parsed.format?.duration || 0);
          const stream = parsed.streams?.[0] || {};
          const width = stream.width || 0;
          const height = stream.height || 0;
          resolve({ duration, width, height });
          return;
        } catch (_) {}
      }
      resolve({ duration: 0, width: 0, height: 0 });
    });
    proc.on("error", () => resolve({ duration: 0, width: 0, height: 0 }));
  });
}

/**
 * Extract a thumbnail at 1 second mark
 */
function generateThumbnail(videoPath, thumbPath) {
  return new Promise((resolve) => {
    const proc = spawn("ffmpeg", [
      "-y",
      "-ss", "00:00:01",
      "-i", videoPath,
      "-vframes", "1",
      "-vf", "scale=360:-1",
      thumbPath
    ]);
    proc.on("close", () => resolve(fs.existsSync(thumbPath)));
    proc.on("error", () => resolve(false));
  });
}

/**
 * Ingest a video into the Central Library
 */
async function ingestVideo({
  sourcePath,
  title,
  hook = "",
  description = "",
  hashtags = [],
  viralScore = null,
  source = "manual",
  sourceJobId = null,
  sourceClipIndex = null,
  coverPath = null,
  allowDuplicate = false,
  dbInstance = db
}) {
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Source video not found: ${sourcePath}`);
  }

  // Compute hash for deduplication
  const hash = await computeFileHash(sourcePath);
  const existingWithHash = dbInstance.getVideoByHash(hash);

  if (existingWithHash && !allowDuplicate) {
    dbInstance.log("warn", "library", `Duplicate video detected with hash ${hash.slice(0, 8)}: "${existingWithHash.title}"`);
    return {
      isDuplicate: true,
      existingVideo: existingWithHash,
      message: `Duplicate video detected: matches "${existingWithHash.title}". Pass allowDuplicate=true to import anyway.`
    };
  }

  // Generate ID and permanent destination
  const videoId = "vid_" + crypto.randomUUID().slice(0, 10);
  const ext = path.extname(sourcePath) || ".mp4";
  const destFileName = `${videoId}${ext}`;
  const destPath = path.join(MEDIA_DIR, destFileName);

  // Copy video to library
  fs.copyFileSync(sourcePath, destPath);

  // Probe metadata
  const meta = await probeVideoMetadata(destPath);

  // Generate thumbnail
  const thumbPath = path.join(THUMB_DIR, `${videoId}.jpg`);
  if (coverPath && fs.existsSync(coverPath) && /\.jpe?g$/i.test(coverPath)) {
    fs.copyFileSync(coverPath, thumbPath);
  } else {
    await generateThumbnail(destPath, thumbPath);
  }

  // Clean hashtags
  let cleanTags = [];
  if (Array.isArray(hashtags)) {
    cleanTags = hashtags.map(t => String(t).trim().replace(/^#/, "")).filter(Boolean);
  } else if (typeof hashtags === "string") {
    cleanTags = hashtags.split(/[,\s]+/).map(t => t.trim().replace(/^#/, "")).filter(Boolean);
  }

  const videoRecord = dbInstance.addVideo({
    id: videoId,
    title: title || path.basename(sourcePath, ext),
    hook,
    description,
    hashtags: cleanTags,
    filePath: destPath,
    duration: Math.round(meta.duration || 0),
    viralScore: typeof viralScore === "number" ? Math.round(viralScore) : null,
    source,
    sourceJobId,
    sourceClipIndex,
    hash
  });

  return {
    isDuplicate: false,
    video: videoRecord
  };
}

/**
 * Scan the inbox folder for dropped videos and ingest them automatically
 */
async function scanInboxFolder() {
  const files = fs.readdirSync(INBOX_DIR);
  const results = [];

  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    if (![".mp4", ".mov", ".mkv", ".webm"].includes(ext)) continue;

    const fullPath = path.join(INBOX_DIR, file);
    try {
      const title = path.basename(file, ext).replace(/[_-]+/g, " ");
      const res = await ingestVideo({
        sourcePath: fullPath,
        title,
        source: "drop_folder"
      });
      results.push(res);
      // Remove or move from inbox once ingested
      if (!res.isDuplicate) {
        fs.unlinkSync(fullPath);
      }
    } catch (err) {
      db.log("error", "library", `Failed to ingest drop folder file ${file}: ${err.message}`);
    }
  }

  return results;
}

module.exports = {
  MEDIA_DIR,
  THUMB_DIR,
  INBOX_DIR,
  ingestVideo,
  scanInboxFolder,
  computeFileHash,
  probeVideoMetadata
};
