const { oauthManager, OAuthManager } = require("./oauth/oauth-manager");
require("./oauth");

module.exports = {
  oauthEngine: oauthManager,
  oauthManager,
  OAuthManager
};
