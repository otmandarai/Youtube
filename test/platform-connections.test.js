const test = require("node:test");
const assert = require("node:assert/strict");
const { hasPlatformAuthCookies } = require("../src/account-manager");

test("TikTok session detection requires an authentication cookie", () => {
  assert.equal(hasPlatformAuthCookies("tiktok", [
    { name: "sessionid", domain: ".tiktok.com" }
  ]), true);
  assert.equal(hasPlatformAuthCookies("tiktok", [
    { name: "ttwid", domain: ".tiktok.com" }
  ]), false);
  assert.equal(hasPlatformAuthCookies("tiktok", [
    { name: "sessionid", domain: ".example.com" }
  ]), false);
});
