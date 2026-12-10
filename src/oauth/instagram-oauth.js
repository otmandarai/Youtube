const { db } = require("../database");
const { getInstagramOAuthConfig } = require("../oauth-config");
const { createOAuthState } = require("../oauth-state");

class InstagramOAuthProvider {
  getConfig() {
    return getInstagramOAuthConfig();
  }

  isConfigured() {
    const cfg = this.getConfig();
    return Boolean(cfg.appId && cfg.appSecret);
  }

  generateAuthUrl(accountId, redirectUri, options = {}) {
    const cfg = this.getConfig();
    if (!cfg.appId || !cfg.appSecret) {
      throw new Error("Meta/Instagram App credentials missing in .env (META_APP_ID, META_APP_SECRET)");
    }

    const state = options.stateToken || createOAuthState({
      accountId,
      platform: "instagram",
      redirectUri
    });

    const params = new URLSearchParams({
      client_id: cfg.appId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: cfg.scopes.join(","),
      state
    });

    return `https://www.facebook.com/${cfg.apiVersion}/dialog/oauth?${params.toString()}`;
  }

  async exchangeCode(code, redirectUri) {
    const cfg = this.getConfig();
    const tokenParams = new URLSearchParams({
      client_id: cfg.appId,
      client_secret: cfg.appSecret,
      redirect_uri: redirectUri,
      code
    });

    const res = await fetch(
      `https://graph.facebook.com/${cfg.apiVersion}/oauth/access_token?${tokenParams.toString()}`
    );
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(`Instagram OAuth error: ${data.error?.message || "Failed exchanging code"}`);
    }

    const shortToken = data.access_token;

    const longParams = new URLSearchParams({
      grant_type: "fb_exchange_token",
      client_id: cfg.appId,
      client_secret: cfg.appSecret,
      fb_exchange_token: shortToken
    });

    const longRes = await fetch(
      `https://graph.facebook.com/${cfg.apiVersion}/oauth/access_token?${longParams.toString()}`
    );
    const longData = await longRes.json();
    const userToken = longData.access_token || shortToken;

    return {
      accessToken: userToken,
      refreshToken: userToken,
      tokenType: "Bearer",
      expiresIn: longData.expires_in || 5184000,
      scopes: cfg.scopes
    };
  }

  async refreshToken(accountId, record) {
    const cfg = this.getConfig();
    const params = new URLSearchParams({
      grant_type: "fb_exchange_token",
      client_id: cfg.appId,
      client_secret: cfg.appSecret,
      fb_exchange_token: record.accessToken
    });

    const res = await fetch(
      `https://graph.facebook.com/${cfg.apiVersion}/oauth/access_token?${params.toString()}`
    );
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(`Meta token refresh failed: ${data.error?.message || "Token refresh failed"}`);
    }

    const updated = {
      ...record,
      accessToken: data.access_token,
      refreshToken: data.access_token,
      expiresAt: Date.now() + ((data.expires_in || 5184000) * 1000),
      lastVerifiedAt: new Date().toISOString()
    };

    db.saveOAuthRecord(accountId, "instagram", updated);
    return updated.accessToken;
  }

  async fetchProfile(accessToken) {
    const cfg = this.getConfig();
    const pagesRes = await fetch(
      `https://graph.facebook.com/${cfg.apiVersion}/me/accounts?fields=id,name,instagram_business_account{id,username,name,profile_picture_url}&access_token=${encodeURIComponent(accessToken)}`
    );
    const pagesData = await pagesRes.json();

    if (!pagesRes.ok || pagesData.error) {
      return { id: "unknown", name: "Instagram Account", igUserId: null };
    }

    const pages = pagesData.data || [];
    let igAccount = null;
    let pageName = "";

    for (const p of pages) {
      if (p.instagram_business_account) {
        igAccount = p.instagram_business_account;
        pageName = p.name;
        break;
      }
    }

    if (!igAccount) {
      return {
        id: "no_ig_linked",
        name: "No Linked Instagram Professional Account",
        username: "none",
        warning: "Make sure your Instagram account is switched to Professional/Business/Creator and linked to a Facebook Page."
      };
    }

    return {
      id: igAccount.id,
      name: igAccount.name || igAccount.username,
      username: igAccount.username,
      avatarUrl: igAccount.profile_picture_url || "",
      linkedPage: pageName,
      igUserId: igAccount.id
    };
  }
}

module.exports = { InstagramOAuthProvider };
