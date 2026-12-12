const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");
const { db } = require("./database");
const { ingestVideo } = require("./video-library");
const { allocateSlotsForVideos } = require("./scheduler");

const CLIPSMITH_DIR = path.resolve(__dirname, "..", "clipsmith_engine");
const CLIPSMITH_PORT = 8766;
const CLIPSMITH_URL = `http://127.0.0.1:${CLIPSMITH_PORT}`;

class ClipsmithController {
  constructor() {
    this.process = null;
    this.status = "stopped";
    this.port = CLIPSMITH_PORT;
    this.url = CLIPSMITH_URL;
  }

  getPythonExecutable() {
    const localCandidates = [
      process.env.CLIPSMITH_PYTHON,
      path.resolve(CLIPSMITH_DIR, ".venv", "Scripts", "python.exe"),
      path.resolve(__dirname, "..", "venv", "Scripts", "python.exe"),
      path.resolve(__dirname, "..", "..", "ai-clipper-local", "venv", "Scripts", "python.exe"),
    ];
    // A present virtual environment may be incomplete. Prefer an interpreter
    // that actually has uvicorn, including one advertised by PATH.
    const pathCandidates = (process.env.PATH || "").split(path.delimiter)
      .filter(dir => dir && fs.existsSync(path.join(dir, "uvicorn.exe")))
      .map(dir => path.resolve(dir, "..", "python.exe"));
    for (const candidate of [...localCandidates, ...pathCandidates]) {
      if (!candidate || !fs.existsSync(candidate)) continue;
      const moduleDir = path.resolve(path.dirname(candidate), "Lib", "site-packages", "uvicorn");
      if (fs.existsSync(moduleDir)) return candidate;
    }
    return "python";
  }

  start() {
    if (this.process && !this.process.killed) {
      return { ok: true, status: "already_running", port: this.port };
    }

    const pythonExe = this.getPythonExecutable();
    const env = {
      ...process.env,
      PYTHONPATH: CLIPSMITH_DIR,
      CLIPSMITH_DATA_DIR: path.resolve(CLIPSMITH_DIR, "data"),
      PYTHONUNBUFFERED: "1"
    };

    try {
      this.process = spawn(
        pythonExe,
        ["-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", String(this.port)],
        {
          cwd: CLIPSMITH_DIR,
          env,
          stdio: ["ignore", "pipe", "pipe"]
        }
      );

      this.status = "starting";

      this.process.stdout.on("data", (chunk) => {
        const text = chunk.toString();
        console.log("[Clipsmith stdout]", text.trim());
        if (text.includes("Application startup complete") || text.includes("Uvicorn running")) {
          this.status = "running";
          db.log("info", "clipsmith", `Clipsmith engine started on port ${this.port}`);
        }
      });

      this.process.stderr.on("data", (chunk) => {
        const text = chunk.toString();
        console.log("[Clipsmith log]", text.trim());
        if (text.includes("Uvicorn running") || text.includes("Application startup complete") || text.includes("Started server process")) {
          this.status = "running";
        }
      });

      this.process.on("close", (code) => {
        this.status = "stopped";
        this.process = null;
        db.log("warn", "clipsmith", `Clipsmith engine exited with code ${code}`);
      });

      return { ok: true, status: this.status, port: this.port };
    } catch (err) {
      this.status = "error";
      db.log("error", "clipsmith", `Failed starting Clipsmith engine: ${err.message}`);
      return { ok: false, error: err.message };
    }
  }

  stop() {
    if (this.process) {
      try {
        this.process.kill();
      } catch (_) {}
      this.process = null;
    }
    this.status = "stopped";
    return { ok: true, status: "stopped" };
  }

  async checkHealth() {
    try {
      const res = await fetch(`${this.url}/api/status`, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        this.status = "running";
        const data = await res.json();
        return { running: true, details: data };
      }
    } catch (_) {}
    return { running: false, status: this.status };
  }

  /**
   * Export a finished clip from Clipsmith into AutoSocial Central Library
   */
  async exportClipToLibrary({
    jobId,
    clipIndex,
    title,
    hook,
    description,
    hashtags = [],
    viralScore,
    autoQueuePlatforms = [],
    accountId = "default"
  }) {
    const jobsDir = path.resolve(CLIPSMITH_DIR, "data", "jobs", jobId);
    if (!fs.existsSync(jobsDir)) {
      throw new Error(`Clipsmith job directory not found: ${jobId}`);
    }

    // Read job json to get clip details if not fully provided
    const jobFile = path.join(jobsDir, "job.json");
    let jobData = {};
    if (fs.existsSync(jobFile)) {
      try {
        jobData = JSON.parse(fs.readFileSync(jobFile, "utf-8"));
      } catch (_) {}
    }

    const clipMeta = (jobData.clips && jobData.clips[clipIndex]) || {};
    const finalTitle = title || clipMeta.title || `Clip #${clipIndex + 1}`;
    const finalHook = hook || clipMeta.hook || "";
    const finalDesc = description || clipMeta.description || "";
    const finalTags = (hashtags && hashtags.length) ? hashtags : (clipMeta.hashtags || []);
    const finalScore = typeof viralScore === "number" ? viralScore : (clipMeta.score || 85);

    // Find rendered MP4 file
    let targetFile = null;
    if (clipMeta.video) {
      const candidate = path.basename(clipMeta.video);
      if (fs.existsSync(path.join(jobsDir, candidate))) {
        targetFile = candidate;
      }
    }
    if (!targetFile) {
      const padded = String(clipIndex + 1).padStart(2, "0");
      const files = fs.readdirSync(jobsDir);
      targetFile = files.find(f => (f.startsWith(`clip_${padded}`) || f.startsWith(`clip_${clipIndex}.`)) && f.endsWith(".mp4"));
      if (!targetFile) {
        targetFile = files.find(f => f.endsWith(".mp4") && !f.startsWith("source"));
      }
    }

    if (!targetFile) {
      throw new Error(`Rendered clip MP4 not found for job ${jobId} clip index ${clipIndex}`);
    }

    const sourcePath = path.join(jobsDir, targetFile);
    const coverPath = clipMeta.cover ? path.join(jobsDir, path.basename(clipMeta.cover)) : null;

    // Ingest into AutoSocial Central Video Library
    const ingestRes = await ingestVideo({
      sourcePath,
      title: finalTitle,
      hook: finalHook,
      description: finalDesc,
      hashtags: finalTags,
      viralScore: finalScore,
      source: "clipsmith",
      sourceJobId: jobId,
      sourceClipIndex: clipIndex,
      coverPath
    });

    const video = ingestRes.video || ingestRes.existingVideo;
    const queuedItems = [];

    // Auto-queue for selected platforms according to Casablanca 7-slot schedule!
    if (autoQueuePlatforms && autoQueuePlatforms.length > 0 && video) {
      for (const platform of autoQueuePlatforms) {
        const queueRes = allocateSlotsForVideos({
          videoIds: [video.id],
          accountId,
          platform
        });
        if (queueRes.scheduledItems.length > 0) {
          queuedItems.push(...queueRes.scheduledItems);
        }
      }
    }

    db.recordClipsmithImport(`${jobId}:${clipIndex}`, {
      jobId,
      clipIndex,
      status: ingestRes.isDuplicate ? "duplicate" : "imported",
      videoId: video?.id || null,
      title: finalTitle,
      queuedPlatforms: autoQueuePlatforms
    });

    db.log("info", "clipsmith", `Exported clip "${finalTitle}" to AutoSocial Library (Video ID: ${video.id})`, {
      queuedPlatforms: autoQueuePlatforms
    });

    return {
      success: true,
      video,
      isDuplicate: ingestRes.isDuplicate,
      queuedItems
    };
  }
}

const clipsmithController = new ClipsmithController();

module.exports = { clipsmithController, ClipsmithController };
