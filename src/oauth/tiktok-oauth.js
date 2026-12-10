const fs = require("fs");
const { db } = require("../database");
const { getTikTokOAuthConfig } = require("../oauth-config");
const { createOAuthState } = require("../oauth-state");

class TikTokOAuthProvider {
  getConfig() {
    return getTikTokOAuthConfig();
  }

  isConfigured() {
    const cfg = this.getConfig();
    return Boolean(cfg.clientKey && cfg.clientSecret);
  }

  generateAuthUrl(accountId, redirectUri, options = {}) {
    const cfg = this.getConfig();
    if (!cfg.clientKey || !cfg.clientSecret) {
      throw new Error("TikTok App credentials missing in .env (TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET)");
    }

    const state = options.stateToken || createOAuthState({
      accountId,
      platform: "tiktok",
      redirectUri
    });

    const params = new URLSearchParams({
      client_key: cfg.clientKey,
      response_type: "code",
      scope: cfg.scopes.join(","),
      redirect_uri: redirectUri,
      state
    });

    return `https://www.tiktok.com/v2/auth/authorize/?${params.toString()}`;
  }

  async exchangeCode(code, redirectUri) {
    const cfg = this.getConfig();
    const params = new URLSearchParams({
      client_key: cfg.clientKey,
      client_secret: cfg.clientSecret,
      code,
      grant_type: "authorization_code",
      redirect_uri: redirectUri
    });

    const res = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString()
    });

    const data = await res.json();
    if (!res.ok || data.error || (data.data && data.data.error_code)) {
      const errMsg = data.error_description || data.message || data.error || "Failed exchanging TikTok code";
      throw new Error(`TikTok OAuth error: ${errMsg}`);
    }

    const tokenData = data.data || data;
    return {
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token || null,
      tokenType: "Bearer",
      expiresIn: tokenData.expires_in,
      scopes: tokenData.scope ? tokenData.scope.split(",") : cfg.scopes
    };
  }

  async refreshToken(accountId, record) {
    if (!record || !record.refreshToken) {
      throw new Error("No refresh token available for TikTok");
    }

    const cfg = this.getConfig();
    const params = new URLSearchParams({
      client_key: cfg.clientKey,
      client_secret: cfg.clientSecret,
      grant_type: "refresh_token",
      refresh_token: record.refreshToken
    });

    const res = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString()
    });

    const data = await res.json();
    const tokenData = data.data || data;
    if (!res.ok || data.error) {
      throw new Error(`TikTok token refresh error: ${data.message || data.error || "Token refresh failed"}`);
    }

    const updated = {
      ...record,
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token || record.refreshToken,
      expiresAt: Date.now() + ((tokenData.expires_in || 86400) * 1000),
      lastVerifiedAt: new Date().toISOString()
    };

    db.saveOAuthRecord(accountId, "tiktok", updated);
    return updated.accessToken;
  }

  async fetchProfile(accessToken) {
    const res = await fetch(
      "https://open.tiktokapis.com/v2/user/info/?fields=open_id,union_id,avatar_url,display_name",
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );

    const data = await res.json();
    const user = data.data?.user;
    if (!res.ok || !user) {
      throw new Error(`Failed fetching TikTok user profile: ${data.error?.message || res.status}`);
    }

    return {
      id: user.open_id,
      name: user.display_name || "TikTok Creator",
      username: user.open_id,
      avatarUrl: user.avatar_url || "",
      openId: user.open_id
    };
  }

  /**
   * Publish video to TikTok using TikTok Content Posting API v2 (FILE_UPLOAD)
   */
  async uploadAndPublish({
    accessToken,
    videoPath,
    title,
    description = "",
    hashtags = []
  }) {
    if (!fs.existsSync(videoPath)) {
      throw new Error(`Video file not found: ${videoPath}`);
    }

    const fileSize = fs.statSync(videoPath).size;
    const baseTitle = (title || description || "Video").trim();
    const tagList = Array.isArray(hashtags)
      ? hashtags
          .map(t => `#${String(t).trim().replace(/^#/, "")}`)
          .filter(t => t !== "#" && !new RegExp(`${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`, "i").test(baseTitle))
      : [];
    const fullTitle = [baseTitle, ...tagList].filter(Boolean).join(" ").slice(0, 2200);

    // Step 1: Initialize Direct Post upload
    const initRes = await fetch("https://open.tiktokapis.com/v2/post/publish/video/init/", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json; charset=UTF-8"
      },
      body: JSON.stringify({
        post_info: {
          title: fullTitle,
          privacy_level: "PUBLIC_TO_EVERYONE",
          disable_duet: false,
          disable_comment: false,
          disable_stitch: false
        },
        source_info: {
          source: "FILE_UPLOAD",
          video_size: fileSize,
          chunk_size: fileSize,
          total_chunk_count: 1
        }
      })
    });

    const initData = await initRes.json();
    if (!initRes.ok || initData.error?.code !== "ok" && initData.error?.code) {
      throw new Error(`TikTok publish init failed: ${initData.error?.message || initRes.status}`);
    }

    const publishId = initData.data?.publish_id;
    const uploadUrl = initData.data?.upload_url;
    if (!publishId || !uploadUrl) {
      throw new Error("TikTok did not return publish_id or upload_url.");
    }

    // Step 2: Upload video binary chunk
    const buffer = fs.readFileSync(videoPath);
    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Type": "video/mp4",
        "Content-Length": String(fileSize),
        "Content-Range": `bytes 0-${fileSize - 1}/${fileSize}`
      },
      body: buffer
    });

    if (!putRes.ok) {
      const errText = await putRes.text().catch(() => "");
      throw new Error(`TikTok video binary upload failed (${putRes.status}): ${errText}`);
    }

    // Step 3: Poll publish status briefly
    let statusText = "PROCESSING_UPLOAD";
    for (let i = 0; i < 6; i++) {
      await new Promise(r => setTimeout(r, 2000));
      const statusRes = await fetch("https://open.tiktokapis.com/v2/post/publish/status/fetch/", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json; charset=UTF-8"
        },
        body: JSON.stringify({ publish_id: publishId })
      });
      const statusData = await statusRes.json().catch(() => ({}));
      statusText = statusData.data?.status || statusText;
      if (statusText === "FAILED") {
        throw new Error(`TikTok publish failed: ${statusData.data?.fail_reason || "Unknown failure"}`);
      }
      if (statusText === "PUBLISH_COMPLETE") {
        break;
      }
    }

    return {
      success: true,
      uploaded: true,
      scheduled: false,
      platformPostId: publishId,
      postUrl: "https://www.tiktok.com",
      platformState: statusText
    };
  }
}

module.exports = { TikTokOAuthProvider };
