const test = require("node:test");
const assert = require("node:assert/strict");
const { missingHashtags } = require("../src/format-post-caption");

test("inline Arabic hashtags are not repeated in platform captions", () => {
  const title = "الطالب الذي #خرج على #عباد #الله #ضُرب بخمس #سنوات";
  const description = "قصة #الطالب الذي خرج من المدرسة";
  assert.deepEqual(missingHashtags([title, description], ["خرج", "عباد", "الله", "ضرب", "سنوات", "مدرسة"]), ["#مدرسة"]);
});

test("additional topic tags are appended once", () => {
  assert.deepEqual(missingHashtags(["The #Future of video"], ["future", "editing", "editing"]), ["#editing"]);
});
