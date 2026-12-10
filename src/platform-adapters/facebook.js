const fs = require("fs");
const path = require("path");
const { db } = require("../database");
const { getFacebookOAuthConfig } = require("../oauth-config");
const { createOAuthState } = require("../oauth-state");

class FacebookPlatformAdapter {
  getConfig() {
    return getFacebookOAuthConfig();
  }

  isConfigured() {
    const cfg = this.getConfig();
    return Boolean(cfg.appId && cfg.appSecret);
  }

  generateAuthUrl(accountId, redirectUri, options = {}) {
    const cfg = this.getConfig();
    if (!cfg.appId || !cfg.appSecret) {
      throw new Error("Meta/Facebook App credentials missing in .env (META_APP_ID, META_APP_SECRET)");
    }

    const state = options.stateToken || createOAuthState({
      accountId,
      platform: "facebook",
      redirectUri
    });

    const params = new URLSearchParams({
      client_id: cfg.appId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: cfg.scopes.join(","),
      state
    });

    if (options.forceConsent) {
      params.set("auth_type", "rerequest");
    }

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
      throw new Error(`Facebook OAuth error: ${data.error?.message || "Failed exchanging code"}`);
    }

    const shortToken = data.access_token;

    // Exchange short-lived token for long-lived user token (~60 days)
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
    const expiresIn = longData.expires_in || 5184000;

    return {
      accessToken: userToken,
      refreshToken: userToken,
      tokenType: "Bearer",
      expiresIn,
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

    const newUserToken = data.access_token;
    const preferredPageId = record?.profile?.pageId || null;
    let updatedProfile = record.profile || null;
    try {
      updatedProfile = await this.fetchProfile(newUserToken, preferredPageId);
    } catch (_) {}

    const updated = {
      ...record,
      accessToken: newUserToken,
      refreshToken: newUserToken,
      expiresAt: Date.now() + ((data.expires_in || 5184000) * 1000),
      profile: updatedProfile,
      lastVerifiedAt: new Date().toISOString()
    };

    db.saveOAuthRecord(accountId, "facebook", updated);
    return updated.accessToken;
  }

  async fetchPages(accessToken) {
    const cfg = this.getConfig();
    const res = await fetch(
      `https://graph.facebook.com/${cfg.apiVersion}/me/accounts?fields=id,name,category,picture{url},access_token&limit=100&access_token=${encodeURIComponent(accessToken)}`
    );
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(`Failed fetching Facebook Pages: ${data.error?.message || res.status}`);
    }

    return (data.data || []).map(p => ({
      id: p.id,
      name: p.name,
      category: p.category || "Page",
      avatarUrl: p.picture?.data?.url || "",
      accessToken: p.access_token
    }));
  }

  async fetchProfile(accessToken, preferredPageId = null) {
    const cfg = this.getConfig();
    let userProfile = { id: "", name: "Facebook User", avatarUrl: "" };

    try {
      const meRes = await fetch(
        `https://graph.facebook.com/${cfg.apiVersion}/me?fields=id,name,picture{url}&access_token=${encodeURIComponent(accessToken)}`
      );
      const meData = await meRes.json();
      if (meRes.ok && !meData.error) {
        userProfile = {
          id: meData.id,
          name: meData.name || "Facebook User",
          avatarUrl: meData.picture?.data?.url || ""
        };
      }
    } catch (_) {}

    const pages = await this.fetchPages(accessToken);
    let selectedPage = null;
    if (preferredPageId) {
      selectedPage = pages.find(p => p.id === preferredPageId) || null;
    }
    if (!selectedPage && pages.length > 0) {
      selectedPage = pages[0];
    }

    return {
      id: selectedPage ? selectedPage.id : (userProfile.id || "no_page"),
      name: selectedPage ? selectedPage.name : "No Facebook Page Selected",
      category: selectedPage ? selectedPage.category : "",
      avatarUrl: selectedPage ? selectedPage.avatarUrl : userProfile.avatarUrl,
      userId: userProfile.id,
      userName: userProfile.name,
      pageId: selectedPage ? selectedPage.id : null,
      pageAccessToken: selectedPage ? selectedPage.accessToken : null,
      availablePages: pages
    };
  }

  /**
   * Check video/reel status on Facebook Graph API
   */
  async getVideoStatus(pageAccessToken, videoId) {
    const cfg = this.getConfig();
    const res = await fetch(
      `https://graph.facebook.com/${cfg.apiVersion}/${encodeURIComponent(videoId)}?fields=id,published,scheduled_publish_time,status,permalink_url&access_token=${encodeURIComponent(pageAccessToken)}`
    );
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(`Facebook status check failed: ${data.error?.message || res.status}`);
    }

    const videoStatus = data.status?.video_status || null;
    const isPublic = Boolean(data.published === true || videoStatus === "ready" && data.published !== false && !data.scheduled_publish_time);
    const isScheduled = Boolean(data.scheduled_publish_time) && data.published === false;

    return {
      exists: true,
      videoId: data.id,
      published: Boolean(data.published),
      scheduledPublishTime: data.scheduled_publish_time
        ? new Date(Number(data.scheduled_publish_time) * 1000).toISOString()
        : null,
      videoStatus,
      permalinkUrl: data.permalink_url ? `https://www.facebook.com${data.permalink_url.startsWith("/") ? data.permalink_url : "/" + data.permalink_url}` : `https://www.facebook.com/${data.id}`,
      isPublic,
      isScheduled
    };
  }

  validateScheduleTime(publishAt) {
    const pubDate = new Date(publishAt);
    if (Number.isNaN(pubDate.getTime())) {
      throw new Error(`Invalid Facebook publishAt date: ${publishAt}`);
    }
    const unixTime = Math.floor(pubDate.getTime() / 1000);
    const nowUnix = Math.floor(Date.now() / 1000);

    // Meta Graph API requires scheduled_publish_time between 10 minutes and 75 days (30 days in some endpoints)
    if (unixTime < nowUnix + 600) {
      throw new Error("Facebook schedule time must be at least 10 minutes in the future.");
    }
    if (unixTime > nowUnix + (75 * 86400)) {
      throw new Error("Facebook schedule time cannot exceed 75 days in the future.");
    }
    return { pubDate, unixTime };
  }

  buildDescription(description, hashtags) {
    let fullDesc = (description || "").trim();
    const tagList = Array.isArray(hashtags)
      ? hashtags.map(t => String(t).trim().replace(/^#/, "")).filter(Boolean)
      : [];
    const missingTags = tagList.filter(
      t => !new RegExp(`#${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`, "i").test(fullDesc)
    );
    if (missingTags.length > 0) {
      fullDesc = (fullDesc ? `${fullDesc}\n\n` : "") + missingTags.map(t => `#${t}`).join(" ");
    }
    return fullDesc.trim();
  }

  /**
   * Upload and optionally schedule a standard Facebook Page video
   */
  async uploadVideoToPage({
    pageAccessToken,
    pageId,
    videoPath,
    title,
    description,
    hashtags = [],
    publishAt = null
  }) {
    throw new Error("Facebook API upload/scheduling is disabled. Use the Facebook Page browser workflow.");
    if (!fs.existsSync(videoPath)) {
      throw new Error(`Video file not found: ${videoPath}`);
    }
    if (!pageId || !pageAccessToken) {
      throw new Error("Facebook Page ID or Page Access Token missing.");
    }

    const cfg = this.getConfig();
    const fullDesc = this.buildDescription(description, hashtags);
    const formData = new FormData();
    formData.append("title", (title || "Video").slice(0, 255));
    formData.append("description", fullDesc);

    let scheduledIso = null;
    if (publishAt) {
      const { pubDate, unixTime } = this.validateScheduleTime(publishAt);
      scheduledIso = pubDate.toISOString();
      formData.append("published", "false");
      formData.append("scheduled_publish_time", String(unixTime));
    } else {
      formData.append("published", "true");
    }

    const fileBuffer = fs.readFileSync(videoPath);
    const blob = new Blob([fileBuffer], { type: "video/mp4" });
    formData.append("source", blob, path.basename(videoPath));

    const uploadUrl = `https://graph.facebook.com/${cfg.apiVersion}/${pageId}/videos?access_token=${encodeURIComponent(pageAccessToken)}`;
    const res = await fetch(uploadUrl, { method: "POST", body: formData });
    const data = await res.json();

    if (!res.ok || data.error || !data.id) {
      throw new Error(`Facebook video upload failed: ${data.error?.message || "Unknown Graph API error"}`);
    }

    return this.confirmUploadOrSchedule({
      pageAccessToken,
      videoId: data.id,
      publishAt: scheduledIso,
      kind: "video"
    });
  }

  /**
   * Upload and optionally schedule a Facebook Reel using Meta's 3-phase Reels Publishing API
   */
  async uploadReelToPage({
    pageAccessToken,
    pageId,
    videoPath,
    title,
    description,
    hashtags = [],
    publishAt = null
  }) {
    throw new Error("Facebook API upload/scheduling is disabled. Use the Facebook Page browser workflow.");
    if (!fs.existsSync(videoPath)) {
      throw new Error(`Video file not found: ${videoPath}`);
    }
    if (!pageId || !pageAccessToken) {
      throw new Error("Facebook Page ID or Page Access Token missing.");
    }

    const cfg = this.getConfig();
    const fileSize = fs.statSync(videoPath).size;
    const fullDesc = this.buildDescription(
      title ? `${title}\n\n${description || ""}` : description,
      hashtags
    );

    let scheduledUnix = null;
    let scheduledIso = null;
    if (publishAt) {
      const { pubDate, unixTime } = this.validateScheduleTime(publishAt);
      scheduledUnix = unixTime;
      scheduledIso = pubDate.toISOString();
    }

    // Phase 1: Start Reel upload session
    const startParams = new URLSearchParams({
      upload_phase: "start",
      access_token: pageAccessToken
    });
    const startRes = await fetch(
      `https://graph.facebook.com/${cfg.apiVersion}/${pageId}/video_reels?${startParams.toString()}`,
      { method: "POST" }
    );
    const startData = await startRes.json();
    if (!startRes.ok || startData.error || !startData.video_id || !startData.upload_url) {
      throw new Error(`Facebook Reels start phase failed: ${startData.error?.message || "Missing video_id or upload_url"}`);
    }

    const videoId = startData.video_id;
    const uploadUrl = startData.upload_url;

    // Phase 2: Binary upload to rupload.facebook.com
    const fileBuffer = fs.readFileSync(videoPath);
    const uploadRes = await fetch(uploadUrl, {
      method: "POST",
      headers: {
        Authorization: `OAuth ${pageAccessToken}`,
        offset: "0",
        file_size: String(fileSize),
        "Content-Type": "application/octet-stream"
      },
      body: fileBuffer
    });
    const uploadData = await uploadRes.json().catch(() => ({}));
    if (!uploadRes.ok || uploadData.error || uploadData.success === false) {
      throw new Error(`Facebook Reels binary upload failed: ${uploadData.error?.message || uploadRes.status}`);
    }

    // Phase 3: Finish and publish/schedule Reel
    const finishParams = new URLSearchParams({
      upload_phase: "finish",
      video_id: videoId,
      video_state: scheduledUnix ? "SCHEDULED" : "PUBLISHED",
      description: fullDesc.slice(0, 2200),
      access_token: pageAccessToken
    });
    if (title) {
      finishParams.set("title", String(title).slice(0, 255));
    }
    if (scheduledUnix) {
      finishParams.set("scheduled_publish_time", String(scheduledUnix));
    }

    const finishRes = await fetch(
      `https://graph.facebook.com/${cfg.apiVersion}/${pageId}/video_reels?${finishParams.toString()}`,
      { method: "POST" }
    );
    const finishData = await finishRes.json();
    if (!finishRes.ok || finishData.error || finishData.success === false) {
      throw new Error(`Facebook Reels finish/schedule failed: ${finishData.error?.message || "Unknown Graph API error"}`);
    }

    return this.confirmUploadOrSchedule({
      pageAccessToken,
      videoId,
      publishAt: scheduledIso,
      kind: "reel"
    });
  }

  /**
   * Verify with Meta Graph API that the uploaded Video/Reel and its scheduled time were accepted.
   */
  async confirmUploadOrSchedule({ pageAccessToken, videoId, publishAt, kind }) {
    let confirmed = null;
    try {
      confirmed = await this.getVideoStatus(pageAccessToken, videoId);
    } catch (_) {
      confirmed = null;
    }

    if (publishAt) {
      if (confirmed && confirmed.published === true) {
        throw new Error(`Facebook published the ${kind} immediately instead of honoring scheduled_publish_time.`);
      }
      if (confirmed && confirmed.scheduledPublishTime === null && confirmed.videoStatus === "error") {
        throw new Error(`Facebook rejected the scheduled ${kind}.`);
      }

      return {
        success: true,
        uploaded: true,
        scheduled: true,
        contentType: kind,
        platformPostId: videoId,
        postUrl: confirmed?.permalinkUrl || `https://www.facebook.com/${videoId}`,
        publishAt: confirmed?.scheduledPublishTime || publishAt,
        platformState: `${kind}_scheduled:${confirmed?.videoStatus || "processing"}`
      };
    }

    return {
      success: true,
      uploaded: true,
      scheduled: false,
      contentType: kind,
      platformPostId: videoId,
      postUrl: confirmed?.permalinkUrl || `https://www.facebook.com/${videoId}`,
      publishAt: null,
      platformState: `${kind}_published:${confirmed?.videoStatus || "ready"}`
    };
  }

  async uploadAndSchedule(opts) {
    throw new Error("Facebook API upload/scheduling is disabled. Use the Facebook Page browser workflow.");
  }
}

module.exports = { FacebookPlatformAdapter };
