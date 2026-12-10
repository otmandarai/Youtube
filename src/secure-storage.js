const crypto = require("crypto");
const { spawnSync } = require("child_process");

const DPAPI_PREFIX = "dpapi:v1:";
const FALLBACK_PREFIX = "aes256gcm:v1:";
const decryptCache = new Map();

function getFallbackKey() {
  const seed = `${process.env.COMPUTERNAME || "autosocial"}:${process.env.USERNAME || "local"}:autosocial-dpapi-fallback`;
  return crypto.createHash("sha256").update(seed).digest();
}

function runDpapiScript(script, payloadBase64) {
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, DPAPI_PAYLOAD: payloadBase64 },
      encoding: "utf8",
      windowsHide: true
    }
  );

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || "Windows DPAPI execution failed").trim());
  }
  return (result.stdout || "").trim();
}

function isEncrypted(value) {
  return (
    typeof value === "string" &&
    (value.startsWith(DPAPI_PREFIX) || value.startsWith(FALLBACK_PREFIX))
  );
}

/**
 * Encrypt a plaintext secret using Windows DPAPI (CurrentUser scope).
 */
function encryptSecret(plaintext) {
  if (plaintext === null || plaintext === undefined || plaintext === "") {
    return plaintext;
  }
  const str = String(plaintext);
  if (isEncrypted(str)) {
    return str;
  }

  if (process.platform === "win32") {
    const inputB64 = Buffer.from(str, "utf8").toString("base64");
    const script = [
      "Add-Type -AssemblyName System.Security;",
      "$raw = [Convert]::FromBase64String($env:DPAPI_PAYLOAD);",
      "$enc = [System.Security.Cryptography.ProtectedData]::Protect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
      "[Convert]::ToBase64String($enc)"
    ].join(" ");
    const outB64 = runDpapiScript(script, inputB64);
    const wrapped = `${DPAPI_PREFIX}${outB64}`;
    decryptCache.set(wrapped, str);
    return wrapped;
  }

  // Non-Windows fallback (AES-256-GCM)
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getFallbackKey(), iv);
  const encrypted = Buffer.concat([cipher.update(str, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([iv, tag, encrypted]).toString("base64");
  const wrapped = `${FALLBACK_PREFIX}${payload}`;
  decryptCache.set(wrapped, str);
  return wrapped;
}

/**
 * Decrypt a secret encrypted with Windows DPAPI.
 * Transparently returns legacy plaintext strings if not yet encrypted.
 */
function decryptSecret(ciphertext) {
  if (ciphertext === null || ciphertext === undefined || ciphertext === "") {
    return ciphertext;
  }
  const str = String(ciphertext);
  if (!isEncrypted(str)) {
    return str;
  }
  if (decryptCache.has(str)) {
    return decryptCache.get(str);
  }

  if (str.startsWith(DPAPI_PREFIX)) {
    if (process.platform !== "win32") {
      throw new Error("Cannot decrypt Windows DPAPI secret on non-Windows platform.");
    }
    const payload = str.slice(DPAPI_PREFIX.length);
    const script = [
      "Add-Type -AssemblyName System.Security;",
      "$enc = [Convert]::FromBase64String($env:DPAPI_PAYLOAD);",
      "$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
      "[Convert]::ToBase64String($dec)"
    ].join(" ");
    const outB64 = runDpapiScript(script, payload);
    const plain = Buffer.from(outB64, "base64").toString("utf8");
    decryptCache.set(str, plain);
    return plain;
  }

  if (str.startsWith(FALLBACK_PREFIX)) {
    const raw = Buffer.from(str.slice(FALLBACK_PREFIX.length), "base64");
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const data = raw.subarray(28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", getFallbackKey(), iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    decryptCache.set(str, plain);
    return plain;
  }

  return str;
}

/**
 * Encrypt sensitive fields in an OAuth record deep-cloning it safely.
 */
function protectOAuthRecord(record) {
  if (!record || typeof record !== "object") return record;
  const copy = JSON.parse(JSON.stringify(record));

  if (copy.accessToken) copy.accessToken = encryptSecret(copy.accessToken);
  if (copy.refreshToken) copy.refreshToken = encryptSecret(copy.refreshToken);

  if (copy.profile && typeof copy.profile === "object") {
    if (copy.profile.pageAccessToken) {
      copy.profile.pageAccessToken = encryptSecret(copy.profile.pageAccessToken);
    }
    if (Array.isArray(copy.profile.availablePages)) {
      copy.profile.availablePages = copy.profile.availablePages.map((p) => ({
        ...p,
        accessToken: p.accessToken ? encryptSecret(p.accessToken) : p.accessToken
      }));
    }
  }

  copy.encryption = process.platform === "win32" ? "dpapi-current-user" : "aes-256-gcm";
  return copy;
}

/**
 * Decrypt sensitive fields in an OAuth record without mutating the stored object.
 */
function unprotectOAuthRecord(record) {
  if (!record || typeof record !== "object") return record;
  const copy = JSON.parse(JSON.stringify(record));

  if (copy.accessToken) copy.accessToken = decryptSecret(copy.accessToken);
  if (copy.refreshToken) copy.refreshToken = decryptSecret(copy.refreshToken);

  if (copy.profile && typeof copy.profile === "object") {
    if (copy.profile.pageAccessToken) {
      copy.profile.pageAccessToken = decryptSecret(copy.profile.pageAccessToken);
    }
    if (Array.isArray(copy.profile.availablePages)) {
      copy.profile.availablePages = copy.profile.availablePages.map((p) => ({
        ...p,
        accessToken: p.accessToken ? decryptSecret(p.accessToken) : p.accessToken
      }));
    }
  }

  return copy;
}

/**
 * Strip all tokens from an OAuth record/profile before returning to UI or logs.
 */
function sanitizeProfileForClient(profile) {
  if (!profile || typeof profile !== "object") return profile || null;
  const { pageAccessToken, accessToken, refreshToken, ...safe } = profile;
  if (Array.isArray(safe.availablePages)) {
    safe.availablePages = safe.availablePages.map((p) => {
      const { accessToken: _pageTok, ...safePage } = p;
      return safePage;
    });
  }
  return safe;
}

module.exports = {
  DPAPI_PREFIX,
  isEncrypted,
  encryptSecret,
  decryptSecret,
  protectOAuthRecord,
  unprotectOAuthRecord,
  sanitizeProfileForClient
};
