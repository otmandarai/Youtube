function hashtagKey(value) {
  return String(value || "").normalize("NFKC").toLowerCase()
    .replace(/[\u064b-\u065f\u0670]/g, "").replace(/^#/, "");
}

function missingHashtags(texts, hashtags) {
  const body = (texts || []).filter(Boolean).join(" ");
  const existing = new Set(
    [...body.matchAll(/#([\p{L}\p{M}\p{N}_]+)/gu)].map(match => hashtagKey(match[1]))
  );
  const out = [];
  for (const raw of hashtags || []) {
    const tag = String(raw || "").trim().replace(/^#/, "");
    const key = hashtagKey(tag);
    if (!key || existing.has(key)) continue;
    existing.add(key);
    out.push(`#${tag}`);
  }
  return out;
}

module.exports = { missingHashtags };
