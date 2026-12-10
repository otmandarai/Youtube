const fs = require("fs");
const { db } = require("../database");
const { getYouTubeOAuthConfig } = require("../oauth-config");
const { createOAuthState } = require("../oauth-state");

class YouTubePlatformAdapter {
  static formatTitle(title) {
    const raw = String(title || "Short Clip")
      .replace(/[<>]/g, "")
      .replace(/\r?\n+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!raw) return "Video";
    if (raw.length <= 100) return raw;
    const slice = raw.slice(0, 100);
    const lastSpace = slice.lastIndexOf(" ");
    if (lastSpace > 40) {
      return slice.slice(0, lastSpace).trim();
    }
    return slice.trim() || "Video";
  }

  getConfig() {
    return getYouTubeOAuthConfig();
  }

  isConfigured() {
    const cfg = this.getConfig();
    return Boolean(cfg.clientId && cfg.clientSecret);
  }

  generateAuthUrl(accountId, redirectUri, options = {}) {
    const cfg = this.getConfig();
    if (!cfg.clientId || !cfg.clientSecret) {
      throw new Error("YouTube credentials missing in .env (YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET)");
    }

    const state = options.stateToken || createOAuthState({
      accountId,
      platform: "youtube",
      redirectUri
    });

    const params = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: cfg.scopes.join(" "),
      access_type: "offline",
      include_granted_scopes: "true",
      prompt: options.forceConsent === false ? "select_account" : "consent",
      state
    });

    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  async exchangeCode(code, redirectUri) {
    const cfg = this.getConfig();
    const params = new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      code,
      grant_type: "authorization_code",
      redirect_uri: redirectUri
    });

    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString()
    });

    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(`Google OAuth error: ${data.error_description || data.error || "Failed exchanging code"}`);
    }

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || null,
      tokenType: data.token_type || "Bearer",
      expiresIn: data.expires_in,
      scopes: data.scope ? data.scope.split(" ") : cfg.scopes
    };
  }

  async refreshToken(accountId, record) {
    if (!record || !record.refreshToken) {
      throw new Error("No refresh token available for YouTube. Please reconnect with consent.");
    }

    const cfg = this.getConfig();
    const params = new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: record.refreshToken,
      grant_type: "refresh_token"
    });

    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString()
    });

    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(`Google token refresh error: ${data.error_description || data.error || "Token refresh failed"}`);
    }

    const updated = {
      ...record,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || record.refreshToken,
      expiresAt: Date.now() + ((data.expires_in || 3600) * 1000),
      lastVerifiedAt: new Date().toISOString()
    };

    db.saveOAuthRecord(accountId, "youtube", updated);
    return updated.accessToken;
  }

  async fetchProfile(accessToken) {
    const res = await fetch(
      "https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true",
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`Failed fetching YouTube channel info (${res.status}): ${errBody}`);
    }

    const data = await res.json();
    const item = data.items?.[0];
    if (!item) {
      return {
        id: "no_channel",
        channelId: null,
        name: "No YouTube Channel Found",
        username: "none",
        avatarUrl: "",
        description: ""
      };
    }

    const thumbs = item.snippet?.thumbnails || {};
    const avatarUrl = thumbs.high?.url || thumbs.medium?.url || thumbs.default?.url || "";

    return {
      id: item.id,
      channelId: item.id,
      name: item.snippet?.title || "YouTube Channel",
      username: item.snippet?.customUrl || item.id,
      avatarUrl,
      description: item.snippet?.description || "",
      subscriberCount: item.statistics?.subscriberCount || null
    };
  }

  /**
   * Check current video status on YouTube via videos.list
   */
  async getVideoStatus(accessToken, videoId) {
    const res = await fetch(
      `https://www.googleapis.com/youtube/v3/videos?part=status,processingDetails&id=${encodeURIComponent(videoId)}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`YouTube videos.list failed (${res.status}): ${errText}`);
    }

    const data = await res.json();
    const item = data.items?.[0];
    if (!item) {
      return { exists: false, isPublic: false, isScheduled: false, privacyStatus: "missing" };
    }

    const st = item.status || {};
    const proc = item.processingDetails || {};
    const isPublic = st.privacyStatus === "public";
    const isScheduled = st.privacyStatus === "private" && Boolean(st.publishAt);

    return {
      exists: true,
      videoId: item.id,
      privacyStatus: st.privacyStatus || null,
      publishAt: st.publishAt || null,
      uploadStatus: st.uploadStatus || null,
      failureReason: st.failureReason || null,
      rejectionReason: st.rejectionReason || null,
      processingStatus: proc.processingStatus || null,
      isPublic,
      isScheduled
    };
  }

  /**
   * Upload video via YouTube Data API v3 (videos.insert resumable upload).
   * When publishAt is provided, uploads as Private with status.publishAt and verifies acceptance.
   */
  async uploadAndSchedule({
    accessToken,
    videoPath,
    title,
    description,
    hashtags = [],
    publishAt = null
  }) {
    throw new Error("YouTube API upload/scheduling is disabled. Use the YouTube Studio browser workflow.");
    if (!fs.existsSync(videoPath)) {
      throw new Error(`Video file not found: ${videoPath}`);
    }

    const fileSize = fs.statSync(videoPath).size;
    const cleanTitle = YouTubePlatformAdapter.formatTitle(title);

    const tagList = Array.isArray(hashtags)
      ? hashtags.map(t => String(t).trim().replace(/^#/, "")).filter(Boolean)
      : [];
    let fullDesc = (description || "").trim();
    const missingDescTags = tagList.filter(t => !new RegExp(`#${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`, "i").test(fullDesc));
    if (missingDescTags.length > 0) {
      fullDesc = (fullDesc ? `${fullDesc}\n\n` : "") + missingDescTags.map(t => `#${t}`).join(" ");
    }
    fullDesc = fullDesc.replace(/[<>]/g, "").slice(0, 5000);

    const status = {
      privacyStatus: publishAt ? "private" : "public",
      selfDeclaredMadeForKids: false
    };

    let requestedPublishAtIso = null;
    if (publishAt) {
      const pubDate = new Date(publishAt);
      if (Number.isNaN(pubDate.getTime())) {
        throw new Error(`Invalid YouTube publishAt date: ${publishAt}`);
      }
      if (pubDate.getTime() <= Date.now()) {
        throw new Error("YouTube schedule time (publishAt) must be in the future.");
      }
      requestedPublishAtIso = pubDate.toISOString();
      status.publishAt = requestedPublishAtIso;
    }

    const metadata = {
      snippet: {
        title: cleanTitle || "Video",
        description: fullDesc,
        tags: tagList.slice(0, 20),
        categoryId: "22"
      },
      status
    };

    // Step 1: Initiate resumable upload via videos.insert
    const initRes = await fetch(
      "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Length": String(fileSize),
          "X-Upload-Content-Type": "video/mp4"
        },
        body: JSON.stringify(metadata)
      }
    );

    if (!initRes.ok) {
      const errText = await initRes.text().catch(() => "");
      throw new Error(`YouTube videos.insert initiation failed (${initRes.status}): ${errText}`);
    }

    const uploadUrl = initRes.headers.get("location");
    if (!uploadUrl) {
      throw new Error("YouTube did not return a resumable upload location header.");
    }

    // Step 2: Upload video file stream
    const fileStream = fs.createReadStream(videoPath);
    const uploadRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Length": String(fileSize),
        "Content-Type": "video/mp4"
      },
      body: fileStream,
      duplex: "half"
    });

    if (!uploadRes.ok) {
      const errText = await uploadRes.text().catch(() => "");
      throw new Error(`YouTube video binary upload failed (${uploadRes.status}): ${errText}`);
    }

    const videoData = await uploadRes.json();
    if (!videoData || !videoData.id) {
      throw new Error("YouTube upload succeeded but no Video ID was returned.");
    }

    // Step 3: Verify schedule/status acceptance via videos.list (or insert response)
    let confirmed = null;
    try {
      confirmed = await this.getVideoStatus(accessToken, videoData.id);
    } catch (_) {
      confirmed = {
        exists: true,
        privacyStatus: videoData.status?.privacyStatus || status.privacyStatus,
        publishAt: videoData.status?.publishAt || null,
        uploadStatus: videoData.status?.uploadStatus || "uploaded"
      };
    }

    if (confirmed.uploadStatus === "rejected" || confirmed.rejectionReason) {
      throw new Error(`YouTube rejected video (${confirmed.rejectionReason || confirmed.failureReason || "rejected"}).`);
    }

    if (publishAt) {
      const acceptedAt = confirmed.publishAt || videoData.status?.publishAt;
      if (!acceptedAt || confirmed.privacyStatus !== "private") {
        throw new Error(
          `YouTube did not confirm scheduled publishAt (privacyStatus=${confirmed.privacyStatus}, publishAt=${acceptedAt}).`
        );
      }

      return {
        success: true,
        uploaded: true,
        scheduled: true,
        platformPostId: videoData.id,
        postUrl: `https://youtube.com/shorts/${videoData.id}`,
        publishAt: acceptedAt,
        platformState: `private_scheduled:${confirmed.uploadStatus || "uploaded"}`
      };
    }

    return {
      success: true,
      uploaded: true,
      scheduled: false,
      platformPostId: videoData.id,
      postUrl: `https://youtube.com/shorts/${videoData.id}`,
      publishAt: null,
      platformState: confirmed.privacyStatus || "public"
    };
  }
}

module.exports = { YouTubePlatformAdapter };
