const crypto = require("crypto");

const DEFAULT_TTL_MS = 10 * 60 * 1000; // 10 minutes
const pendingStates = new Map();

function cleanupExpired() {
  const now = Date.now();
  for (const [token, entry] of pendingStates.entries()) {
    if (now > entry.expiresAt) {
      pendingStates.delete(token);
    }
  }
}

/**
 * Create a single-use, CSRF-protected, time-limited OAuth state token.
 */
function createOAuthState({ accountId, platform, redirectUri = "", extra = {} }, ttlMs = DEFAULT_TTL_MS) {
  cleanupExpired();
  const nonce = crypto.randomBytes(24).toString("base64url");
  const entry = {
    nonce,
    accountId: String(accountId || "default"),
    platform: String(platform || "").toLowerCase(),
    redirectUri,
    extra,
    createdAt: Date.now(),
    expiresAt: Date.now() + ttlMs
  };
  pendingStates.set(nonce, entry);
  return nonce;
}

/**
 * Validate and consume a state token once (prevents replay and CSRF attacks).
 */
function consumeOAuthState(stateToken, expectedPlatform) {
  cleanupExpired();
  if (!stateToken || typeof stateToken !== "string") {
    throw new Error("Missing OAuth state parameter (CSRF check failed).");
  }

  const entry = pendingStates.get(stateToken);
  if (!entry) {
    throw new Error("Invalid or expired OAuth state parameter. Please start authorization again.");
  }

  // Single-use: remove immediately
  pendingStates.delete(stateToken);

  if (Date.now() > entry.expiresAt) {
    throw new Error("OAuth authorization session expired. Please try connecting again.");
  }

  if (expectedPlatform && entry.platform !== String(expectedPlatform).toLowerCase()) {
    throw new Error(`OAuth state platform mismatch (expected ${expectedPlatform}, got ${entry.platform}).`);
  }

  return entry;
}

function getPendingStateCount() {
  cleanupExpired();
  return pendingStates.size;
}

module.exports = {
  createOAuthState,
  consumeOAuthState,
  getPendingStateCount
};
