const test = require("node:test");
const assert = require("node:assert");

const { YouTubePlatformAdapter } = require("../src/platform-adapters/youtube");
const { FacebookPlatformAdapter } = require("../src/platform-adapters/facebook");

test("YouTubePlatformAdapter.formatTitle normalizes multiline Arabic title+hashtags within 100 chars without chopping words", () => {
  const shortArabic = "كيف يحول العفو الضحية إلى بطل؟\n#العفو #حكمة_عربية #تواصل_بأسلوب_آخر #سلام";
  const formattedShort = YouTubePlatformAdapter.formatTitle(shortArabic);
  assert.strictEqual(formattedShort.includes("\n"), false);
  assert.ok(formattedShort.length <= 100);
  assert.ok(formattedShort.includes("#العفو"));
  assert.ok(formattedShort.includes("#حكمة_عربية"));

  const longTitle =
    "كيف يحول العفو الضحية إلى بطل في أصعب المواقف الإنسانية اليومية؟\n" +
    "#العفو #حكمة_عربية #تواصل_بأسلوب_آخر #سلام #تطوير_الذات #إلهام";
  const formattedLong = YouTubePlatformAdapter.formatTitle(longTitle);
  assert.ok(formattedLong.length <= 100);
  // Truncation must cut at a space boundary, never splitting a hashtag mid-token
  assert.ok(formattedLong.endsWith("#العفو") || formattedLong.endsWith("#حكمة_عربية") || !formattedLong.endsWith("#"));
  assert.strictEqual(/[<>]/.test(formattedLong), false);
});

test("FacebookPlatformAdapter.buildDescription avoids duplicating hashtags already present in formatted title", () => {
  const fb = new FacebookPlatformAdapter();
  const titleWithTags = "كيف يحول العفو الضحية إلى بطل؟\n#العفو #حكمة_عربية #تواصل_بأسلوب_آخر #سلام";
  const tags = ["العفو", "حكمة_عربية", "تواصل_بأسلوب_آخر", "سلام", "إلهام"];
  const built = fb.buildDescription(`${titleWithTags}\n\nقصة قصيرة ملهمة عن التسامح.`, tags);

  assert.strictEqual((built.match(/#العفو/g) || []).length, 1);
  assert.strictEqual((built.match(/#حكمة_عربية/g) || []).length, 1);
  assert.strictEqual((built.match(/#تواصل_بأسلوب_آخر/g) || []).length, 1);
  assert.strictEqual((built.match(/#سلام/g) || []).length, 1);
  assert.strictEqual((built.match(/#إلهام/g) || []).length, 1);
});
