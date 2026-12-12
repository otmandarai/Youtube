const path = require("path");
const { config } = require("./config");
const uiLabels = require("./platform-ui-labels");
const managedBrowser = require("./managed-browser");
const { uploadCustomCover, requireThumbnail } = require("./custom-cover-ui");
const { getActiveAccount, hasSavedPlatformSession, hasPlatformAuthCookies } = require("./account-manager");

let loginSessionContext = null;
let loginSessionAccountId = null;

async function openPersistentContext(accountId) {
  return managedBrowser.getContext(accountId);
}

async function gotoStudio(page, url) {
  await page.goto(url, { waitUntil: "commit", timeout: 60000 });
  await page.waitForLoadState("domcontentloaded", { timeout: 12000 }).catch(() => {});
  await page.locator("body").waitFor({ state: "attached", timeout: 12000 }).catch(() => {});
}

async function gotoUploadPage(page) {
  await gotoStudio(page, config.youtubeUploadPageUrl);
}

async function clickFirstVisibleEnabledLocator(page, locator) {
  const total = await locator.count();
  for (let i = 0; i < total; i += 1) {
    const candidate = locator.nth(i);
    const visible = await candidate.isVisible().catch(() => false);
    if (!visible) continue;
    const disabled = await candidate.isDisabled().catch(() => false);
    if (disabled) continue;
    try {
      await candidate.scrollIntoViewIfNeeded({ timeout: 3000 });
      await candidate.click({ timeout: 5000 });
      return true;
    } catch {
      try {
        await candidate.click({ timeout: 5000, force: true });
        return true;
      } catch {
        // continue
      }
    }
  }
  return false;
}

function trackVideoUploadRequests(page) {
  const pending = new Set();
  let seen = false;
  const isUploadRequest = (request) => /upload|rupload/i.test(request.url()) && /^(POST|PUT)$/i.test(request.method());
  page.on("request", (request) => {
    if (!isUploadRequest(request)) return;
    seen = true;
    pending.add(request);
  });
  const finished = (request) => pending.delete(request);
  page.on("requestfinished", finished);
  page.on("requestfailed", finished);
  return { pending, get seen() { return seen; } };
}

async function uploadUiStillActive(page) {
  const text = await page.locator("body").innerText().catch(() => "");
  if (/uploading(?:\s+video)?|upload in progress|transferring|en cours de (?:chargement|téléchargement)|جاري الرفع|جارٍ الرفع|يتم رفع الفيديو/i.test(text)) return true;
  return page.locator('[role="progressbar"], progress').evaluateAll((nodes) => nodes.some((node) => {
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    const current = Number(node.getAttribute("aria-valuenow") ?? node.value);
    const maximum = Number(node.getAttribute("aria-valuemax") ?? node.max ?? 100);
    return !Number.isFinite(current) || !Number.isFinite(maximum) || current < maximum;
  })).catch(() => false);
}

async function waitForYoutubeUploadComplete(page, tracker, timeoutMs = 30 * 60 * 1000) {
  const deadline = Date.now() + timeoutMs;
  let stableSince = null;
  while (Date.now() < deadline) {
    const nextLocators = [
      page.locator("ytcp-button#next-button button:visible"),
      page.getByRole("button", { name: uiLabels.pattern("next") }),
      page.locator(uiLabels.attrSelector("button", "aria-label", "next")),
      page.locator("#done-button:visible"),
    ];
    let nextReady = false;
    for (const locator of nextLocators) {
      for (let i = 0; i < await locator.count().catch(() => 0); i += 1) {
        const button = locator.nth(i);
        if (await button.isVisible().catch(() => false) && await button.isEnabled().catch(() => false)) {
          nextReady = true;
          break;
        }
      }
      if (nextReady) break;
    }
    const uploadFormReady = await page.locator("#title-textarea:visible, ytcp-video-upload-progress:visible, ytcp-video-preview:visible, #done-button:visible").count().catch(() => 0) > 0;
    const uploadFinishedBadge = await page.getByRole("img", {
      name: /mise en ligne terminée|upload (?:complete|completed|finished)|تم.*رفع/i
    }).first().isVisible().catch(() => false);
    const isBusy = await uploadUiStillActive(page);
    const ready = nextReady && uploadFormReady && (uploadFinishedBadge || (!isBusy && tracker.pending.size === 0));
    if (ready) {
      if (stableSince === null) stableSince = Date.now();
      const quietPeriod = tracker.seen ? 20000 : 30000;
      if (Date.now() - stableSince >= quietPeriod) return true;
    } else {
      stableSince = null;
    }
    await page.waitForTimeout(500);
  }
  return false;
}

async function openUploadDialog(page) {
  async function recoverFromInvalidUploadPage() {
    const bodyText = (await page.locator("body").innerText().catch(() => "")) || "";
    const onBrokenUploadPage =
      /studio\.youtube\.com\/videos\/upload/.test(page.url()) &&
      uiLabels.pattern("error").test(bodyText);
    if (!onBrokenUploadPage) return;

    await page.goto("https://studio.youtube.com", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1200);
  }

  await recoverFromInvalidUploadPage();

  const uiScopes = () => [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];
  const fileInputs = () => uiScopes().map((scope) => scope.locator('input[type="file"]'));
  const hasFileInput = async () => {
    for (const input of fileInputs()) if (await input.count()) return true;
    return false;
  };
  const waitForFileInput = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (const input of fileInputs()) if (await input.count()) return input.first();
      await page.waitForTimeout(500);
    }
    return null;
  };
  if (await hasFileInput()) return true;

  // Studio's standard upload route opens the native upload dialog directly
  // and avoids relying on the localized Create menu label.
  const channelId = page.url().match(/\/channel\/([^/?]+)/)?.[1];
  if (channelId) {
    try {
      await page.goto(`https://studio.youtube.com/channel/${encodeURIComponent(channelId)}/videos/upload`, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });
      if (await waitForFileInput(15000)) return true;
    } catch {
      // Fall back to the official Studio Create menu if this Studio layout
      // does not expose the direct route.
    }
  }

  const createButtons = uiScopes().flatMap((scope) => [
    // Studio's visible top-bar Create button and its French rendering.
    scope.locator("ytcp-button.ytcpAppHeaderCreateIcon, ytcp-button#upload-button, ytcp-icon-button#upload-icon, ytcp-icon-button#upload-button"),
    scope.locator("ytcp-button.ytcpAppHeaderCreateIcon button"),
    scope.locator("ytcp-button#upload-button button, ytcp-icon-button#upload-icon, ytcp-icon-button#upload-button"),
    scope.locator(uiLabels.attrSelector("ytcp-button.ytcpAppHeaderCreateIcon button", "aria-label", "youtubeCreate")),
    scope.getByRole("button", { name: uiLabels.pattern("youtubeCreate") }),
    scope.getByText(/create|créer|creer|erstellen/i),
    scope.locator("ytcp-button, button").filter({ hasText: /create|créer|creer|erstellen/i }),
    scope.locator(uiLabels.attrSelector("button", "aria-label", "youtubeCreate")),
  ]);

  const uploadTargets = uiScopes().flatMap((scope) => [
    scope.locator('a[href*="/channel/"][href*="/videos/upload"]'),
    scope.getByRole("menuitem", { name: uiLabels.pattern("youtubeUploadVideo") }),
    scope.getByRole("button", { name: uiLabels.pattern("youtubeUploadVideo") }),
    scope.locator(uiLabels.attrSelector("ytcp-icon-button", "aria-label", "youtubeUploadVideo")),
    scope.locator(uiLabels.attrSelector("ytcp-button button", "aria-label", "youtubeUploadVideo")),
    scope.locator("ytcp-menu-service-item, tp-yt-paper-item, [role='menuitem'], a, button").filter({ hasText: uiLabels.pattern("youtubeUploadVideo") }),
    scope.locator('a[href*="/videos/upload"]'),
  ]);

  for (const btn of createButtons) {
    const clicked = await clickFirstVisibleEnabledLocator(page, btn);
    if (!clicked) continue;
    const menuDeadline = Date.now() + 15000;
    while (Date.now() < menuDeadline) {
      if (await hasFileInput()) return true;
      for (const target of uploadTargets) {
        const picked = await clickFirstVisibleEnabledLocator(page, target);
        if (!picked) continue;
        try {
          if (await waitForFileInput(15000)) return true;
        } catch {
          if (/\/videos\/upload/.test(page.url())) return true;
        }
      }
      await page.waitForTimeout(500);
    }
  }

  // Fallback: use explicit channel upload link if available.
  for (const scope of uiScopes()) {
    const directUploadLink = scope.locator('a[href*="/channel/"][href*="/videos/upload"]').first();
    if ((await directUploadLink.count()) > 0) {
      await clickFirstVisibleEnabledLocator(page, directUploadLink);
      if (await waitForFileInput(15000)) return true;
      if (/\/videos\/upload/.test(page.url())) return true;
    }
  }

  return await hasFileInput();
}

async function setVideoFile(page, videoPath) {
  const uiScopes = () => [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];
  const dialogOpened = await openUploadDialog(page);

  const tryViaFileChooser = async () => {
    const triggers = uiScopes().flatMap((scope) => [
      scope.getByRole("button", {
        name: uiLabels.pattern("youtubeUploadVideo", "youtubeSelectFiles"),
      }),
      scope.locator(uiLabels.attrSelector("button", "aria-label", "youtubeUploadVideo")),
      scope.locator(uiLabels.attrSelector("button", "aria-label", "youtubeSelectFiles")),
      scope.locator("ytcp-upload-video-button button, ytcp-button#upload-button, ytcp-button#upload-button button, ytcp-icon-button#upload-icon, ytcp-icon-button#upload-button"),
      scope.locator(uiLabels.attrSelector("ytcp-icon-button", "aria-label", "youtubeUploadVideo")),
      scope.locator('a[test-id="upload-icon-url"], a[href*="/videos/upload"]'),
      scope.locator("button, [role='button']").filter({
        hasText: uiLabels.pattern("youtubeUploadVideo", "youtubeSelectFiles"),
      }),
    ]);

    for (const trigger of triggers) {
      const chooserPromise = page
        .waitForEvent("filechooser", { timeout: 2500 })
        .catch(() => null);
      const clicked = await clickFirstVisibleEnabledLocator(page, trigger);
      if (!clicked) continue;
      const chooser = await chooserPromise;
      if (chooser) {
        await chooser.setFiles(videoPath);
        return true;
      }
    }
    return false;
  };

  if (await tryViaFileChooser()) {
    return;
  }

  let fileInput = null;
  for (const scope of uiScopes()) {
    const candidate = scope.locator('input[type="file"]').first();
    if (await candidate.count()) { fileInput = candidate; break; }
  }
  if (fileInput) {
    await fileInput.setInputFiles(videoPath);
    return;
  }

  await page.waitForTimeout(1200);
  if (await tryViaFileChooser()) {
    return;
  }

  for (const scope of uiScopes()) {
    const candidate = scope.locator('input[type="file"]').first();
    if (await candidate.count()) { fileInput = candidate; break; }
  }
  try {
    if (!fileInput) throw new Error("No file input found");
    await fileInput.waitFor({ state: "attached", timeout: 10000 });
    await fileInput.setInputFiles(videoPath);
    return;
  } catch {
    const uploadUrl = page.url();
    const controls = await Promise.all(uiScopes().map(async (scope) => {
      const labels = await scope.locator('button,[role="button"],a,[role="menuitem"],ytcp-button,ytcp-icon-button,tp-yt-paper-button,ytcp-menu-service-item').evaluateAll((nodes) =>
        nodes.filter((node) => { const rect = node.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; })
          .map((node) => (node.innerText || node.getAttribute("aria-label") || "").trim()).filter(Boolean).slice(-20)
      ).catch(() => []);
      return `${scope.url?.() || "frame"}: ${labels.join(" | ") || "no controls"}`;
    }));
    throw new Error(
      `Could not open YouTube file picker. Dialog opened: ${dialogOpened}; current URL: ${uploadUrl}; visible controls: ${controls.join(" || ")}`
    );
  }
}

async function setTitleAndDescription(page, title, description, fileNameStem) {
  const titleText = String(title || fileNameStem || "").trim().slice(0, 100);
  const descriptionText = String(description || config.defaultCaption || "").trim();
  const uiScopes = [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];
  const normalizeText = (value) => String(value || "").normalize("NFC").replace(/[\u200e\u200f]/g, "").replace(/\s+/g, " ").trim();

  async function setAndVerify(candidates, expected, fieldName) {
    for (const candidate of candidates) {
      if (!await candidate.count().catch(() => 0)) continue;
      const field = candidate.first();
      if (!await field.isVisible().catch(() => false)) continue;
      try {
        await field.fill(expected, { timeout: 8000 });
      } catch {
        try {
          await field.click({ timeout: 5000 });
          await page.keyboard.press("Control+A");
          await page.keyboard.press("Backspace");
          if (expected) await page.keyboard.type(expected, { delay: 5 });
        } catch {
          continue;
        }
      }
      await field.evaluate((el) => {
        el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
        el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      }).catch(() => {});
      await page.waitForTimeout(250);
      let actual = await field.evaluate((el) => {
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return el.value;
        return el.innerText || el.textContent || "";
      }).catch(() => "");
      if (normalizeText(actual) === normalizeText(expected)) return true;

      try {
        await field.click({ timeout: 5000 });
        await page.keyboard.press("Control+A");
        await page.keyboard.press("Backspace");
        if (expected) await page.keyboard.type(expected, { delay: 5 });
        await field.evaluate((el) => {
          el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
          el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        });
        await page.waitForTimeout(500);
        actual = await field.evaluate((el) => {
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return el.value;
          return el.innerText || el.textContent || "";
        }).catch(() => "");
        if (normalizeText(actual) === normalizeText(expected)) return true;
      } catch {}
      throw new Error("YouTube Studio did not retain the requested " + fieldName + "; refusing to continue to scheduling.");
    }
    return false;
  }

  const titleCandidates = uiScopes.flatMap((scope) => [
    scope.locator('#title-textarea #textbox[contenteditable="true"]'),
    scope.locator('#title-textarea [role="textbox"][contenteditable="true"]'),
    scope.locator(uiLabels.attrSelector("textarea", "aria-label", "youtubeTitleAttribute")),
    scope.locator('#title-textarea textarea'),
  ]);
  const descriptionCandidates = uiScopes.flatMap((scope) => [
    scope.locator('#description-textarea #textbox[contenteditable="true"]'),
    scope.locator('#description-textarea [role="textbox"][contenteditable="true"]'),
    scope.locator(uiLabels.attrSelector("textarea", "aria-label", "youtubeDescriptionAttribute")),
    scope.locator('#description-textarea textarea'),
  ]);

  if (!await setAndVerify(titleCandidates, titleText, "title")) {
    throw new Error("Could not find YouTube title field in upload wizard.");
  }
  if (!await setAndVerify(descriptionCandidates, descriptionText, "description")) {
    throw new Error("Could not find YouTube description field in upload wizard.");
  }
}

async function markNotMadeForKids(page) {
  const selectors = [
    page.locator('tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]'),
    page.locator('[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]'),
    page.getByRole("radio", { name: uiLabels.pattern("youtubeNotMadeForKids") }),
    page.locator('[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"], tp-yt-paper-radio-button').filter({
      hasText: uiLabels.pattern("youtubeNotMadeForKids"),
    }),
  ];
  for (const selector of selectors) {
    const clicked = await clickFirstVisibleEnabledLocator(page, selector);
    if (!clicked) continue;
    const chosen = page.locator('tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]');
    const checked = await chosen
      .first()
      .getAttribute("aria-checked")
      .catch(() => null);
    if (checked === "true") {
      return;
    }
  }

  throw new Error('Could not select "not made for kids" option.');
}

async function setNotAgeRestricted(page) {
  const desired = page.locator('tp-yt-paper-radio-button[name="VIDEO_AGE_RESTRICTION_NONE"]');
  const isSelected = async () =>
    (await desired.first().getAttribute("aria-checked").catch(() => null)) === "true";

  if (await isSelected()) {
    return;
  }

  const expandButton = page.locator('button[aria-controls="age-restriction"]').first();
  if ((await desired.count()) === 0 || !(await desired.first().isVisible().catch(() => false))) {
    const canExpand = (await expandButton.count()) > 0;
    if (canExpand) {
      await clickFirstVisibleEnabledLocator(page, expandButton);
      await page.waitForTimeout(500);
    }
  }

  const clicked = await clickFirstVisibleEnabledLocator(
    page,
    page.locator(
      'tp-yt-paper-radio-button[name="VIDEO_AGE_RESTRICTION_NONE"], [name="VIDEO_AGE_RESTRICTION_NONE"]'
    )
  );
  if (!clicked || !(await isSelected())) {
    throw new Error('Could not select "not age restricted" option.');
  }
}

async function clickNext(page, timeoutMs = 20 * 60 * 1000) {
  const nextLocators = [
    page.locator("ytcp-button#next-button button:visible"),
    page.getByRole("button", { name: uiLabels.pattern("next") }),
    page.locator(uiLabels.attrSelector("button", "aria-label", "next")),
  ];

  const uploadReadyDeadline = Date.now() + timeoutMs;
  for (let i = 0; i < 6; i += 1) {
    // Studio can render the final action as a custom ytcp-button without a
    // nested native button. The visible Schedule panel is the reliable signal
    // that the wizard has reached Visibility; do not keep waiting for Next.
    const visibilityStep = page.locator("#second-container:visible").last();
    const doneBtn = page.locator("#done-button:visible").last();
    if (await visibilityStep.isVisible().catch(() => false) ||
        await doneBtn.isVisible().catch(() => false)) {
      return;
    }

    let clicked = false;
    while (!clicked && Date.now() < uploadReadyDeadline) {
      for (const locator of nextLocators) {
        clicked = await clickFirstVisibleEnabledLocator(page, locator);
        if (clicked) break;
      }
      if (!clicked) await page.waitForTimeout(1000);
    }
    if (!clicked) {
      throw new Error(`YouTube Studio did not enable the next upload step within ${Math.ceil(timeoutMs / 60000)} minutes. Check the video in Studio before retrying; no schedule or publish action was taken.`);
    }
    await page.waitForTimeout(1200);
  }
}

async function setVisibilityAndPublish(page) {
  throw new Error("Immediate YouTube publishing is disabled. Use a future Schedule in YouTube Studio.");
  const visibilityOptions = [
    page.getByRole("radio", { name: uiLabels.pattern("youtubePublic") }),
    page.locator('tp-yt-paper-radio-button').filter({ hasText: uiLabels.pattern("youtubePublic") }),
  ];
  for (const option of visibilityOptions) {
    const clicked = await clickFirstVisibleEnabledLocator(page, option);
    if (clicked) break;
  }

  const publishButtons = [
    page.locator("ytcp-button#done-button button"),
    page.getByRole("button", { name: uiLabels.pattern("youtubePublish") }),
    page.getByRole("button", { name: uiLabels.pattern("youtubeSave") }),
    page.locator("ytcp-button#done-button button"),
    page.locator("button").filter({ hasText: uiLabels.pattern("youtubePublish", "youtubeSave") }),
  ];
  for (const btn of publishButtons) {
    const disabled = await btn.first().isDisabled().catch(() => false);
    if (disabled) continue;
    const clicked = await clickFirstVisibleEnabledLocator(page, btn);
    if (clicked) return true;
  }
  return false;
}

async function waitForPublishConfirmation(page) {
  for (let i = 0; i < 40; i += 1) {
    const bodyText = await page.locator("body").innerText().catch(() => "");
    if (uiLabels.pattern("youtubePublished").test(bodyText)) {
      return { ok: true };
    }
    if (uiLabels.pattern("error").test(bodyText)) {
      return { ok: false, reason: "YouTube reported an error while publishing." };
    }
    await page.waitForTimeout(1500);
  }
  return { ok: false, reason: "No reliable YouTube publish confirmation within timeout." };
}

async function startLoginSession() {
  const activeAccount = await getActiveAccount();
  const result = await managedBrowser.openPlatform("youtube", "https://studio.youtube.com", activeAccount.id);
  const context = await openPersistentContext(activeAccount.id);
  loginSessionContext = context;
  loginSessionAccountId = activeAccount.id;
  return result;
}

async function getLoginSessionStatus({ accountId } = {}) {
  const activeAccount = await getActiveAccount();
  const targetAccountId = accountId || activeAccount.id;
  const status = await managedBrowser.getPlatformStatus("youtube", targetAccountId);
  let saved = await hasSavedPlatformSession("youtube", targetAccountId, await managedBrowser.getProfileDir(targetAccountId));
  if (!saved && status.context) {
    const cookies = await status.context.cookies(["https://studio.youtube.com", "https://accounts.google.com"]).catch(() => []);
    saved = hasPlatformAuthCookies("youtube", cookies);
  }
  return {
    open: status.open,
    saved,
  };
}

async function closeLoginSession() {
  const result = await managedBrowser.closePlatform("youtube");
  loginSessionContext = null;
  loginSessionAccountId = null;
  return result;
}

function scheduleDateParts(iso, offsetMinutes) {
  const shifted = new Date(new Date(iso).getTime() + offsetMinutes * 60000);
  return { date: shifted.toISOString().slice(0, 10), time: shifted.toISOString().slice(11, 16), shifted };
}

async function selectCasablancaTimezone(page) {
  const timezoneButton = page.locator("#timezone-select-trigger button, #timezone-select-trigger, #timezone-select-button button, #timezone-select-button").first();
  if (!await timezoneButton.count() || !await timezoneButton.isVisible().catch(() => false)) {
    throw new Error("YouTube Studio did not expose its schedule timezone selector; the requested instant cannot be verified.");
  }

  await timezoneButton.click({ timeout: 5000 });

  const options = [
    page.getByRole("option", { name: /casablanca/i }),
    page.getByRole("menuitem", { name: /casablanca/i }),
    page.locator("tp-yt-paper-item, [role='option'], [role='menuitem'], [role='listitem']").filter({ hasText: /casablanca/i }),
  ];
  let selectedOffsetMinutes = null;
  const deadline = Date.now() + 10000;
  while (selectedOffsetMinutes === null && Date.now() < deadline) {
    for (const option of options) {
      for (let index = 0; index < await option.count(); index += 1) {
        const candidate = option.nth(index);
        if (!await candidate.isVisible().catch(() => false)) continue;
        const label = await candidate.innerText().catch(() => "");
        const offset = label.match(/\((?:UTC|GMT)\s*([+\-\u2212])(\d{2}):?(\d{2})\)/i);
        if (!offset) continue;
        if (await clickFirstVisibleEnabledLocator(page, candidate)) {
          const sign = offset[1] === "+" ? 1 : -1;
          selectedOffsetMinutes = sign * (Number(offset[2]) * 60 + Number(offset[3]));
          break;
        }
      }
      if (selectedOffsetMinutes !== null) break;
    }
    if (selectedOffsetMinutes === null) await page.waitForTimeout(250);
  }

  if (selectedOffsetMinutes === null) {
    throw new Error("YouTube Studio did not accept the Casablanca timezone; refusing to schedule with an ambiguous local timezone.");
  }
  await page.waitForTimeout(500);
  const selectedTimezone = await timezoneButton.innerText().catch(() => "");
  if (!/casablanca/i.test(selectedTimezone)) {
    throw new Error("YouTube Studio did not retain the Casablanca timezone selection.");
  }
  return selectedOffsetMinutes;
}

async function acknowledgePendingChecksDialog(page) {
  // Studio may interrupt the final Schedule click while its content checks
  // are still running. This is an informational warning, not a request to
  // publish immediately. Only acknowledge this specific warning.
  const warning = page.getByText(
    /votre contenu est toujours en cours de vérification|your content is still being checked|your video is still being checked|المحتوى.*(?:التحقق|المراجعة)/i
  ).last();
  await warning.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  if (!await warning.isVisible().catch(() => false)) return false;

  const dialog = warning.locator("xpath=ancestor::*[@role='dialog' or self::ytcp-dialog or self::ytcp-confirmation-dialog][1]");
  const okName = /^(?:OK|D’accord|D'accord|حسنًا|حسنا)$/i;
  let okButton = dialog.getByRole("button", { name: okName }).first();
  if (!await okButton.isVisible().catch(() => false)) {
    // Some Studio variants render the warning outside an accessible dialog.
    // The warning must already be visible and there must be exactly one OK.
    const visibleOk = page.getByRole("button", { name: okName });
    const matches = [];
    for (let index = 0; index < await visibleOk.count(); index += 1) {
      const candidate = visibleOk.nth(index);
      if (await candidate.isVisible().catch(() => false)) matches.push(candidate);
    }
    if (matches.length === 1) okButton = matches[0];
  }
  if (!await okButton.isVisible().catch(() => false) || !await okButton.isEnabled().catch(() => false)) {
    throw new Error("YouTube showed the pending-checks warning, but its OK button was not available; schedule confirmation remains unverified.");
  }
  await okButton.click({ timeout: 5000 });
  await warning.waitFor({ state: "hidden", timeout: 5000 });
  return true;
}

async function setScheduledVisibility(page, publishAt, { existingEditor = false } = {}) {
  const scheduleLabel = /schedule|later|zeitplan|planen|programmer|planifier|جدولة/i;
  const scheduleRadio = page.getByRole("radio", { name: scheduleLabel });
  const scheduleText = page.locator("tp-yt-paper-radio-button, [role=radio]").filter({ hasText: scheduleLabel });
  let scheduleSelected = (await page.locator("#datepicker-trigger:visible").count()) > 0 ||
    await clickFirstVisibleEnabledLocator(page, scheduleRadio) ||
    await clickFirstVisibleEnabledLocator(page, scheduleText);
  if (!scheduleSelected && !(await page.locator("#second-container").count())) {
    // Older Studio dialogs render Schedule as a standalone radio/text option.
    scheduleSelected = await clickFirstVisibleEnabledLocator(page, page.getByText(/^programmer$/i));
  }
  if (!scheduleSelected && !(await page.locator("#second-container").count())) {
    throw new Error("YouTube Studio did not show its Schedule option; refusing to publish immediately.");
  }
  // Newer Studio upload dialogs keep the scheduling controls inside a
  // collapsed second container. Selecting the Schedule option alone leaves
  // the video in Draft unless that panel is expanded and its date/time saved.
  const dateTrigger = page.locator("#datepicker-trigger:visible").last();
  const expandSchedule = page.locator("#second-container-expand-button:visible").last();
  if (await expandSchedule.count() && await expandSchedule.isVisible().catch(() => false) &&
      !await dateTrigger.isVisible().catch(() => false)) {
    await expandSchedule.click({ timeout: 5000 });
  }
  if (!await dateTrigger.isVisible().catch(() => false)) {
    await dateTrigger.waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
  }
  const pageLocale = await managedBrowser.detectPageLocale(page);
  const timezoneOffsetMinutes = await selectCasablancaTimezone(page);
  const { date, time, shifted: target } = scheduleDateParts(publishAt, timezoneOffsetMinutes);
  const targetDay = String(Number(date.slice(-2)));
  const targetYear = date.slice(0, 4);
  const normalize = value => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const localeCandidates = [...new Set([pageLocale, "fr-FR", "en-US", "en-GB", "de-DE", "ar-MA"].filter(Boolean))];
  const monthNames = localeCandidates.flatMap(locale => [
    new Intl.DateTimeFormat(locale, { timeZone: "UTC", month: "long" }).format(target),
    new Intl.DateTimeFormat(locale, { timeZone: "UTC", month: "short" }).format(target),
  ]).map(normalize);
  const matchesTargetDate = label => {
    const words = normalize(label).split(/\s+/);
    return words.includes(targetDay) && words.includes(targetYear) &&
      monthNames.some(name => name && name.split(/\s+/).every(word => words.includes(word)));
  };
  const matchesTargetMonthYear = label => {
    const words = normalize(label).split(/\s+/);
    return words.includes(targetYear) &&
      monthNames.some(name => name && name.split(/\s+/).every(word => words.includes(word)));
  };
  if (!(await dateTrigger.count()) || !await dateTrigger.isVisible().catch(() => false)) {
    throw new Error("YouTube Studio schedule panel did not expand to show its date picker; refusing immediate publication.");
  }
  const initialDateLabel = await dateTrigger.innerText().catch(() => "");
  if (!matchesTargetDate(initialDateLabel) && matchesTargetMonthYear(initialDateLabel)) {
    // Studio renders several scrollable months at once. Select the day only
    // inside the month whose heading matches the requested month and year.
    await dateTrigger.click({ timeout: 5000 });
    const months = page.locator("ytcp-scrollable-calendar .calendar-month:visible");
    const days = [];
    for (let monthIndex = 0; monthIndex < await months.count(); monthIndex += 1) {
      const month = months.nth(monthIndex);
      const heading = (await month.innerText().catch(() => "")).split(/\r?\n/)[0];
      if (!matchesTargetMonthYear(heading)) continue;
      const candidates = month.locator(".calendar-day:visible");
      for (let dayIndex = 0; dayIndex < await candidates.count(); dayIndex += 1) {
        const candidate = candidates.nth(dayIndex);
        if ((await candidate.innerText().catch(() => "")).trim() !== targetDay) continue;
        const classes = await candidate.getAttribute("class").catch(() => "");
        if (/disabled|outside-month|other-month/i.test(classes)) continue;
        days.push(candidate);
      }
    }
    if (days.length !== 1) {
      throw new Error(`YouTube calendar did not show one enabled day ${targetDay} in ${date.slice(0, 7)}.`);
    }
    await days[0].click({ timeout: 5000 });
    const dayDeadline = Date.now() + 3000;
    while (!matchesTargetDate(await dateTrigger.innerText().catch(() => "")) && Date.now() < dayDeadline) {
      await page.waitForTimeout(200);
    }
    if (!matchesTargetDate(await dateTrigger.innerText().catch(() => "")))
      throw new Error("YouTube Studio did not confirm the requested day in the selected month and year.");
  }

  if (!matchesTargetDate(await dateTrigger.innerText().catch(() => "")) &&
      !matchesTargetMonthYear(initialDateLabel)) {
    const [year, month, day] = date.split("-");
    const localizedDateFormats = [...new Set(localeCandidates.flatMap((locale) => [
      { day: "numeric", month: "short", year: "numeric" },
      { day: "numeric", month: "long", year: "numeric" },
      { day: "2-digit", month: "2-digit", year: "numeric" },
    ].map((opts) => new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...opts }).format(target))))];
    const dateFormats = [...localizedDateFormats, day + "." + month + "." + year, day + "/" + month + "/" + year, date];
    let dateAccepted = false;
    for (const dateFormat of dateFormats) {
      const findDateInput = async () => {
        const dateInputs = page.locator("input:visible:not([type='hidden'])");
        for (let index = 0; index < await dateInputs.count(); index += 1) {
          const candidate = dateInputs.nth(index);
          const value = await candidate.inputValue().catch(() => "");
          const label = `${await candidate.getAttribute("aria-label").catch(() => "")} ${await candidate.getAttribute("placeholder").catch(() => "")}`;
          const dateLike = /\d{1,2}[./ -]\d{1,2}[./ -]\d{2,4}|\d{4}-\d{2}-\d{2}|\d{1,2}\s+[\p{L}.]+\s+\d{4}|[\p{L}.]+\s+\d{1,2},?\s+\d{4}/iu.test(value) || /date|day|jour|fecha|تاريخ/i.test(label);
          if (dateLike && await candidate.isEnabled().catch(() => false)) return candidate;
        }
        return null;
      };
      let dateInput = await findDateInput();
      if (!dateInput) {
        await dateTrigger.click({ timeout: 5000 }).catch(() => {});
        dateInput = await findDateInput();
      }
      try {
        if (!dateInput) throw new Error("No visible schedule date input");
        await dateInput.fill(dateFormat);
        await dateInput.press("Enter");
        await page.waitForTimeout(300);
      } catch {
        // Keep the upload wizard open if the picker does not expose an input.
        // Escape can dismiss the entire wizard and save the completed upload as Draft.
        break;
      }
      if (matchesTargetDate(await dateTrigger.innerText().catch(() => ""))) {
        dateAccepted = true;
        break;
      }
      // Do not dismiss the picker here; Studio can interpret Escape as closing
      // the full upload wizard, which persists the video as an unscheduled Draft.
    }
    if (!dateAccepted) throw new Error("YouTube Studio did not accept the requested date; refusing immediate publication.");
  }

  const [hour24, minute] = time.split(":").map(Number);
  const period = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 || 12;
  const studioTime = `${hour12}:${String(minute).padStart(2, "0")} ${period}`;
  const toCanonical24h = value => {
    const match = String(value || "").trim().match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
    if (!match) return null;
    let h = Number(match[1]);
    if (match[3]) {
      h = (h % 12) + (/pm/i.test(match[3]) ? 12 : 0);
    }
    return `${String(h).padStart(2, "0")}:${match[2]}`;
  };
  const timeTrigger = page.locator("#time-of-day-trigger:visible").last();
  let chosen = false;
  if (await timeTrigger.count() && await timeTrigger.isVisible().catch(() => false)) {
    await timeTrigger.click({ timeout: 5000 });
    const timeOptions = page.locator("ytcp-time-of-day-picker tp-yt-paper-item, ytcp-time-of-day-picker [role='option'], [role='option'], [role='listitem']");
    const timeDeadline = Date.now() + 10000;
    while (!chosen && Date.now() < timeDeadline) {
      for (let index = 0; index < await timeOptions.count(); index += 1) {
        const option = timeOptions.nth(index);
        if (toCanonical24h(await option.innerText().catch(() => "")) !== time ||
            !await option.isVisible().catch(() => false)) continue;
        await option.click({ timeout: 5000 });
        chosen = true;
        break;
      }
      if (!chosen) await page.waitForTimeout(250);
    }
  }
  if (!chosen) {
    // Do not press Escape: on current Studio it can close the full upload
    // wizard, saving the uploaded video as a Draft before schedule time is set.
    const timeInputCandidates = [
      page.locator("ytcp-visibility-scheduler #time-of-day-container #textbox input"),
      page.locator("ytcp-time-of-day-picker #textbox input"),
      page.locator("ytcp-time-of-day-picker input:not([type='hidden'])"),
      page.locator("ytcp-uploads-dialog ytcp-datetime-picker input[type='time']"),
      page.locator("ytcp-time-of-day-picker input:not([type='hidden']), ytcp-time-of-day-picker [role='textbox']"),
      page.locator("ytcp-uploads-dialog .scheduled-info-container input[type='time']"),
      page.locator("ytcp-uploads-dialog ytcp-visibility-scheduler input[type='time']"),
    ];
    let timeInput = null;
    for (const candidates of timeInputCandidates) {
      for (let index = 0; index < await candidates.count(); index += 1) {
        const candidate = candidates.nth(index);
        if (!await candidate.isVisible().catch(() => false) || !await candidate.isEnabled().catch(() => false)) continue;
        const type = String(await candidate.getAttribute("type").catch(() => "") || "").toLowerCase();
        const label = `${await candidate.getAttribute("aria-label").catch(() => "")} ${await candidate.getAttribute("placeholder").catch(() => "")}`.toLowerCase();
        if (type === "date" || /date|day|jour|fecha|تاريخ/.test(label)) continue;
        const inTimePicker = await candidate.evaluate((element) => Boolean(element.closest(
          "ytcp-time-of-day-picker, ytcp-datetime-picker, ytcp-visibility-scheduler, .scheduled-info-container"
        ))).catch(() => false);
        const value = await candidate.inputValue().catch(() => "");
        if (type === "time" || (/time|heure|hora|وقت|ساعة/.test(label) && inTimePicker) ||
            inTimePicker || /^\d{1,2}:\d{2}\s*(?:AM|PM)?$/i.test(value.trim())) {
          timeInput = candidate;
          break;
        }
      }
      if (timeInput) break;
    }
    if (!timeInput) throw new Error("YouTube Studio did not expose its schedule time field; refusing immediate publication.");
    const inputType = String(await timeInput.getAttribute("type").catch(() => "") || "").toLowerCase();
    const initialTime = await timeInput.inputValue().catch(() => "");
    const uses24HourClock = inputType === "time" || /^([01]?\d|2[0-3]):[0-5]\d$/.test(initialTime.trim());
    await timeInput.fill(uses24HourClock ? time : studioTime);
    await timeInput.press("Tab").catch(() => {});
    const actualTime = await timeInput.inputValue().catch(() => "");
    const currentLooks24Hour = /^([01]?\d|2[0-3]):[0-5]\d$/.test(actualTime.trim());
    const accepted = uses24HourClock || currentLooks24Hour
      ? actualTime.slice(0, 5) === time
      : toCanonical24h(actualTime) === time;
    if (!accepted) throw new Error("YouTube Studio did not accept the requested schedule time; refusing immediate publication.");
  }
  // Studio may display text typed into a time box while its internal schedule
  // still contains the default date and time. Check the actual bound model.
  const scheduler = page.locator("ytcp-visibility-scheduler:visible").last();
  const expectedSeconds = hour24 * 3600 + minute * 60;
  const [expectedYear, expectedMonth, expectedDay] = date.split("-").map(Number);
  let modelAccepted = false;
  const modelDeadline = Date.now() + 3000;
  while (!modelAccepted && Date.now() < modelDeadline) {
    const rawModel = await scheduler.getAttribute("model").catch(() => null);
    let model = null;
    try { model = JSON.parse(rawModel); } catch { /* wait for Studio's model */ }
    modelAccepted = model?.date?.year === expectedYear &&
      model?.date?.month === expectedMonth - 1 && model?.date?.day === expectedDay &&
      model?.selectedTimeOfDayValue === expectedSeconds &&
      Number(model?.selectedTimezoneIndex) > 0;
    if (!modelAccepted) await page.waitForTimeout(250);
  }
  if (!modelAccepted) {
    throw new Error(`YouTube Studio did not commit ${date} ${time} in the selected timezone; refusing to save the default schedule.`);
  }
  if (existingEditor) {
    const okButton = page.getByRole("button", { name: /^OK$/i });
    if (!await clickFirstVisibleEnabledLocator(page, okButton)) {
      throw new Error("YouTube Studio did not expose the visibility editor's OK button.");
    }
    const saveButton = page.getByRole("button", { name: /^(?:Save|Enregistrer|Speichern|حفظ)$/i });
    let saved = false;
    const saveDeadline = Date.now() + 10000;
    while (!saved && Date.now() < saveDeadline) {
      saved = await clickFirstVisibleEnabledLocator(page, saveButton);
      if (!saved) await page.waitForTimeout(250);
    }
    if (!saved) {
      throw new Error("YouTube Studio did not save the edited schedule.");
    }
    return;
  }
  const scheduleButtonName = uiLabels.pattern("youtubeSchedule");
  const scheduleButtons = [
    page.locator("ytcp-button#done-button button"),
    page.getByRole("button", { name: scheduleButtonName }),
    page.locator("ytcp-button#done-button"),
  ];
  let scheduleButton = null;
  const deadline = Date.now() + 20000;
  while (!scheduleButton && Date.now() < deadline) {
    for (const candidate of scheduleButtons) {
      for (let i = 0; i < await candidate.count().catch(() => 0); i += 1) {
        const button = candidate.nth(i);
        if (!await button.isVisible().catch(() => false) || !await button.isEnabled().catch(() => false)) continue;
        const label = `${await button.getAttribute("aria-label").catch(() => "")} ${await button.innerText().catch(() => "")}`;
        if (!scheduleButtonName.test(label)) continue;
        scheduleButton = button;
        break;
      }
      if (scheduleButton) break;
    }
    if (!scheduleButton) await page.waitForTimeout(500);
  }
  if (!scheduleButton) throw new Error("YouTube Studio did not expose an enabled final Schedule button; the video may remain a draft, so no further step was taken.");
  await page.screenshot({ path: path.resolve(config.projectRoot, "last-youtube-schedule-before.png"), fullPage: true }).catch(() => {});
  await scheduleButton.click({ timeout: 5000 });
  await page.screenshot({ path: path.resolve(config.projectRoot, "last-youtube-schedule-after.png"), fullPage: true }).catch(() => {});
  await acknowledgePendingChecksDialog(page);

  // Wait 80 seconds after clicking Schedule before the next stage.
  // Keep the upload page open during this waiting period.
  await page.waitForTimeout(80000);
  return;}

function getStudioVideoId(page) {
  try {
    const url = new URL(page.url());
    return url.searchParams.get("videoId") || url.pathname.match(/\/video\/([^/]+)/)?.[1] || null;
  } catch {
    return null;
  }
}

function safeVideoId(value) {
  return String(value || "").replace(/[^a-zA-Z0-9_-]/g, "");
}

async function findStudioVideoRow(page, videoId) {
  const id = safeVideoId(videoId);
  if (!id) return null;
  const link = page.locator(`a[href*="${id}"]`).first();
  if (!await link.count().catch(() => 0)) return null;
  const videoRow = link.locator("xpath=ancestor::ytcp-video-row[1]");
  if (await videoRow.count().catch(() => 0)) return videoRow;
  const accessibleRow = link.locator("xpath=ancestor::*[@role='row'][1]");
  if (await accessibleRow.count().catch(() => 0)) return accessibleRow;
  return link;
}

function normalizeStudioText(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

async function findVideoIdInTitleRow(page, titleKey) {
  if (!titleKey || titleKey.length < 5) return null;
  const expected = normalizeStudioText(titleKey);
  const entries = await page.locator("ytcp-video-row, [role='row'], tr").evaluateAll((rows) => rows.map((row) => {
    const ids = new Set();
    const links = new Set();
    let text = "";
    const addId = (value) => {
    const match = String(value || "").match(/(?:video\/|[?&](?:videoId|udvid)=|video[-_]?id[=:"']+)([a-zA-Z0-9_-]{8,})/i);
      if (match) ids.add(match[1]);
      else if (/^[a-zA-Z0-9_-]{11}$/.test(String(value || ""))) ids.add(String(value));
    };
    const walkNode = (node, seen = new Set()) => {
      if (!node || seen.has(node)) return;
      seen.add(node);
      if (node.nodeType === Node.ELEMENT_NODE) {
        const element = node;
        text += ` ${element.innerText || element.getAttribute("aria-label") || ""}`;
        for (const attr of Array.from(element.attributes || [])) {
          if (/video.?id/i.test(attr.name)) addId(attr.value);
          if (attr.name === "href") {
            links.add(attr.value);
            addId(attr.value);
          }
        }
        for (const key of Object.keys(element).slice(0, 100)) {
          if (!/video.?id/i.test(key)) continue;
          try { addId(element[key]); } catch {}
        }
        if (element.shadowRoot) walkNode(element.shadowRoot, seen);
      }
      for (const child of Array.from(node.childNodes || [])) walkNode(child, seen);
    };
    walkNode(row);
    return { text, ids: Array.from(ids), links: Array.from(links) };
  })).catch(() => []);
  // Studio sorts recent uploads first. If duplicate titles exist, use the
  // first matching row instead of abandoning ID recovery as ambiguous.
  for (const entry of entries) {
    const combined = normalizeStudioText(entry.text);
    if (!combined.includes(expected)) continue;
    if (entry.ids?.length) return entry.ids[0];
    for (const href of entry.links || []) {
      const match = String(href).match(/(?:video\/|[?&](?:videoId|udvid)=)([a-zA-Z0-9_-]{8,})/i);
      if (match) return match[1];
    }
  }
  return null;
}

async function findVideoIdInUploadDialog(page) {
  const fromUrl = getStudioVideoId(page);
  if (fromUrl) return fromUrl;
  const hrefs = await page.locator('ytcp-uploads-dialog a[href*="/video/"], ytcp-uploads-dialog a[href*="videoId="], ytcp-uploads-dialog a[href*="udvid="]').evaluateAll((nodes) => nodes.map((node) => node.href || node.getAttribute("href") || "")).catch(() => []);
  for (const href of hrefs) {
    const match = String(href).match(/(?:\/video\/|[?&](?:videoId|udvid)=)([a-zA-Z0-9_-]{8,})/i);
    if (match) return match[1];
  }
  const attributes = await page.locator("ytcp-uploads-dialog").first().evaluate((node) => ["video-id", "videoid", "data-video-id"].map((name) => node.getAttribute(name)).filter(Boolean)).catch(() => []);
  for (const value of attributes) {
    const match = String(value).match(/[a-zA-Z0-9_-]{8,}/);
    if (match) return match[0];
  }
  return null;
}

async function getStudioChannelPath(page) {
  const fromUrl = page.url().match(/\/channel\/[^/?#]+/)?.[0];
  if (fromUrl) return fromUrl;
  const href = await page.locator('a#home-button[href*="/channel/"]').first().getAttribute("href").catch(() => "");
  return String(href || "").match(/\/channel\/[^/?#]+/)?.[0] || null;
}

async function uploadVideo({ videoPath, thumbnailPath, title, description = "", caption = "", publishAt, accountId, resolvePublishAt }) {
  if (resolvePublishAt) publishAt = await resolvePublishAt(publishAt);
  const slot = new Date(publishAt || "").getTime();
  if (!Number.isFinite(slot) || slot <= Date.now() + 30 * 60 * 1000) {
    return { ok: false, error: "YouTube uploads require a future schedule more than 30 minutes away." };
  }
  requireThumbnail(thumbnailPath, "YouTube");
  const absoluteVideoPath = path.resolve(videoPath);
  const legacyCaptionLines = String(caption || "").split(/\r?\n/);
  const legacyCaptionTitle = legacyCaptionLines.shift();
  const uploadTitle = String(title || legacyCaptionTitle || path.parse(absoluteVideoPath).name).trim().slice(0, 100);
  const uploadDescription = String(description || legacyCaptionLines.join("\n") || "").trim();
  const context = await openPersistentContext(accountId);
  const page = await context.newPage();
  let uploadStarted = false;
  let uploadComplete = false;
  let closeHoldMs = 0;
  let videoId = null;
  let uploadTracker = null;
  let thumbnailSelected = false;
  const titleKey = uploadTitle.slice(0, 32);
  let channelPath = null;
  try {
    await gotoUploadPage(page);
    channelPath = await getStudioChannelPath(page);
    uploadTracker = trackVideoUploadRequests(page);
    await setVideoFile(page, absoluteVideoPath);
    uploadStarted = true;
    videoId = getStudioVideoId(page);
    await page.waitForTimeout(Math.max(config.postDelayMs, 1000));
    await setTitleAndDescription(
      page,
      uploadTitle,
      uploadDescription,
      path.parse(absoluteVideoPath).name
    );
    await markNotMadeForKids(page);
    await setNotAgeRestricted(page);
    // The Details step is available while the video transfers. Add the cover
    // there, before the wizard advances to checks and scheduling.
    await uploadCustomCover(page, thumbnailPath, "youtube");
    thumbnailSelected = true;
    if (!await waitForYoutubeUploadComplete(page, uploadTracker)) {
      throw new Error("YouTube Studio did not confirm that the full video finished uploading within 30 minutes. No schedule or publish action was taken.");
    }
    uploadComplete = true;
    await clickNext(page);
    videoId = getStudioVideoId(page) || videoId;
    channelPath = await getStudioChannelPath(page) || channelPath;
    if (resolvePublishAt) publishAt = await resolvePublishAt(publishAt);
    await setScheduledVisibility(page, publishAt);
    videoId = await findVideoIdInUploadDialog(page) || getStudioVideoId(page) || videoId;
    channelPath = await getStudioChannelPath(page) || channelPath;
    const routePaths = channelPath
      ? [`${channelPath}/videos/short`, `${channelPath}/videos`]
      : ["https://studio.youtube.com"];
    const scheduledState = /scheduled|programm[eé]|planifi[eé]|مجدول|مجدولة/i;
    const draftState = /draft|brouillon|entwurf|مسودة/i;
    let verifiedRowText = "";
    let draftRowText = "";
    const verificationDeadline = Date.now() + 90000;
    for (const route of routePaths) {
      const routeUrl = route.startsWith("http") ? route : `https://studio.youtube.com${route}`;
      await gotoStudio(page, routeUrl);
      await page.waitForTimeout(1200);
      while (Date.now() < verificationDeadline) {
        if (!videoId) videoId = await findVideoIdInTitleRow(page, titleKey);
        const exactRow = videoId ? await findStudioVideoRow(page, videoId) : null;
        if (exactRow) {
          const rowText = await exactRow.innerText().catch(() => "");
          if (scheduledState.test(rowText)) {
            verifiedRowText = rowText;
            break;
          }
          if (draftState.test(rowText)) draftRowText = rowText;
        }
        if (Date.now() >= verificationDeadline) break;
        await page.waitForTimeout(2500);
      }
      if (verifiedRowText || Date.now() >= verificationDeadline) break;
    }
    if (!videoId) {
      throw new Error("YouTube Studio did not expose the new video ID; the upload may exist, so automatic re-upload is disabled until it is verified.");
    }
    if (draftRowText) {
      throw new Error(`YouTube Studio shows this upload as a Draft (video ID ${videoId}); scheduling was not confirmed. It will not be uploaded again automatically.`);
    }
    if (!scheduledState.test(verifiedRowText)) {
      throw new Error(`Video ${videoId} was found in YouTube Studio, but its Scheduled status was not confirmed; automatic re-upload is disabled.`);
    }

    const successScreenshotPath = path.resolve(
      config.projectRoot,
      "last-youtube-upload-success.png"
    );
    await page.screenshot({ path: successScreenshotPath, fullPage: true }).catch(() => { });
    closeHoldMs = Math.max(config.postPublishHoldMs, 0);
    return { ok: true, uploaded: true, scheduled: true, publishAt, platformPostId: videoId, postUrl: videoId ? `https://www.youtube.com/watch?v=${videoId}` : null, platformState: "scheduled_verified", thumbnailSelected };
  } catch (error) {
    videoId = videoId || await findVideoIdInUploadDialog(page).catch(() => null) || await findVideoIdInTitleRow(page, titleKey).catch(() => null) || getStudioVideoId(page);
    // Recover an uploaded Draft's ID from the Studio content list before
    // closing the page so the queue can schedule this same video in place.
    if (!videoId && uploadComplete) {
      const routes = channelPath
        ? [`${channelPath}/videos/short`, `${channelPath}/videos`]
        : ["https://studio.youtube.com/channel/content/shorts", "https://studio.youtube.com/channel/content/videos"];
      for (const route of routes) {
        await gotoStudio(page, route.startsWith("http") ? route : `https://studio.youtube.com${route}`).catch(() => {});
        await page.waitForTimeout(1200);
        videoId = await findVideoIdInTitleRow(page, titleKey).catch(() => null);
        if (videoId) break;
      }
    }
    const screenshotPath = path.resolve(
      config.projectRoot,
      "last-youtube-upload-error.png"
    );
    await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => { });
    closeHoldMs = Math.max(config.failureHoldMs, 0);
    return {
      ok: false,
      uploaded: uploadStarted,
      thumbnailSelected,
      platformPostId: videoId,
      error: error.message,
      screenshotPath,
    };
  } finally {
    await page.waitForTimeout(closeHoldMs).catch(() => { });
    await page.close().catch(() => {});
  }
}

async function verifyScheduledVideo({ accountId, videoId }) {
  const context = await openPersistentContext(accountId);
  const page = await context.newPage();
  try {
    await gotoStudio(page, "https://studio.youtube.com");
    const channelPath = await getStudioChannelPath(page);
    const routes = channelPath
      ? [`https://studio.youtube.com${channelPath}/videos/short`, `https://studio.youtube.com${channelPath}/videos`]
      : ["https://studio.youtube.com"];
    let row = null;
    for (const route of routes) {
      await gotoStudio(page, route);
      await page.waitForTimeout(1000);
      row = await findStudioVideoRow(page, videoId);
      if (row) break;
    }
    const exists = Boolean(row);
    const text = row ? await row.innerText().catch(() => "") : "";
    const scheduled = /scheduled|programm[eé]|planifi[eé]|مجدول|مجدولة/i.test(text);
    return {
      exists,
      isScheduled: scheduled,
      isDraft: /draft|brouillon|entwurf|مسودة/i.test(text),
      isPublic: /public|عام/i.test(text),
      publishAt: null,
      permalinkUrl: `https://www.youtube.com/watch?v=${videoId}`
    };
  } finally {
    await page.close().catch(() => {});
  }
}

async function scheduleExistingDraft({ accountId, videoId, thumbnailPath, publishAt, resolvePublishAt }) {
  requireThumbnail(thumbnailPath, "YouTube");
  const id = safeVideoId(videoId);
  if (!id) return { ok: false, error: "A verified YouTube video ID is required; refusing to upload another copy." };
  const context = await openPersistentContext(accountId);
  const page = await context.newPage();
  try {
    // The upload-dialog deep link no longer works for completed videos. Open
    // the existing video's Details editor and change its Visibility there.
    await gotoStudio(page, `https://studio.youtube.com/video/${encodeURIComponent(id)}/edit`);
    const editDraftButton = page.getByText(/modifier le brouillon|edit draft|entwurf bearbeiten|تعديل المسودة/i).last();
    const draftEditorReady = await editDraftButton.waitFor({ state: "visible", timeout: 20000 })
      .then(() => true, () => false);
    if (draftEditorReady) {
      // Studio hides Visibility on Draft details pages. Editing the draft
      // reopens the upload wizard for this same video ID.
      await editDraftButton.click({ timeout: 5000 });
      await page.locator("#next-button:visible, #second-container:visible").first().waitFor({ state: "visible", timeout: 20000 });
      await uploadCustomCover(page, thumbnailPath, "youtube");
      await clickNext(page, 90 * 1000);
      if (resolvePublishAt) publishAt = await resolvePublishAt(publishAt);
      await setScheduledVisibility(page, publishAt);
    } else {
      const visibilityCard = page.getByText(/^(?:Privée|Private|خاص|Programmée|Scheduled|مجدول|مجدولة)$/i).last();
      await visibilityCard.waitFor({ state: "visible", timeout: 20000 });
      await uploadCustomCover(page, thumbnailPath, "youtube");
      await visibilityCard.click({ timeout: 5000 });
      if (resolvePublishAt) publishAt = await resolvePublishAt(publishAt);
      await setScheduledVisibility(page, publishAt, { existingEditor: true });
    }
    return { ok: true, uploaded: true, scheduled: true, publishAt, platformPostId: id, postUrl: `https://www.youtube.com/watch?v=${id}`, platformState: "schedule_save_requested", thumbnailSelected: true };
  } catch (error) {
    const screenshotPath = path.resolve(config.projectRoot, "last-youtube-draft-recovery-error.png");
    await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
    return { ok: false, uploaded: true, platformPostId: id, error: error.message, screenshotPath };
  } finally {
    await page.close().catch(() => {});
  }
}

module.exports = {
  uploadVideo,
  scheduleExistingDraft,
  startLoginSession,
  getLoginSessionStatus,
  closeLoginSession,
  verifyScheduledVideo,
  __test: { acknowledgePendingChecksDialog },
};
