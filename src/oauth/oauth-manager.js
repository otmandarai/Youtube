const { db } = require("../database");
const { sanitizeProfileForClient } = require("../secure-storage");
const { consumeOAuthState } = require("../oauth-state");

class OAuthManager {
  constructor() {
    this.providers = {};
  }

  registerProvider(platform, providerInstance) {
    this.providers[platform.toLowerCase()] = providerInstance;
  }

  getProvider(platform) {
    const prov = this.providers[platform.toLowerCase()];
    if (!prov) {
      throw new Error(`Unsupported OAuth platform: ${platform}`);
    }
    return prov;
  }

  async getStatus(accountId, platform) {
    const record = db.getOAuthRecord(accountId, platform);
    const provider = this.getProvider(platform);
    const isConfigured = provider.isConfigured();

    if (!record || !record.accessToken) {
      return {
        configured: isConfigured,
        connected: false,
        platform,
        accountId,
        profile: null,
        hasRefreshToken: false,
        isExpired: false,
        expiresAt: null,
        expiresInSeconds: null,
        status: isConfigured ? "ready_to_connect" : "not_configured"
      };
    }

    const now = Date.now();
    const isExpired = record.expiresAt ? (now >= record.expiresAt) : false;

    let refreshed = false;
    if (isExpired && record.refreshToken) {
      try {
        await provider.refreshToken(accountId, record);
        refreshed = true;
      } catch (err) {
        db.log("error", "oauth", `Failed auto-refreshing token for ${platform}: ${err.message}`);
        return {
          configured: isConfigured,
          connected: false,
          platform,
          accountId,
          profile: sanitizeProfileForClient(record.profile),
          hasRefreshToken: Boolean(record.refreshToken),
          isExpired: true,
          expiresAt: record.expiresAt,
          expiresInSeconds: 0,
          scopes: record.scopes || [],
          lastVerifiedAt: record.lastVerifiedAt || null,
          status: "expired",
          error: "Token expired and refresh failed. Please reconnect."
        };
      }
    }

    const currentRecord = db.getOAuthRecord(accountId, platform);
    const remainingMs = currentRecord.expiresAt ? Math.max(0, currentRecord.expiresAt - Date.now()) : null;

    return {
      configured: isConfigured,
      connected: true,
      platform,
      accountId,
      profile: sanitizeProfileForClient(currentRecord.profile),
      scopes: currentRecord.scopes || [],
      hasRefreshToken: Boolean(currentRecord.refreshToken),
      isExpired: false,
      expiresAt: currentRecord.expiresAt,
      expiresInSeconds: remainingMs !== null ? Math.floor(remainingMs / 1000) : null,
      lastVerifiedAt: currentRecord.lastVerifiedAt || null,
      encryption: currentRecord.encryption || "dpapi",
      status: "connected",
      refreshed
    };
  }

  async getAuthUrl(accountId, platform, redirectUri, options = {}) {
    const provider = this.getProvider(platform);
    return provider.generateAuthUrl(accountId, redirectUri, options);
  }

  async handleCallback(accountId, platform, code, redirectUri, stateToken = null) {
    let resolvedAccountId = accountId;
    let effectiveRedirectUri = redirectUri;
    if (stateToken) {
      const stateEntry = consumeOAuthState(stateToken, platform);
      resolvedAccountId = stateEntry.accountId || accountId;
      if (stateEntry.redirectUri) {
        effectiveRedirectUri = stateEntry.redirectUri;
      }
    }

    const provider = this.getProvider(platform);
    const existingRecord = db.getOAuthRecord(resolvedAccountId, platform);
    const tokens = await provider.exchangeCode(code, effectiveRedirectUri);

    const preferredPageId = platform === "facebook" ? existingRecord?.profile?.pageId : null;
    const profile = platform === "facebook"
      ? await provider.fetchProfile(tokens.accessToken, preferredPageId)
      : await provider.fetchProfile(tokens.accessToken);

    const record = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken || existingRecord?.refreshToken || null,
      tokenType: tokens.tokenType || "Bearer",
      expiresAt: tokens.expiresIn ? Date.now() + (tokens.expiresIn * 1000) : null,
      scopes: tokens.scopes || [],
      profile,
      status: "connected",
      lastVerifiedAt: new Date().toISOString()
    };

    db.saveOAuthRecord(resolvedAccountId, platform, record);
    return {
      success: true,
      accountId: resolvedAccountId,
      profile: sanitizeProfileForClient(profile)
    };
  }

  async selectFacebookPage(accountId, pageId) {
    const record = db.getOAuthRecord(accountId, "facebook");
    if (!record || !record.accessToken) {
      throw new Error("Facebook account is not connected.");
    }

    const fbProvider = this.getProvider("facebook");
    let pages = record.profile?.availablePages || [];
    if (!pages.length || !pages.some(p => p.id === pageId)) {
      pages = await fbProvider.fetchPages(record.accessToken);
    }

    const chosen = pages.find(p => p.id === pageId);
    if (!chosen) {
      throw new Error(`Facebook Page ${pageId} not found in authorized pages.`);
    }

    const updatedProfile = {
      ...(record.profile || {}),
      id: chosen.id,
      name: chosen.name,
      category: chosen.category || "",
      avatarUrl: chosen.avatarUrl || "",
      pageId: chosen.id,
      pageAccessToken: chosen.accessToken,
      availablePages: pages
    };

    db.saveOAuthRecord(accountId, "facebook", {
      ...record,
      profile: updatedProfile,
      lastVerifiedAt: new Date().toISOString()
    });

    db.log("info", "oauth", `Selected Facebook Page "${chosen.name}" (${chosen.id}) for account ${accountId}`);
    return sanitizeProfileForClient(updatedProfile);
  }

  async getFacebookPages(accountId, refreshFromApi = false) {
    const record = db.getOAuthRecord(accountId, "facebook");
    if (!record || !record.accessToken) {
      return { selectedPageId: null, pages: [] };
    }

    let pages = record.profile?.availablePages || [];
    if (refreshFromApi || !pages.length) {
      const fbProvider = this.getProvider("facebook");
      pages = await fbProvider.fetchPages(record.accessToken);
      const curPageId = record.profile?.pageId;
      const chosen = pages.find(p => p.id === curPageId) || pages[0] || null;
      db.saveOAuthRecord(accountId, "facebook", {
        ...record,
        profile: {
          ...(record.profile || {}),
          id: chosen ? chosen.id : record.profile?.id,
          name: chosen ? chosen.name : record.profile?.name,
          category: chosen ? chosen.category : "",
          avatarUrl: chosen ? chosen.avatarUrl : "",
          pageId: chosen ? chosen.id : null,
          pageAccessToken: chosen ? chosen.accessToken : null,
          availablePages: pages
        }
      });
    }

    return {
      selectedPageId: record.profile?.pageId || null,
      pages: pages.map(({ accessToken: _t, ...safe }) => safe)
    };
  }

  async ensureValidToken(accountId, platform) {
    const record = db.getOAuthRecord(accountId, platform);
    if (!record || !record.accessToken) {
      throw new Error(`Account ${accountId} is not connected to ${platform} via OAuth.`);
    }

    const now = Date.now();
    // Refresh if expired or expires within 5 minutes
    if (record.expiresAt && (now >= record.expiresAt - (5 * 60 * 1000))) {
      if (record.refreshToken) {
        const provider = this.getProvider(platform);
        await provider.refreshToken(accountId, record);
        const updated = db.getOAuthRecord(accountId, platform);
        return updated.accessToken;
      }
      throw new Error(`${platform} access token expired and no refresh token is available. Please reconnect.`);
    }

    return record.accessToken;
  }

  disconnect(accountId, platform) {
    return db.deleteOAuthRecord(accountId, platform);
  }
}

const oauthManager = new OAuthManager();

module.exports = { oauthManager, OAuthManager };
