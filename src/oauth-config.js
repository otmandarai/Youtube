const { db } = require("./database");

/**
 * Centralized OAuth 2.0 configuration loader.
 * Reads credentials from environment variables (.env) or DPAPI-encrypted Settings storage — never hardcodes secrets.
 */

function readConfigVar(key, fallbackKey = null) {
  const envVal = (process.env[key] || "").trim();
  if (envVal) return envVal;
  const dbVal = db.getAppCredential(key);
  if (dbVal) return dbVal;
  if (fallbackKey) {
    const fbEnv = (process.env[fallbackKey] || "").trim();
    if (fbEnv) return fbEnv;
    const fbDb = db.getAppCredential(fallbackKey);
    if (fbDb) return fbDb;
  }
  return "";
}

function getYouTubeOAuthConfig() {
  return {
    clientId: readConfigVar("YOUTUBE_CLIENT_ID"),
    clientSecret: readConfigVar("YOUTUBE_CLIENT_SECRET"),
    redirectUri: readConfigVar("YOUTUBE_REDIRECT_URI"),
    scopes: [
      "https://www.googleapis.com/auth/youtube.upload",
      "https://www.googleapis.com/auth/youtube.readonly"
    ]
  };
}

function getFacebookOAuthConfig() {
  return {
    appId: readConfigVar("META_APP_ID", "FACEBOOK_APP_ID"),
    appSecret: readConfigVar("META_APP_SECRET", "FACEBOOK_APP_SECRET"),
    redirectUri: readConfigVar("FACEBOOK_REDIRECT_URI"),
    apiVersion: (process.env.META_GRAPH_VERSION || "v21.0").trim(),
    scopes: [
      "pages_show_list",
      "pages_read_engagement",
      "pages_manage_engagement",
      "read_insights",
      "pages_manage_posts",
      "publish_video"
    ]
  };
}

function getInstagramOAuthConfig() {
  return {
    appId: readConfigVar("META_APP_ID", "INSTAGRAM_APP_ID"),
    appSecret: readConfigVar("META_APP_SECRET", "INSTAGRAM_APP_SECRET"),
    redirectUri: readConfigVar("INSTAGRAM_REDIRECT_URI"),
    apiVersion: (process.env.META_GRAPH_VERSION || "v21.0").trim(),
    scopes: [
      "instagram_basic",
      "instagram_manage_insights",
      "instagram_content_publish",
      "pages_show_list"
    ]
  };
}

function getTikTokOAuthConfig() {
  return {
    clientKey: readConfigVar("TIKTOK_CLIENT_KEY"),
    clientSecret: readConfigVar("TIKTOK_CLIENT_SECRET"),
    redirectUri: readConfigVar("TIKTOK_REDIRECT_URI"),
    scopes: [
      "user.info.basic",
      "video.list",
      "video.upload",
      "video.publish"
    ]
  };
}

function maskClientId(val) {
  if (!val) return "";
  if (val.length <= 8) return "****";
  return `${val.slice(0, 4)}...${val.slice(-4)}`;
}

function getSafeOAuthConfigSummary() {
  const yt = getYouTubeOAuthConfig();
  const fb = getFacebookOAuthConfig();
  const ig = getInstagramOAuthConfig();
  const tt = getTikTokOAuthConfig();

  return {
    youtube: {
      configured: Boolean(yt.clientId && yt.clientSecret),
      clientIdMasked: maskClientId(yt.clientId),
      hasSecret: Boolean(yt.clientSecret),
      secretLength: yt.clientSecret.length,
      redirectUri: yt.redirectUri,
      scopes: yt.scopes
    },
    facebook: {
      configured: Boolean(fb.appId && fb.appSecret),
      appIdMasked: maskClientId(fb.appId),
      hasSecret: Boolean(fb.appSecret),
      secretLength: fb.appSecret.length,
      redirectUri: fb.redirectUri,
      apiVersion: fb.apiVersion,
      scopes: fb.scopes
    },
    instagram: {
      configured: Boolean(ig.appId && ig.appSecret),
      appIdMasked: maskClientId(ig.appId),
      hasSecret: Boolean(ig.appSecret),
      secretLength: ig.appSecret.length,
      redirectUri: ig.redirectUri,
      scopes: ig.scopes
    },
    tiktok: {
      configured: Boolean(tt.clientKey && tt.clientSecret),
      clientKeyMasked: maskClientId(tt.clientKey),
      hasSecret: Boolean(tt.clientSecret),
      secretLength: tt.clientSecret.length,
      redirectUri: tt.redirectUri,
      scopes: tt.scopes
    }
  };
}

module.exports = {
  getYouTubeOAuthConfig,
  getFacebookOAuthConfig,
  getInstagramOAuthConfig,
  getTikTokOAuthConfig,
  getSafeOAuthConfigSummary
};
