const { db } = require("./database");
const { oauthManager } = require("./oauth");
const { sanitizeProfileForClient } = require("./secure-storage");

/**
 * ConnectionManager validates OAuth connections, refreshes tokens automatically,
 * and verifies that platform targets (YouTube Channel, Facebook Page) are ready before publishing.
 */
class ConnectionManager {
  async getConnectionSummary(accountId, platform) {
    return oauthManager.getStatus(accountId, platform);
  }

  async getAllConnections(accountId) {
    const platforms = ["youtube", "facebook", "tiktok", "instagram"];
    const result = {};
    for (const p of platforms) {
      result[p] = await oauthManager.getStatus(accountId, p);
    }
    return result;
  }

  /**
   * Verify connection validity before uploading/scheduling/publishing.
   * Refreshes access token if expired/expiring and ensures target Channel/Page exists.
   */
  async verifyConnectionForPublishing(accountId, platform, options = {}) {
    const normalizedPlatform = String(platform || "").toLowerCase();
    const record = db.getOAuthRecord(accountId, normalizedPlatform);
    if (!record || !record.accessToken) {
      throw new Error(`Account "${accountId}" is not connected to ${normalizedPlatform} via OAuth 2.0.`);
    }

    const accessToken = await oauthManager.ensureValidToken(accountId, normalizedPlatform);
    let freshRecord = db.getOAuthRecord(accountId, normalizedPlatform);
    const provider = oauthManager.getProvider(normalizedPlatform);

    if (normalizedPlatform === "youtube") {
      if (options.liveVerify && provider.fetchProfile) {
        const profile = await provider.fetchProfile(accessToken);
        if (!profile || profile.id === "no_channel" || !profile.channelId) {
          throw new Error("Connected Google account does not have an active YouTube channel.");
        }
        freshRecord = db.saveOAuthRecord(accountId, "youtube", {
          ...freshRecord,
          profile,
          lastVerifiedAt: new Date().toISOString()
        });
      } else if (!freshRecord.profile || freshRecord.profile.id === "no_channel") {
        throw new Error("No YouTube channel linked to this OAuth connection.");
      }

      return {
        ok: true,
        platform: "youtube",
        accountId,
        accessToken,
        profile: sanitizeProfileForClient(freshRecord.profile)
      };
    }

    if (normalizedPlatform === "facebook") {
      let pageId = freshRecord.profile?.pageId;
      let pageAccessToken = freshRecord.profile?.pageAccessToken;
      if (!pageId || !pageAccessToken) {
        throw new Error("No Facebook Page selected. Please select a Facebook Page in Accounts.");
      }

      if (options.liveVerify && provider.fetchPages) {
        const pages = await provider.fetchPages(accessToken);
        const match = pages.find(p => p.id === pageId);
        if (!match) {
          throw new Error(`Selected Facebook Page (${pageId}) is no longer accessible. Please reconnect or choose another page.`);
        }
        freshRecord = db.saveOAuthRecord(accountId, "facebook", {
          ...freshRecord,
          profile: {
            ...freshRecord.profile,
            name: match.name,
            category: match.category || "",
            avatarUrl: match.avatarUrl || "",
            pageAccessToken: match.accessToken,
            availablePages: pages
          },
          lastVerifiedAt: new Date().toISOString()
        });
        pageAccessToken = match.accessToken;
      }

      return {
        ok: true,
        platform: "facebook",
        accountId,
        accessToken,
        pageId,
        pageAccessToken,
        profile: sanitizeProfileForClient(freshRecord.profile)
      };
    }

    if (normalizedPlatform === "tiktok") {
      if (options.liveVerify && provider.fetchProfile) {
        const profile = await provider.fetchProfile(accessToken);
        freshRecord = db.saveOAuthRecord(accountId, "tiktok", {
          ...freshRecord,
          profile,
          lastVerifiedAt: new Date().toISOString()
        });
      }
      return {
        ok: true,
        platform: "tiktok",
        accountId,
        accessToken,
        profile: sanitizeProfileForClient(freshRecord.profile)
      };
    }

    return {
      ok: true,
      platform: normalizedPlatform,
      accountId,
      accessToken,
      profile: sanitizeProfileForClient(freshRecord.profile)
    };
  }
}

const connectionManager = new ConnectionManager();

module.exports = { connectionManager, ConnectionManager };
