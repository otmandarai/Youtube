const { oauthManager } = require("./oauth-manager");
const { YouTubeOAuthProvider } = require("./youtube-oauth");
const { FacebookOAuthProvider } = require("./facebook-oauth");
const { InstagramOAuthProvider } = require("./instagram-oauth");
const { TikTokOAuthProvider } = require("./tiktok-oauth");

const youtubeProvider = new YouTubeOAuthProvider();
const facebookProvider = new FacebookOAuthProvider();
const instagramProvider = new InstagramOAuthProvider();
const tiktokProvider = new TikTokOAuthProvider();

oauthManager.registerProvider("youtube", youtubeProvider);
oauthManager.registerProvider("facebook", facebookProvider);
oauthManager.registerProvider("instagram", instagramProvider);
oauthManager.registerProvider("tiktok", tiktokProvider);

module.exports = {
  oauthManager,
  youtubeProvider,
  facebookProvider,
  instagramProvider,
  tiktokProvider
};
