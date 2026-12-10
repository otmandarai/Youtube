const path = require("path");
const fs = require("fs/promises");
const { config } = require("./config");
const { DaemonController } = require("./daemon-controller");
const { InstagramDaemonController } = require("./instagram-daemon-controller");
const { YouTubeDaemonController } = require("./youtube-daemon-controller");
const { FacebookDaemonController } = require("./facebook-daemon-controller");
const { getAccountQueueDirs, ensureAccountDirs } = require("./account-manager");

/**
 * Central registry managing per-profile daemon/monitor controllers.
 * Map<accountId, { tiktok, instagram, youtube, facebook }>
 */
const registry = new Map();

function getStateDir(accountId) {
  return path.resolve(config.projectRoot, ".scheduler-state", accountId);
}

async function getDaemons(accountId) {
  if (registry.has(accountId)) {
    return registry.get(accountId);
  }

  await ensureAccountDirs(accountId);
  const queueDirs = getAccountQueueDirs(accountId);
  const stateDir = getStateDir(accountId);
  await fs.mkdir(stateDir, { recursive: true });

  const daemons = {
    tiktok: new DaemonController({
      accountId,
      queueDir: queueDirs.tiktok.pending,
      postedDir: queueDirs.tiktok.posted,
      failedDir: queueDirs.tiktok.failed,
      statePath: path.resolve(stateDir, "tiktok-scheduler-state.json"),
    }),
    instagram: new InstagramDaemonController({
      accountId,
      queueDir: queueDirs.instagram.pending,
      postedDir: queueDirs.instagram.posted,
      failedDir: queueDirs.instagram.failed,
      statePath: path.resolve(stateDir, "instagram-scheduler-state.json"),
    }),
    youtube: new YouTubeDaemonController({
      accountId,
    }),
    facebook: new FacebookDaemonController({
      accountId,
    }),
  };

  registry.set(accountId, daemons);
  return daemons;
}

async function getAllStatus() {
  const results = {};
  for (const [accountId, daemons] of registry) {
    results[accountId] = {
      tiktok: await daemons.tiktok.getStatus(),
      instagram: await daemons.instagram.getStatus(),
      youtube: await daemons.youtube.getStatus(),
      facebook: await daemons.facebook.getStatus(),
    };
  }
  return results;
}

function getRegisteredAccountIds() {
  return Array.from(registry.keys());
}

module.exports = {
  getDaemons,
  getAllStatus,
  getRegisteredAccountIds,
};
