const test = require("node:test");
const assert = require("node:assert/strict");
const facebookUploader = require("../src/facebook-uploader");
const youtubeUploader = require("../src/youtube-uploader");

test("YouTube acknowledges the pending content checks warning after Schedule", async () => {
  let visible = true;
  let clicked = 0;
  const okButton = {
    first() { return this; },
    isVisible: async () => visible,
    isEnabled: async () => true,
    click: async () => { clicked += 1; visible = false; },
  };
  const warning = {
    last() { return this; },
    waitFor: async ({ state }) => {
      if (state === "visible") assert.equal(visible, true);
      if (state === "hidden") assert.equal(visible, false);
    },
    isVisible: async () => visible,
    locator: () => ({ getByRole: () => okButton }),
  };
  const page = { getByText: () => warning };
  assert.equal(await youtubeUploader.__test.acknowledgePendingChecksDialog(page), true);
  assert.equal(clicked, 1);
});

const {
  reelUploadProgressComplete,
  waitForReelUploadComplete,
  findFooterNextButton,
  findFooterScheduleButton,
  dialogDateValueMatches,
  scheduledRowMatchesLocalTime,
  inlineScheduleTimeFromText,
  localDateTime,
  hasReelScheduledConfirmation,
  confirmedReelScheduleAfterError,
  facebookComposerDateLocale,
  matchScheduledReelWithoutOpeningDetails,
  repairInlineScheduleDate,
} = require("../src/facebook-uploader").__test;

test("Facebook repairs a date that reverted after the time field was entered", async () => {
  let value = "Dec 10, 2026";
  let calendarOpen = false;
  const previousStyle = global.getComputedStyle;
  global.getComputedStyle = () => ({ visibility: "visible", display: "block" });
  const field = {
    isVisible: async () => true, isEnabled: async () => true,
    inputValue: async () => value,
    getAttribute: async name => name === "type" ? "text" : null,
    evaluate: async fn => fn({
      value,
      getAttribute: name => name === "aria-label" ? "Date" : name === "type" ? "text" : null,
      parentElement: null,
    }),
    click: async () => { calendarOpen = true; },
    fill: async () => { throw new Error("The full date must not be typed into Meta's text field"); },
    type: async () => { throw new Error("The full date must not be typed into Meta's text field"); },
  };
  const empty = { count: async () => 0, evaluateAll: async () => [], isVisible: async () => false,
    first() { return this; } };
  const day = number => ({
    innerText: String(number), className: "",
    getBoundingClientRect: () => ({ width: 25, height: 25 }),
    getAttribute: name => name === "aria-label" ? `December ${number}, 2026` : null,
    contains: () => false,
    click: () => { value = `Dec ${number}, 2026`; }
  });
  const heading = { innerText: "December 2026", getBoundingClientRect: () => ({ width: 120, height: 25 }) };
  const scope = {
    locator: selector => {
      if (selector.startsWith('input:not([type="hidden"])')) return { count: async () => 1, nth: () => field };
      if (selector.startsWith("h1,h2")) return { evaluateAll: async fn => fn(calendarOpen ? [heading] : []) };
      if (selector.startsWith("button,[role='button']")) return { evaluateAll: async (fn, target) => fn(calendarOpen ? [day(10), day(11)] : [], target) };
      return empty;
    },
    getByRole: () => empty, getByText: () => empty,
    waitForTimeout: async () => {},
  };
  try {
    const repaired = await repairInlineScheduleDate(scope, [scope], field, { date: "2026-12-11", time: "13:10" }, "en-US");
    assert.equal(repaired, true);
    assert.equal(value, "Dec 11, 2026");
  } finally {
    global.getComputedStyle = previousStyle;
  }
});

test("Facebook accepts the Reel scheduled confirmation before the list is populated", () => {
  assert.equal(hasReelScheduledConfirmation("Reel scheduled\nYour reel is scheduled to publish after it finishes processing."), true);
  assert.equal(hasReelScheduledConfirmation("Schedule\nSave as draft\nSelect a future date"), false);
});

test("Facebook treats the confirmed Reel modal as success even if the calendar rerenders", () => {
  const confirmation = "Reel scheduled\nYour reel is scheduled to publish on Dec 11, 2026 after it finishes processing.";
  const body = "Scheduling options\nDec 11, 2026\n09 : 11 AM Africa/Casablanca\nActive times\nAdd to playlist";
  const slot = "2026-12-11T09:11:00.000Z";
  assert.equal(confirmedReelScheduleAfterError(confirmation, body, slot, "en-US"), true);
  assert.equal(confirmedReelScheduleAfterError(confirmation, body, "2026-12-10T09:11:00.000Z", "en-US"), false);
  assert.equal(confirmedReelScheduleAfterError(confirmation, body, "2026-12-11T13:10:00.000Z", "en-US"), false);
});

test("Facebook verifies a unique scheduled title and time without clicking its insights row", async () => {
  const slot = "2026-12-09T21:00:00Z";
  let rowClicks = 0;
  const makeRow = text => ({
    isVisible: async () => true,
    innerText: async () => text,
    click: async () => { rowClicks += 1; },
    locator: () => ({ evaluateAll: async () => [] }),
  });
  const rows = [makeRow("Wed Dec 9, 9:00pm Public أنا مغربي"), makeRow("Wed Dec 9, 8:00pm Public أنا مغربي")];
  const page = { locator: () => ({ count: async () => rows.length, nth: index => rows[index] }) };
  const result = await matchScheduledReelWithoutOpeningDetails(page, "أنا مغربي", slot, "en");
  assert.deepEqual(result, { found: true, reelId: null });
  assert.equal(rowClicks, 0);
});

function makePage({ text = "", progress = null, videoReadyState = 0 } = {}) {
  return {
    locator(selector) {
      if (selector === "body") return { innerText: async () => text };
      if (selector === "video") return { evaluateAll: async (fn) => fn(videoReadyState ? [{ readyState: videoReadyState }] : []) };
      return {
        evaluateAll: async (fn) => fn(progress === null ? [] : [{
          value: progress,
          max: 100,
          getAttribute(name) {
            if (name === "aria-valuenow") return String(progress);
            if (name === "aria-valuemax") return "100";
            return null;
          },
          getBoundingClientRect: () => ({ width: 100, height: 10 }),
        }]),
      };
    },
    waitForTimeout: async () => {},
  };
}

test("Facebook upload recognizes a visible 100% progress bar", async () => {
  assert.equal(await reelUploadProgressComplete(makePage({ progress: 100 })), true);
  assert.equal(await reelUploadProgressComplete(makePage({ progress: 99 })), false);
});

test("Browser uploaders reject a schedule less than 30 minutes away before opening a page", async () => {
  const publishAt = new Date(Date.now() + 29 * 60 * 1000).toISOString();
  const youtube = await youtubeUploader.uploadVideo({ videoPath: "unused.mp4", publishAt, accountId: "default" });
  const facebook = await facebookUploader.uploadReel({ videoPath: "unused.mp4", publishAt, accountId: "default" });
  assert.equal(youtube.ok, false);
  assert.equal(facebook.ok, false);
  assert.match(youtube.error, /30 minutes/);
  assert.match(facebook.error, /30 minutes/);
});

test("Facebook schedule checks the selected date field, not the dialog's suggested times", () => {
  const parts = localDateTime("2026-12-09T09:18:00.000Z");
  assert.equal(parts.date, "2026-12-09");
  assert.equal(dialogDateValueMatches("Dec 8, 2026", parts), false);
  assert.equal(dialogDateValueMatches("Dec 9, 2026", parts), true);
  assert.equal(dialogDateValueMatches("2026-12-09", parts), true);
  assert.equal(dialogDateValueMatches("9/12/2026", parts), false);
});

test("Facebook English composer reads MM/DD even when Chrome reports French", () => {
  const locale = facebookComposerDateLocale("Scheduling options\nSelect a future date and time", "fr-FR");
  assert.equal(locale, "en-US");
  assert.equal(dialogDateValueMatches("12/11/2026", { date: "2026-12-11" }, locale), true);
  assert.equal(dialogDateValueMatches("12/10/2026", { date: "2026-12-11" }, locale), false);
});

test("Facebook Scheduled row must show the requested Casablanca date and time", () => {
  const slot = "2026-12-09T21:00:00Z";
  assert.equal(scheduledRowMatchesLocalTime("Wed Dec 9, 9:00pm Public", slot, "en"), true);
  assert.equal(scheduledRowMatchesLocalTime("Wed Dec 9, 8:00pm Public", slot, "en"), false);
  assert.equal(scheduledRowMatchesLocalTime("Thu Dec 10, 9:00pm Public", slot, "en"), false);
});

test("Facebook reads the inline Reel time split across separate lines", () => {
  const visible = "Scheduling options\nSelect a future date and time\nDate picker\nDec 9, 2026\nTime input\n09\n:\n00\nPM\nAfrica/Casablanca\nActive times\nAdd to playlist";
  assert.equal(inlineScheduleTimeFromText(visible), "09:00 PM Africa/Casablanca");
});

test("Facebook waits for stable 100% and enabled footer Next before advancing", async () => {
  const originalNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  try {
    const page = makePage({ text: "Uploading video", progress: 100, videoReadyState: 4 });
    page.waitForTimeout = async (ms) => { now += ms; };
    const nextButton = { isVisible: async () => true, isEnabled: async () => true };
    const result = await waitForReelUploadComplete(page, { pending: new Set([{}]), seen: true }, nextButton, 25000);
    assert.equal(result, true);
    assert.ok(now - 1000 >= 20000, "100% must remain stable for the quiet period");
  } finally {
    Date.now = originalNow;
  }
});

test("Facebook does not advance before upload reaches 100%", async () => {
  const originalNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  try {
    const page = makePage({ text: "Uploading video", progress: 99, videoReadyState: 4 });
    page.waitForTimeout = async (ms) => { now += ms; };
    const nextButton = { isVisible: async () => true, isEnabled: async () => true };
    const result = await waitForReelUploadComplete(page, { pending: new Set([{}]), seen: true }, nextButton, 1500);
    assert.equal(result, false);
  } finally {
    Date.now = originalNow;
  }
});

test("Facebook selects the bottom-right Next instead of a thumbnail carousel Next", async () => {
  function button(name, box, enabled = true) {
    return {
      name,
      isVisible: async () => true,
      isEnabled: async () => enabled,
      boundingBox: async () => box,
    };
  }
  const carouselNext = button("Next", { x: 700, y: 200, width: 40, height: 30 });
  const footerNext = button("Next", { x: 900, y: 550, width: 60, height: 36 });
  const disabledNext = button("Next", { x: 1000, y: 600, width: 50, height: 36 }, false);
  const candidates = [carouselNext, footerNext, disabledNext];
  const scope = {
    getByRole(role, options) {
      const matched = role === "button" ? candidates.filter((candidate) => options.name.test(candidate.name)) : [];
      return {
        count: async () => matched.length,
        nth: (index) => matched[index],
      };
    },
  };

  assert.equal(await findFooterNextButton({}, [scope]), footerNext);
});

test("Facebook selects the footer Schedule instead of the scheduling option", async () => {
  const option = {
    isVisible: async () => true, isEnabled: async () => true,
    boundingBox: async () => ({ x: 650, y: 100, width: 80, height: 30 }),
  };
  const footer = {
    isVisible: async () => true, isEnabled: async () => true,
    boundingBox: async () => ({ x: 1250, y: 550, width: 80, height: 30 }),
  };
  const scope = {
    getByRole: () => ({ count: async () => 2, nth: i => [option, footer][i] }),
  };
  assert.equal(await findFooterScheduleButton([scope]), footer);
});
