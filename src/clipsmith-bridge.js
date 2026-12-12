const fs = require("fs");
const path = require("path");
const { db: defaultDb } = require("./database");
const { ingestVideo } = require("./video-library");
const { allocateSlotsForVideos } = require("./scheduler");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const DEFAULT_CONFIG_PATH = path.join(PROJECT_ROOT, "clipsmith-bridge-config.json");

class ClipsmithBridge {
  constructor(options = {}) {
    this.configPath = options.configPath || DEFAULT_CONFIG_PATH;
    this.db = options.dbInstance || defaultDb;
    this.interval = null;
    this.isScanning = false;
    this.lastScanAt = null;
    this.lastError = null;
    this.recentEvents = [];
    this.config = this.loadConfig();
  }

  loadConfig() {
    const defaults = {
      enabled: true,
      jobsDir: "clipsmith_engine/data/jobs",
      pollIntervalMs: 5000,
      targetPlatforms: ["youtube", "facebook", "tiktok"],
      facebookContentType: "reel",
      autoSchedule: true,
      accountId: "default"
    };

    try {
      if (fs.existsSync(this.configPath)) {
        const raw = JSON.parse(fs.readFileSync(this.configPath, "utf-8"));
        return { ...defaults, ...raw };
      }
    } catch (err) {
      this.lastError = `Failed reading clipsmith-bridge-config.json: ${err.message}`;
    }
    return defaults;
  }

  saveConfig(updates) {
    this.config = { ...this.loadConfig(), ...updates };
    fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2) + "\n", "utf-8");
    this.db.log("info", "clipsmith", "Updated Clipsmith Bridge configuration", this.config);
    return this.config;
  }

  getJobsDirPath() {
    const rawDir = this.config.jobsDir || "clipsmith_engine/data/jobs";
    return path.isAbsolute(rawDir) ? rawDir : path.resolve(PROJECT_ROOT, rawDir);
  }

  recordEvent(event) {
    this.recentEvents.unshift({
      ...event,
      timestamp: new Date().toISOString()
    });
    if (this.recentEvents.length > 50) {
      this.recentEvents = this.recentEvents.slice(0, 50);
    }
  }

  start() {
    this.config = this.loadConfig();
    if (!this.config.enabled) {
      this.db.log("info", "clipsmith", "Clipsmith Bridge is disabled in clipsmith-bridge-config.json.");
      return { ok: true, enabled: false };
    }
    if (this.interval) {
      return { ok: true, alreadyRunning: true };
    }
    const intervalMs = Math.max(2000, Number(this.config.pollIntervalMs) || 5000);
    this.interval = setInterval(() => {
      this.scanJobs().catch(err => {
        this.lastError = err.message;
      });
    }, intervalMs);

    // Initial scan shortly after boot
    setTimeout(() => {
      this.scanJobs().catch(() => {});
    }, 1500);

    this.db.log("info", "clipsmith", `Clipsmith Bridge watching ${this.getJobsDirPath()} for [${this.config.targetPlatforms.join(", ")}]`);
    return { ok: true, enabled: true, intervalMs };
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    return { ok: true, running: false };
  }

  /**
   * Scan data/jobs in strict arrival order (oldest job first, clip_01 -> clip_N)
   * and import any completed clips not yet imported.
   */
  async scanJobs() {
    if (this.isScanning) {
      return { ok: true, skipped: true, reason: "Scan already in progress" };
    }

    this.config = this.loadConfig();
    if (!this.config.enabled) {
      return { ok: true, skipped: true, reason: "Bridge disabled" };
    }

    this.isScanning = true;
    this.lastScanAt = new Date().toISOString();
    const jobsDir = this.getJobsDirPath();
    const imported = [];
    const failed = [];

    try {
      if (!fs.existsSync(jobsDir)) {
        return { ok: true, imported: [], failed: [], jobsDir };
      }

      const entries = fs.readdirSync(jobsDir, { withFileTypes: true }).filter(e => e.isDirectory());
      const completedJobs = [];

      for (const entry of entries) {
        const jobDir = path.join(jobsDir, entry.name);
        const jobJsonPath = path.join(jobDir, "job.json");
        if (!fs.existsSync(jobJsonPath)) continue;

        try {
          const job = JSON.parse(fs.readFileSync(jobJsonPath, "utf-8"));
          if (!["running", "done"].includes(job.status) || !Array.isArray(job.clips) || job.clips.length === 0) {
            continue;
          }
          const stat = fs.statSync(jobJsonPath);
          const createdMs = typeof job.created === "number"
            ? job.created * 1000
            : (stat.birthtimeMs || stat.mtimeMs);
          completedJobs.push({ jobId: job.id || entry.name, jobDir, job, createdMs });
        } catch (_) {}
      }

      // Strict FIFO arrival ordering: oldest job first
      completedJobs.sort((a, b) => a.createdMs - b.createdMs);

      for (const { jobId, jobDir, job } of completedJobs) {
        for (let clipIndex = 0; clipIndex < job.clips.length; clipIndex++) {
          const importKey = `${jobId}:${clipIndex}`;
          if (this.db.getClipsmithImport(importKey)) {
            continue; // Already imported
          }

          const clip = job.clips[clipIndex] || {};
          try {
            const mp4Path = this.resolveClipMp4(jobDir, clip, clipIndex);
            if (!mp4Path || fs.statSync(mp4Path).size === 0) {
              if (job.status !== "done") {
                // Stop advancing for this job so newer clips never overtake an unfinished clip index!
                break;
              }
              throw new Error(`Rendered MP4 not found for job ${jobId} clip #${clipIndex + 1}`);
            }

            const title = clip.title || job.title || `Clip #${clipIndex + 1}`;
            const hook = clip.hook || "";
            const description = clip.description || "";
            const hashtags = Array.isArray(clip.hashtags) ? clip.hashtags : [];
            const viralScore = typeof clip.score === "number" ? clip.score : 85;

            const ingestRes = await ingestVideo({
              sourcePath: mp4Path,
              title,
              hook,
              description,
              hashtags,
              viralScore,
              source: "clipsmith",
              sourceJobId: jobId,
              sourceClipIndex: clipIndex,
              coverPath: clip.cover ? path.join(jobDir, path.basename(clip.cover)) : null,
              dbInstance: this.db
            });

            if (ingestRes.isDuplicate) {
              this.db.recordClipsmithImport(importKey, {
                jobId,
                clipIndex,
                status: "duplicate",
                videoId: ingestRes.existingVideo?.id || null,
                title
              });
              this.recordEvent({
                key: importKey,
                jobId,
                clipIndex,
                title,
                status: "duplicate",
                message: `Duplicate skipped (matches ${ingestRes.existingVideo?.id})`
              });
              continue;
            }

            const video = ingestRes.video;
            const queuedPlatforms = [];
            const targetAccount = this.config.accountId || this.db.getActiveAccountId() || "default";
            const targetPlatforms = Array.isArray(this.config.targetPlatforms)
              ? this.config.targetPlatforms
              : ["youtube", "facebook", "tiktok"];

            if (this.config.autoSchedule !== false && video) {
              for (const platform of targetPlatforms) {
                const alloc = allocateSlotsForVideos({
                  videoIds: [video.id],
                  accountId: targetAccount,
                  platform,
                  contentType: platform === "facebook" ? (this.config.facebookContentType || "reel") : "video",
                  dbInstance: this.db
                });
                if (alloc.scheduledItems.length > 0) {
                  queuedPlatforms.push(platform);
                }
              }
            }

            this.db.recordClipsmithImport(importKey, {
              jobId,
              clipIndex,
              status: "imported",
              videoId: video.id,
              sequenceNumber: video.sequenceNumber,
              title,
              queuedPlatforms
            });

            this.recordEvent({
              key: importKey,
              jobId,
              clipIndex,
              videoId: video.id,
              sequenceNumber: video.sequenceNumber,
              title,
              status: "imported",
              queuedPlatforms
            });

            this.db.log("info", "clipsmith", `Bridge imported #${video.sequenceNumber} "${title}" -> [${queuedPlatforms.join(", ")}]`, {
              jobId,
              clipIndex,
              videoId: video.id
            });
            imported.push({ importKey, videoId: video.id, title, queuedPlatforms });
          } catch (err) {
            this.db.recordClipsmithImport(importKey, {
              jobId,
              clipIndex,
              status: "failed",
              error: err.message
            });
            this.recordEvent({
              key: importKey,
              jobId,
              clipIndex,
              title: clip.title || `Clip #${clipIndex + 1}`,
              status: "failed",
              error: err.message
            });
            this.db.log("error", "clipsmith", `Bridge import failed for ${importKey}: ${err.message}`);
            failed.push({ importKey, error: err.message });
          }
        }
      }

      this.lastError = null;
      return { ok: true, imported, failed, jobsDir };
    } catch (err) {
      this.lastError = err.message;
      this.db.log("error", "clipsmith", `Bridge scan error: ${err.message}`);
      return { ok: false, error: err.message, imported, failed };
    } finally {
      this.isScanning = false;
    }
  }

  resolveClipMp4(jobDir, clipMeta, clipIndex) {
    if (clipMeta && clipMeta.video) {
      const candidate = path.basename(clipMeta.video);
      const full = path.join(jobDir, candidate);
      if (fs.existsSync(full)) return full;
    }
    const padded = String(clipIndex + 1).padStart(2, "0");
    const files = fs.readdirSync(jobDir);
    const match = files.find(
      f => (f.startsWith(`clip_${padded}`) || f.startsWith(`clip_${clipIndex}.`)) && f.endsWith(".mp4")
    );
    if (match) return path.join(jobDir, match);

    const anyMp4 = files.filter(f => f.endsWith(".mp4") && !f.startsWith("source")).sort();
    if (anyMp4[clipIndex]) return path.join(jobDir, anyMp4[clipIndex]);
    return null;
  }

  getStatus() {
    const allImports = this.db.getAllClipsmithImports();
    const values = Object.values(allImports);
    return {
      running: Boolean(this.interval),
      enabled: Boolean(this.config.enabled),
      jobsDir: this.getJobsDirPath(),
      config: this.config,
      lastScanAt: this.lastScanAt,
      lastError: this.lastError,
      counts: {
        totalTracked: values.length,
        imported: values.filter(v => v.status === "imported").length,
        duplicate: values.filter(v => v.status === "duplicate").length,
        failed: values.filter(v => v.status === "failed").length
      },
      recentEvents: this.recentEvents
    };
  }
}

const clipsmithBridge = new ClipsmithBridge();

module.exports = { clipsmithBridge, ClipsmithBridge };
