const path = require("path");
const fs = require("fs");
const { config } = require("./config");
const { getActiveAccount, hasSavedPlatformSession, hasPlatformAuthCookies } = require("./account-manager");
const { db } = require("./database");
const managedBrowser = require("./managed-browser");
const { uploadCustomCover, requireThumbnail } = require("./custom-cover-ui");

const FB_UI_TZ = process.env.FB_UI_TZ || config.facebookUiTimezone || "Africa/Casablanca";

let loginContext = null;
let loginAccountId = null;

async function openContext(accountId) {
  return managedBrowser.getContext(accountId);
}

function getSelectedPage(accountId) {
  const record = db.getOAuthRecord(accountId, "facebook");
  const profile = record?.profile || null;
  return profile?.pageId ? { id: String(profile.pageId), name: String(profile.name || "") } : null;
}

function facebookHomeUrl(pageId = null) {
  const url = new URL("https://business.facebook.com/latest/home");
  if (pageId) url.searchParams.set("asset_id", pageId);
  return url.toString();
}

async function assertSelectedPage(page, expectedPage) {
  if (!expectedPage?.id) throw new Error("Select the target Facebook Page in AutoSocial before scheduling a Reel.");
  let urlPageId = null;
  try { urlPageId = new URL(page.url()).searchParams.get("asset_id"); } catch {}
  if (urlPageId && urlPageId !== expectedPage.id) {
    throw new Error(`Business Suite is on Page ${urlPageId}; expected Page ${expectedPage.id}. No Reel was uploaded.`);
  }
  if (urlPageId === expectedPage.id) return;
  const body = await page.locator("body").innerText().catch(() => "");
  if (!expectedPage.name || !body.includes(expectedPage.name)) {
    throw new Error(`Could not confirm the selected Facebook Page (${expectedPage.name || expectedPage.id}); no Reel was uploaded.`);
  }
}

async function getToggleState(locator) {
  const ariaChecked = await locator.getAttribute("aria-checked").catch(() => null);
  if (ariaChecked === "true") return true;
  if (ariaChecked === "false") return false;
  const ariaPressed = await locator.getAttribute("aria-pressed").catch(() => null);
  if (ariaPressed === "true") return true;
  if (ariaPressed === "false") return false;
  return locator.evaluate((element) => {
    const input = element instanceof HTMLInputElement
      ? element
      : element.querySelector('input[type="checkbox"], input[type="radio"]');
    if (input) return input.checked;
    const state = element.getAttribute("data-state") || element.getAttribute("data-checked");
    if (/^(checked|true|on)$/i.test(state || "")) return true;
    if (/^(unchecked|false|off)$/i.test(state || "")) return false;
    return null;
  }).catch(() => null);
}

async function confirmStorySharingDialog(page, labelText) {
  if (!/story/i.test(labelText)) return false;
  const scopes = [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];
  for (const scope of scopes) {
    const dialogs = scope.getByRole("dialog");
    for (let i = 0; i < await dialogs.count().catch(() => 0); i += 1) {
      const dialog = dialogs.nth(i);
      if (!await dialog.isVisible().catch(() => false)) continue;
      const text = await dialog.innerText().catch(() => "");
      if (!/stop sharing.{0,30}story|partager.{0,30}story|إيقاف المشاركة.{0,30}القصة/i.test(text)) continue;

      // Meta asks whether to disable Story sharing for this post or all future
      // posts. Only accept the per-post option; never change account defaults.
      const perPostOption = dialog.getByRole("radio", {
        name: /don't share this post|do not share this post|ne pas partager cette publication|عدم مشاركة هذا المنشور/i,
      }).first();
      if (!await perPostOption.count().catch(() => 0)) {
        throw new Error(`Meta opened a Story sharing confirmation without a verifiable per-post option; refusing to continue.`);
      }
      let selected = await getToggleState(perPostOption);
      if (selected === null) selected = await perPostOption.isChecked().catch(() => null);
      if (selected === false) {
        await perPostOption.click({ timeout: 3000 }).catch(() => {});
        selected = await getToggleState(perPostOption);
        if (selected === null) selected = await perPostOption.isChecked().catch(() => null);
      }
      if (selected !== true) {
        throw new Error(`Could not verify the per-post “don't share” Story option; refusing to change account-wide settings.`);
      }
      const confirm = dialog.getByRole("button", { name: /^(confirm|confirmer|تأكيد)$/i }).first();
      if (!await confirm.count().catch(() => 0) || !await confirm.isVisible().catch(() => false)) {
        throw new Error(`Meta's Story sharing confirmation did not expose its Confirm button; refusing to continue.`);
      }
      await confirm.click({ timeout: 4000 });
      await page.waitForTimeout(300);
      return true;
    }
  }
  return false;
}

async function disableOptionalDistribution(page, labelPattern, labelText) {
  const scopes = [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];
  const candidates = scopes.flatMap((scope) => [
    scope.getByRole("switch", { name: labelPattern }),
    scope.getByRole("checkbox", { name: labelPattern }),
    scope.getByRole("button", { name: labelPattern }),
  ]);
  for (const locator of candidates) {
    for (let i = 0; i < await locator.count().catch(() => 0); i += 1) {
      const toggle = locator.nth(i);
      if (!await toggle.isVisible().catch(() => false)) continue;
      let enabled = await getToggleState(toggle);
      if (enabled === null) throw new Error(`Could not verify whether ${labelText} is enabled; refusing to schedule a Reel with an unknown audience.`);
      if (enabled) {
        if (!await clickVisible(page, toggle)) throw new Error(`Could not turn off ${labelText}; refusing to schedule a Reel with an expanded audience.`);
        // Turning off Story sharing opens a confirmation dialog. Confirm only
        // the explicitly selected per-post option, never the account-wide one.
        await confirmStorySharingDialog(page, labelText);
        // Business Suite applies some audience switches asynchronously. Wait
        // for its accessible state to settle before refusing or continuing.
        const stateDeadline = Date.now() + 4000;
        while (enabled && Date.now() < stateDeadline) {
          await page.waitForTimeout(150);
          enabled = await getToggleState(toggle);
        }
        // Some custom switches ignore pointer clicks but respond to Space.
        // Use the same specific switch and only retry while its state is still
        // explicitly on; never click the Share/Publish action as a fallback.
        if (enabled === true) {
          await toggle.focus().catch(() => {});
          await toggle.press("Space", { timeout: 2500 }).catch(() => {});
          const keyboardDeadline = Date.now() + 3000;
          while (enabled && Date.now() < keyboardDeadline) {
            await page.waitForTimeout(150);
            enabled = await getToggleState(toggle);
          }
        }
        if (enabled === null) throw new Error(`Could not verify whether ${labelText} was turned off; refusing to schedule.`);
      }
      if (enabled !== false) throw new Error(`${labelText} is still enabled; refusing to schedule a Reel with an expanded audience.`);
      return true;
    }
  }

  // Check synchronously across scopes; a visible label without a readable control is ambiguous.
  for (const scope of scopes) {
    if (await scope.getByText(labelPattern).first().isVisible().catch(() => false)) {
      throw new Error(`Business Suite shows ${labelText}, but its toggle state could not be verified; refusing to schedule.`);
    }
  }
  return false;
}

function getReelId(page) {
  try {
    const url = new URL(page.url());
    const queryId = url.searchParams.get("video_id") || url.searchParams.get("videoId") || url.searchParams.get("reel_id");
    if (queryId) return queryId;
  } catch {}
  return page.url().match(/(?:video|reel)[\/_-](\d{8,})/i)?.[1] || null;
}

async function findFacebookReelRow(page, reelId) {
  const id = String(reelId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!id) return null;
  const links = page.locator(`a[href*="${id}"]`);
  for (let index = 0; index < await links.count().catch(() => 0); index += 1) {
    const link = links.nth(index);
    const row = link.locator("xpath=ancestor::*[@role='row' or self::tr][1]");
    if (await row.count().catch(() => 0)) return row;
    const card = link.locator("xpath=../..");
    if (await card.count().catch(() => 0)) return card;
    return link;
  }
  // Business Suite's content tables render pressable rows without anchors.
  // Their side panel exposes the post ID after a row is opened.
  const rows = page.locator('tr,[role="row"]');
  for (let index = 0; index < await rows.count().catch(() => 0); index += 1) {
    const row = rows.nth(index);
    if (!await row.isVisible().catch(() => false)) continue;
    if (!/reel|réel|ريل/i.test(await row.innerText().catch(() => ""))) continue;
    await row.click({ timeout: 3000 }).catch(() => {});
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline) {
      const details = await page.locator("body").innerText().catch(() => "");
      if (details.match(/post details\s+ID:\s*(\d{8,})/i)?.[1] === id) return row;
      await page.waitForTimeout(150);
    }
  }
  return null;
}

function facebookScheduledPostsUrl(pageId) {
  const url = new URL("https://business.facebook.com/latest/posts/scheduled_posts");
  if (pageId) url.searchParams.set("asset_id", pageId);
  return url.toString();
}

async function findScheduledReelRow(page, captionKey, reelId = null) {
  if (reelId) {
    const byId = await findFacebookReelRow(page, reelId);
    if (byId && await byId.isVisible().catch(() => false)) return byId;
  }
  const key = String(captionKey || "").trim().split(/\r?\n/)[0].slice(0, 24);
  if (key.length < 5) return null;
  const rows = page.locator('tr, [role="row"]');
  for (let i = 0; i < await rows.count().catch(() => 0); i += 1) {
    const row = rows.nth(i);
    if (!await row.isVisible().catch(() => false)) continue;
    const text = await row.innerText().catch(() => "");
    if (text.includes(key)) return row;
  }
  return null;
}

function scheduledRowMatchesLocalTime(rowText, publishAt, pageLocale) {
  const target = new Date(publishAt);
  if (!Number.isFinite(target.getTime())) return false;
  const normalize = value => String(value || "").normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/(\d)(\p{L})/gu, "$1 $2")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const observed = normalize(rowText);
  const locales = [...new Set([pageLocale, "en-US", "en-GB", "fr-FR", "ar-MA"].filter(Boolean))];
  return locales.some(locale => {
    const date = normalize(new Intl.DateTimeFormat(locale, {
      timeZone: FB_UI_TZ, month: "short", day: "numeric",
    }).format(target));
    const clocks = [true, false].map(hour12 => normalize(new Intl.DateTimeFormat(locale, {
      timeZone: FB_UI_TZ, hour: "numeric", minute: "2-digit", hour12,
    }).format(target)));
    return observed.includes(date) && clocks.some(clock => observed.includes(clock));
  });
}

async function matchScheduledReelWithoutOpeningDetails(page, captionKey, publishAt, pageLocale) {
  const key = String(captionKey || "").trim().split(/\r?\n/)[0].slice(0, 24);
  if (key.length < 5) return { found: false, reason: "missing_caption" };
  const rows = page.locator('tr, [role="row"]');
  const matches = [];
  for (let index = 0; index < await rows.count(); index += 1) {
    const row = rows.nth(index);
    if (!await row.isVisible().catch(() => false)) continue;
    const text = await row.innerText().catch(() => "");
    if (text.includes(key) && scheduledRowMatchesLocalTime(text, publishAt, pageLocale)) matches.push(row);
  }
  if (matches.length !== 1) return { found: false, reason: matches.length ? "ambiguous_rows" : "not_visible_yet" };
  // Row clicks can open Meta's insights page. Read an ID only if the row
  // already exposes one in a link; matching title and time is sufficient.
  const hrefs = await matches[0].locator('a[href]').evaluateAll(nodes => nodes.map(node => node.href)).catch(() => []);
  const reelId = hrefs.map(href => String(href).match(/(?:video|reel|content|posts?)[\/_=?&-]+(\d{8,})/i)?.[1]).find(Boolean) || null;
  return { found: true, reelId };
}

function hasReelScheduledConfirmation(text) {
  return /successfully scheduled|reel (?:was |is )?scheduled|reel programmé|réel programmé|تمت جدولة/i.test(String(text || ""));
}

function facebookComposerDateLocale(bodyText, detectedLocale) {
  // Business Suite can serve its English (MM/DD/YYYY) composer even when the
  // document or Chrome reports French. Use the composer's own visible language.
  if (/scheduling options|select a future date and time/i.test(bodyText || "")) return "en-US";
  if (/options de programmation|sélectionnez une date/i.test(bodyText || "")) return "fr-FR";
  return detectedLocale;
}

function confirmedReelScheduleAfterError(dialogText, bodyText, publishAt, pageLocale = config.browserLocale) {
  if (!hasReelScheduledConfirmation(dialogText)) return false;
  const parts = localDateTime(publishAt);
  const norm = value => String(value || "").normalize("NFKC")
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .toLowerCase().replace(/[.,]/g, "").replace(/\s+/g, " ").trim();
  const confirmation = norm(dialogText);
  const dateMatches = dialogDateLabels(parts, pageLocale)
    .some(label => confirmation.includes(norm(label)));
  if (!dateMatches) return false;
  const time = inlineScheduleTimeFromText(bodyText);
  const match = time.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!match) return false;
  const hour = (Number(match[1]) % 12) + (match[3].toUpperCase() === "PM" ? 12 : 0);
  return `${String(hour).padStart(2, "0")}:${match[2]}` === parts.time;
}

async function verifyScheduledReelsByCaption({ accountId, items }) {
  if (!items?.length) return [];
  const context = await openContext(accountId);
  const page = await context.newPage();
  try {
    const selectedPage = getSelectedPage(accountId);
    await page.goto(facebookScheduledPostsUrl(selectedPage?.id), { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(2500);
    const pageLocale = await managedBrowser.detectPageLocale(page);
    const results = [];
    for (const item of items) {
      results.push({ id: item.id, ...await matchScheduledReelWithoutOpeningDetails(page, item.captionKey, item.publishAt, pageLocale) });
    }
    return results;
  } finally {
    await page.close().catch(() => {});
  }
}

function inlineScheduleTimeFromText(bodyText) {
  const text = String(bodyText || "");
  const start = text.search(/scheduling options|options de programmation|خيارات الجدولة/i);
  const end = text.search(/add to playlist|ajouter.*playlist|إضافة.*قائمة/i);
  const scheduleText = start >= 0
    ? text.slice(start, end > start ? end : start + 1200).replace(/\s+/g, " ").replace(/\s*:\s*/g, ":")
    : "";
  const visibleTimes = [...scheduleText.matchAll(/\b\d{1,2}:\d{2}\s*(?:AM|PM)\s*Africa\/Casablanca\b/gi)]
    .map(match => match[0]);
  return visibleTimes.length === 1 ? visibleTimes[0] : "";
}

async function findReelIdForTitle(page, titleKey) {
  if (!titleKey || titleKey.length < 5) return null;
  const title = page.getByText(new RegExp(titleKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")).first();
  if (!await title.count().catch(() => 0)) return null;
  const candidates = [title.locator("xpath=ancestor::*[@role='row' or self::tr][1]"), title.locator("xpath=../..")];
  for (const candidate of candidates) {
    if (!await candidate.count().catch(() => 0)) continue;
    const hrefs = await candidate.locator("a[href]").evaluateAll((nodes) => nodes.map((node) => node.href)).catch(() => []);
    for (const href of hrefs) {
      const match = String(href).match(/(?:video|reel|content|posts?)[\/_=?&-]+([a-zA-Z0-9_-]{8,})/i);
      if (match) return match[1];
    }
  }
  return null;
}

async function startLoginSession() {
  const account = await getActiveAccount();
  const selectedPage = getSelectedPage(account.id);
  const result = await managedBrowser.openPlatform("facebook", facebookHomeUrl(selectedPage?.id), account.id);
  loginContext = await openContext(account.id);
  loginAccountId = account.id;
  return result;
}

async function getLoginSessionStatus({ accountId } = {}) {
  const account = await getActiveAccount();
  const targetAccountId = accountId || account.id;
  const [status, profileDir] = await Promise.all([
    managedBrowser.getPlatformStatus("facebook", targetAccountId),
    managedBrowser.getProfileDir(targetAccountId),
  ]);
  let saved = await hasSavedPlatformSession("facebook", targetAccountId, profileDir);
  if (!saved && status.context) {
    const cookies = await status.context.cookies(["https://business.facebook.com", "https://www.facebook.com"]).catch(() => []);
    saved = hasPlatformAuthCookies("facebook", cookies);
  }
  return { open: status.open, saved };
}

async function closeLoginSession() {
  const result = await managedBrowser.closePlatform("facebook");
  loginContext = null; loginAccountId = null;
  return result;
}

function localDateTime(iso) {
  const values = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: FB_UI_TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(iso)).map(p => [p.type, p.value]));
  return { date: values.year + "-" + values.month + "-" + values.day, time: values.hour + ":" + values.minute };
}

async function findScheduleEditorField(scopes, kind) {
  const selector = 'input:not([type="hidden"]):not([type="file"]), [role="textbox"]';
  const labels = kind === "date" ? /date|day|jour|fecha|calendar|تاريخ|التاريخ/i : /time|hour|heure|hora|وقت|ساعة/i;
  const dateValue = /^(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})$/;
  const timeValue = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM))?(?:\s+.*)?$/i;
  for (const scope of scopes) {
    const candidates = scope.locator(selector);
    for (let index = 0; index < await candidates.count().catch(() => 0); index += 1) {
      const candidate = candidates.nth(index);
      if (!await candidate.isVisible().catch(() => false) || !await candidate.isEnabled().catch(() => false)) continue;
      const details = await candidate.evaluate((element) => {
        const value = "value" in element ? String(element.value || "") : String(element.innerText || "");
        const parentText = [element.parentElement, element.parentElement?.parentElement, element.parentElement?.parentElement?.parentElement]
          .map((parent) => parent?.innerText || "").join(" ");
        return {
          type: String(element.getAttribute("type") || "").toLowerCase(),
          label: [element.getAttribute("aria-label"), element.getAttribute("placeholder"), element.getAttribute("name"), element.getAttribute("title")].filter(Boolean).join(" "),
          value,
          parentText,
        };
      }).catch(() => null);
      if (!details) continue;
      const typed = kind === "date" ? details.type === "date" : details.type === "time";
      const valueMatch = kind === "date" ? dateValue.test(details.value.trim()) : timeValue.test(details.value.trim());
      const oppositeValueMatch = kind === "date" ? timeValue.test(details.value.trim()) : dateValue.test(details.value.trim());
      const labeled = labels.test(details.label);
      const context = /scheduling options|schedule|programmer|planifier|جدولة/i.test(details.parentText);
      if (typed || labeled || valueMatch || (context && kind === "time" && !oppositeValueMatch && !/date|day|jour|تاريخ/i.test(details.label))) return candidate;
    }
  }
  return null;
}


// ---- Meta "Schedule post" modal (date + time + Save) --------------------
async function findScheduleDialog(scopes) {
  for (const scope of scopes) {
    const dialogs = scope.getByRole("dialog");
    for (let i = 0; i < await dialogs.count().catch(() => 0); i += 1) {
      const dialog = dialogs.nth(i);
      if (!await dialog.isVisible().catch(() => false)) continue;
      const text = await dialog.innerText().catch(() => "");
      if (/schedule post|schedule reel|programmer la publication|planifier|جدولة المنشور|جدولة/i.test(text) && /save|enregistrer|حفظ/i.test(text)) return dialog;
    }
    // Business Suite sometimes renders this modal without role="dialog".
    // Anchor on its visible title and take the smallest ancestor containing
    // both the date/time inputs and the Save action.
    const titles = scope.getByText(/^(schedule post|schedule reel|programmer la publication|planifier la publication|جدولة المنشور)$/i);
    for (let i = 0; i < await titles.count().catch(() => 0); i += 1) {
      let candidate = titles.nth(i);
      if (!await candidate.isVisible().catch(() => false)) continue;
      for (let depth = 0; depth < 20; depth += 1) {
        candidate = candidate.locator("xpath=..");
        const inputs = await candidate.locator('input,[role="textbox"],[role="combobox"]').count().catch(() => 0);
        const save = candidate.getByRole("button", { name: /^(save|enregistrer|حفظ)$/i }).first();
        if (inputs >= 2 && await save.isVisible().catch(() => false)) return candidate;
      }
    }
  }
  return null;
}

function dialogDateLabels(parts, pageLocale = config.browserLocale) {
  const [y, m, d] = parts.date.split("-").map(Number);
  const at = new Date(Date.UTC(y, m - 1, d, 12));
  const locales = [...new Set([pageLocale, "en-US", "en-GB", "fr-FR", "ar-MA"].filter(Boolean))];
  return [...new Set(locales.flatMap((locale) => [
    { month: "short", day: "numeric", year: "numeric" },
    { month: "long", day: "numeric", year: "numeric" },
  ].map((o) => new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...o }).format(at).replace(/\s+/g, " ").trim())))];
}

function dialogDateValueMatches(value, parts, pageLocale = config.browserLocale) {
  const [year, month, day] = parts.date.split("-").map(Number);
  const normalize = (text) => String(text || "").normalize("NFKC")
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .toLowerCase().replace(/[.,]/g, "").replace(/\s+/g, " ").trim();
  const activeLocale = pageLocale || config.browserLocale || "en-US";
  const numericDate = /^en-US/i.test(activeLocale)
    ? `${month}/${day}/${year}`
    : `${day}/${month}/${year}`;
  const candidates = [parts.date, numericDate, ...dialogDateLabels(parts, activeLocale)];
  return candidates.some((candidate) => normalize(candidate) === normalize(value));
}

async function findDialogScheduleField(dialog, kind) {
  const fields = dialog.locator('input:not([type="hidden"]), [role="textbox"], [role="combobox"], [role="spinbutton"]');
  for (let i = 0; i < await fields.count().catch(() => 0); i += 1) {
    const field = fields.nth(i);
    if (!await field.isVisible().catch(() => false)) continue;
    const details = await field.evaluate((element) => ({
      type: String(element.getAttribute("type") || "").toLowerCase(),
      label: [element.getAttribute("aria-label"), element.getAttribute("placeholder"), element.getAttribute("name")].filter(Boolean).join(" "),
      value: "value" in element ? String(element.value || "") : String(element.innerText || "")
    })).catch(() => null);
    if (!details) continue;
    const dateLike = details.type === "date" || /date|day|jour|تاريخ/i.test(details.label) ||
      /^(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})$/.test(details.value.trim());
    const timeLike = details.type === "time" || /time|hour|heure|وقت|ساعة/i.test(details.label) ||
      /^\d{1,2}:\d{2}\s*(?:AM|PM)?$/i.test(details.value.trim());
    if ((kind === "date" && dateLike && !timeLike) || (kind === "time" && timeLike && !dateLike)) return field;
  }
  return null;
}

async function dialogScheduleFieldValue(field) {
  if (!field) return "";
  return field.inputValue().catch(() => field.innerText().catch(() => ""));
}

async function readDialogFields(dialog) {
  const values = await dialog.locator('input:not([type="hidden"]), [role="textbox"], [role="spinbutton"], [role="combobox"]')
    .evaluateAll((nodes) => nodes.map((n) => ("value" in n ? String(n.value || "") : "") + " " + (n.innerText || n.getAttribute("aria-valuetext") || "")).map((v) => v.trim()).filter(Boolean))
    .catch(() => []);
  const text = await dialog.innerText().catch(() => "");
  return `${values.join(" | ")} | ${text}`.replace(/\s+/g, " ");
}

function dialogShowsTime(blob, hhmm) {
  const re = /(\d{1,2}):(\d{2})\s*(AM|PM)?/gi;
  let m;
  while ((m = re.exec(blob))) {
    let h = Number(m[1]);
    const min = Number(m[2]);
    if (m[3]) h = (h % 12) + (/pm/i.test(m[3]) ? 12 : 0);
    if (`${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}` === hhmm) return true;
  }
  return false;
}

async function readDialogSpinTime(dialog) {
  const hours = dialog.getByRole("spinbutton", { name: /^(hours?|heures?|الساعة)$/i }).first();
  const minutes = dialog.getByRole("spinbutton", { name: /^(minutes?|الدقائق)$/i }).first();
  const meridiem = dialog.getByRole("spinbutton", { name: /^(meridiem|am\/pm)$/i }).first();
  if (!await hours.isVisible().catch(() => false) ||
      !await minutes.isVisible().catch(() => false) ||
      !await meridiem.isVisible().catch(() => false)) return null;
  const hour = Number(await hours.getAttribute("aria-valuenow"));
  const minute = Number(await minutes.getAttribute("aria-valuenow"));
  const period = String(await meridiem.getAttribute("aria-valuetext") || "").toUpperCase();
  if (!Number.isInteger(hour) || hour < 1 || hour > 12 ||
      !Number.isInteger(minute) || minute < 0 || minute > 59 ||
      !["AM", "PM"].includes(period)) return null;
  return String((hour % 12) + (period === "PM" ? 12 : 0)).padStart(2, "0") +
    ":" + String(minute).padStart(2, "0");
}

async function writeScheduleSpinTime(root, h12, minute, period) {
  const hour = root.getByRole("spinbutton", { name: /^(hours?|heures?|الساعة)$/i }).first();
  const mins = root.getByRole("spinbutton", { name: /^(minutes?|الدقائق)$/i }).first();
  const ampm = root.getByRole("spinbutton", { name: /^(meridiem|am\/pm)$/i }).first();
  if (!await hour.isVisible().catch(() => false) ||
      !await mins.isVisible().catch(() => false) ||
      !await ampm.isVisible().catch(() => false)) return false;
  for (const [field, value] of [[hour, String(h12)], [mins, minute], [ampm, period]]) {
    await field.click({ timeout: 3000 });
    await field.press("Control+A");
    await field.type(value, { delay: 120 });
    await field.press("Tab");
  }
  return true;
}

async function selectFacebookCalendarDayOnly(page, root, parts, pageLocale = config.browserLocale) {
  const [year, month, day] = parts.date.split("-").map(Number);
  const targetDay = String(day);
  const targetYear = String(year);
  const targetDate = new Date(Date.UTC(year, month - 1, day, 12));
  const normalize = (value) => String(value || "").normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

  const locales = [...new Set([pageLocale, "en-US", "en-GB", "fr-FR", "ar-MA"].filter(Boolean))];
  const monthNames = locales.flatMap((locale) => [
    new Intl.DateTimeFormat(locale, { timeZone: "UTC", month: "long" }).format(targetDate),
    new Intl.DateTimeFormat(locale, { timeZone: "UTC", month: "short" }).format(targetDate),
  ]).map(normalize).filter(Boolean);

  const monthYearMatches = (label) => {
    const words = normalize(label).split(/\s+/).filter(Boolean);
    if (!words.includes(targetYear)) return false;
    return monthNames.some((name) => {
      const monthWords = name.split(/\s+/).filter(Boolean);
      const remaining = words.filter((word) => word !== targetYear);
      return remaining.length === monthWords.length &&
        monthWords.every((word, index) => remaining[index] === word);
    });
  };

  // Require a visible, standalone month/year heading in the open calendar.
  const headers = await root.locator(
    "h1,h2,h3,[role='heading'],[aria-live],button,[role='button'],span,div"
  ).evaluateAll((nodes) => nodes.filter((node) => {
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    const text = (node.innerText || "").trim();
    return rect.width > 0 && rect.height > 0 &&
      style.visibility !== "hidden" && style.display !== "none" &&
      text.length > 0 && text.length <= 32;
  }).map((node) => (node.innerText || "").trim()).filter(Boolean)).catch(() => []);

  if (!headers.some(monthYearMatches)) return false;

  const candidates = root.locator(
    "button,[role='button'],[role='gridcell'],[role='option']"
  );
  // Scan and click in one browser task. Meta can replace the calendar while
  // Playwright is checking each nth() locator, leaving an old index pointing
  // at a different day or timing out after Schedule has already succeeded.
  return await candidates.evaluateAll((nodes, target) => {
    const norm = (value) => String(value || "").normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
      .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const fullDate = (label) => {
      const words = norm(label).split(/\s+/).filter(Boolean);
      return words.includes(target.day) && words.includes(target.year) &&
        target.monthNames.some(name => name.split(/\s+/).every(word => words.includes(word)));
    };
    const exact = [];
    const numeric = [];
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      if (!rect.width || !rect.height || style.visibility === "hidden" || style.display === "none" ||
          node.disabled || node.getAttribute("aria-disabled") === "true" ||
          /outside-month|other-month|adjacent-month/i.test(node.className || "")) continue;
      const dayText = norm(node.innerText);
      const aria = node.getAttribute("aria-label") || "";
      const title = node.getAttribute("title") || "";
      const dataDate = node.getAttribute("data-date") || "";
      if (dataDate === target.date || fullDate(`${aria} ${title}`)) exact.push(node);
      else if (dayText === target.day &&
        ((!aria && !title && !dataDate) ||
          (norm(`${aria} ${title}`).includes(target.year) &&
            target.monthNames.some(name => norm(`${aria} ${title}`).includes(name))))) numeric.push(node);
    }
    const uniqueLeaf = (matches) => matches.filter(node => !matches.some(other => other !== node && node.contains(other)));
    const choices = uniqueLeaf(exact.length ? exact : numeric);
    if (choices.length !== 1) return false;
    choices[0].click();
    return true;
  }, { date: parts.date, day: targetDay, year: targetYear, monthNames }).catch(() => false);
}

async function repairInlineScheduleDate(page, scopes, dateField, parts, pageLocale) {
  const readSelectedDate = async () => {
    const currentField = await findScheduleEditorField(scopes, "date") || dateField;
    const value = currentField ? await currentField.inputValue().catch(() => "") : "";
    if (value) return value;
    const displayed = /^(?:[\p{L}.]+\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+[\p{L}.]+\s+\d{4}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})$/iu;
    for (const scope of scopes) {
      const label = scope.getByText(displayed).first();
      if (await label.isVisible().catch(() => false)) return (await label.innerText().catch(() => "")).trim();
    }
    return "";
  };
  if (dialogDateValueMatches(await readSelectedDate(), parts, pageLocale)) return true;

  const openers = [];
  if (dateField) openers.push(dateField);
  for (const scope of scopes) {
    openers.push(scope.getByRole("button", { name: /select date|choose date|calendrier|التاريخ/i }));
    const current = await readSelectedDate();
    if (current) openers.push(scope.getByText(current, { exact: true }));
  }
  for (const opener of openers) {
    if (!await opener.isVisible().catch(() => false)) continue;
    await opener.click({ timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(300);
    const shownDate = Date.parse(await readSelectedDate());
    const targetDate = Date.parse(`${parts.date}T12:00:00Z`);
    const backwards = Number.isFinite(shownDate) && shownDate > targetDate;
    for (let hop = 0; hop < 14; hop += 1) {
      let clickedDay = false;
      for (const scope of scopes) {
        if (!await selectFacebookCalendarDayOnly(page, scope, parts, pageLocale)) continue;
        clickedDay = true;
        await page.waitForTimeout(400);
        if (dialogDateValueMatches(await readSelectedDate(), parts, pageLocale)) return true;
        break;
      }
      // If the calendar was refreshed while clicking, try that same day once
      // more. Do not navigate away from the correct month.
      if (clickedDay) continue;
      const monthButton = page.getByRole("button", {
        name: backwards ? /^(previous month|mois précédent|الشهر السابق)$/i
          : /^(next month|mois suivant|الشهر التالي)$/i
      });
      if (!await clickVisible(page, monthButton)) break;
      await page.waitForTimeout(250);
    }
  }
  // Meta's text date field may accept a full string temporarily, then restore
  // the previous day when time changes. Use only the calendar squares there.
  const currentField = await findScheduleEditorField(scopes, "date") || dateField;
  if (currentField && await currentField.isVisible().catch(() => false)) {
    const type = String(await currentField.getAttribute("type").catch(() => "")).toLowerCase();
    if (type === "date") {
      await currentField.fill(parts.date).catch(() => {});
      await currentField.press("Tab").catch(() => {});
      await page.waitForTimeout(400);
    }
  }
  return dialogDateValueMatches(await readSelectedDate(), parts, pageLocale);
}
async function fillScheduleDialog(page, dialog, parts, pageLocale) {
  const labels = dialogDateLabels(parts, pageLocale);
  // Inspect the actual controls. The dialog also contains suggested times and
  // explanatory text, which must not count as a selected date or time.
  const hasDate = async () => dialogDateValueMatches(await dialogScheduleFieldValue(await findDialogScheduleField(dialog, "date")), parts, pageLocale);
  const hasTime = async () => {
    const spinTime = await readDialogSpinTime(dialog);
    if (spinTime !== null) return spinTime === parts.time;
    return dialogShowsTime(await dialogScheduleFieldValue(await findDialogScheduleField(dialog, "time")), parts.time);
  };
  const [y, m, d] = parts.date.split("-").map(Number);
  const hour = Number(parts.time.slice(0, 2));
  const minute = parts.time.slice(3, 5);
  const period = hour >= 12 ? "PM" : "AM";
  const h12 = hour % 12 || 12;
  // ---- date ----
  if (!await hasDate()) {
    const dateField = await findDialogScheduleField(dialog, "date");
    if (!dateField) throw new Error("Facebook Schedule post dialog: date field not found.");
    await dateField.click({ timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(400);
    if (!await selectFacebookCalendarDayOnly(page, dialog, parts, pageLocale)) {
      await selectFacebookCalendarDayOnly(page, page, parts, pageLocale);
    }
    const dateType = String(await dateField.getAttribute("type").catch(() => "")).toLowerCase();
    if (!await hasDate() && dateType === "date") {
      await dateField.fill(parts.date).catch(() => {});
      await dateField.press("Tab").catch(() => {});
      await page.waitForTimeout(400);
    }
    if (!await hasDate()) {
      // Read-only Meta date controls open a calendar. Select the exact day and
      // verify the field changed; a suggested "Tomorrow" card is not enough.
      await dateField.click({ timeout: 4000 }).catch(() => {});
      const nextMonth = page.getByRole("button", { name: /next month|mois suivant|الشهر التالي/i });
      const previousMonth = page.getByRole("button", { name: /previous month|mois précédent|الشهر السابق/i });
      const shown = Date.parse(await dialogScheduleFieldValue(dateField));
      const backwards = Number.isFinite(shown) && shown > Date.UTC(y, m - 1, d, 12);
      for (let hop = 0; hop < 14 && !await hasDate(); hop += 1) {
        const clicked = await selectFacebookCalendarDayOnly(page, dialog, parts, pageLocale) ||
          await selectFacebookCalendarDayOnly(page, page, parts, pageLocale);
        await page.waitForTimeout(300);
        if (clicked && await hasDate()) break;
        if (!await clickVisible(page, backwards ? previousMonth : nextMonth)) break;
        await page.waitForTimeout(250);
      }
    }
    if (!await hasDate()) throw new Error(`Facebook Schedule post dialog did not accept date ${labels[0]}.`);
  }

  // ---- time ----
  if (!await hasTime()) {
    if (await writeScheduleSpinTime(dialog, h12, minute, period)) {
      await page.waitForTimeout(300);
    } else {
      const timeField = await findDialogScheduleField(dialog, "time");
      if (!timeField) throw new Error("Facebook Schedule post dialog: time field not found.");
      const attempts = [
      async () => { await timeField.fill(`${h12}:${minute} ${period}`); },
      async () => { await timeField.click(); await page.keyboard.press("Control+A"); await page.keyboard.type(`${String(h12).padStart(2, "0")}${minute}${period}`, { delay: 90 }); },
      async () => { await timeField.click(); await page.keyboard.press("Control+A"); await page.keyboard.type(`${h12}:${minute} ${period}`, { delay: 60 }); },
      async () => {
        await timeField.click();
        const re = new RegExp(`^0?${h12}:${minute}\\s*${period}$`, "i");
        for (const opt of [page.getByRole("option", { name: re }), page.getByRole("menuitem", { name: re }), page.getByText(re)]) if (await clickVisible(page, opt)) return;
      },
      ];
      for (const attempt of attempts) {
        await attempt().catch(() => {});
        await page.keyboard.press("Tab").catch(() => {});
        await page.waitForTimeout(450);
        if (await hasTime()) break;
      }
    }
    if (!await hasTime()) throw new Error(`Facebook Schedule post dialog did not accept time ${h12}:${minute} ${period} (${FB_UI_TZ}).`);
  }
  // date must survive the time edit
  if (!await hasDate()) throw new Error("Facebook Schedule post dialog lost the requested date after setting time.");

  const save = dialog.getByRole("button", { name: /^(save|enregistrer|حفظ)$/i }).first();
  if (!await save.count().catch(() => 0)) throw new Error("Facebook Schedule post dialog has no Save button.");
  await save.click({ timeout: 5000 });
  await dialog.waitFor({ state: "hidden", timeout: 12000 }).catch(() => {
    throw new Error("Facebook Schedule post dialog stayed open after Save; the schedule was not stored.");
  });
}

async function clickVisible(page, locator) {
  for (let i = 0; i < await locator.count(); i++) {
    const item = locator.nth(i);
    if (await item.isVisible().catch(() => false) && !await item.isDisabled().catch(() => true)) {
      await item.scrollIntoViewIfNeeded().catch(() => {});
      await item.click({ timeout: 5000 }).catch(async () => item.click({ timeout: 5000, force: true }));
      return true;
    }
  }
  return false;
}

function trackVideoUploadRequests(page) {
  const pending = new Set();
  let seen = false;
  const isUploadRequest = (request) => /upload|rupload|video_reels/i.test(request.url()) && /^(POST|PUT)$/i.test(request.method());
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
  if (/uploading(?:\s+video|\s+reel)?|upload in progress|en cours de (?:chargement|téléchargement)|جاري الرفع|جارٍ الرفع|يتم رفع الفيديو/i.test(text)) return true;
  return page.locator('[role="progressbar"], progress').evaluateAll((nodes) => nodes.some((node) => {
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    const current = Number(node.getAttribute("aria-valuenow") ?? node.value);
    const maximum = Number(node.getAttribute("aria-valuemax") ?? node.max ?? 100);
    return !Number.isFinite(current) || !Number.isFinite(maximum) || current < maximum;
  })).catch(() => false);
}

async function reelUploadProgressComplete(page) {
  const visibleText = await page.locator("body").innerText().catch(() => "");
  if (/(?:^|\D)100(?:[.,]0+)?\s*%/m.test(visibleText)) return true;
  return page.locator('[role="progressbar"], progress').evaluateAll((nodes) => nodes.some((node) => {
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    const current = Number(node.getAttribute("aria-valuenow") ?? node.value);
    const maximum = Number(node.getAttribute("aria-valuemax") ?? node.max ?? 100);
    return Number.isFinite(current) && Number.isFinite(maximum) && maximum > 0 && current >= maximum;
  })).catch(() => false);
}

async function waitForReelUploadComplete(page, tracker, nextButton, timeoutMs = 30 * 60 * 1000) {
  const deadline = Date.now() + timeoutMs;
  let stableSince = null;
  while (Date.now() < deadline) {
    const nextReady = await nextButton.isVisible().catch(() => false) && await nextButton.isEnabled().catch(() => false);
    const previewReady = await page.locator("video").evaluateAll((nodes) => nodes.some((video) => video.readyState >= 2)).catch(() => false);
    const isBusy = await uploadUiStillActive(page);
    const progressComplete = await reelUploadProgressComplete(page);
    // Meta can leave its final upload/finalize request open after the composer
    // already shows 100% and enables the footer Next button. Do not wait for
    // that transport handle forever when the UI itself confirms completion.
    const ready = nextReady && (previewReady || progressComplete) &&
      (!isBusy || progressComplete) && (tracker.pending.size === 0 || progressComplete);
    if (ready) {
      if (stableSince === null) stableSince = Date.now();
      // Require a quiet interval after the last upload request completes. This
      // prevents an enabled Next button from advancing during a slow transfer.
      // Explicit 100% progress plus an enabled Next is a stronger completion
      // signal than an upload request that Meta keeps pending while finalizing.
      const quietPeriod = progressComplete ? 20000 : tracker.seen ? 20000 : 30000;
      if (Date.now() - stableSince >= quietPeriod) return true;
    } else {
      stableSince = null;
    }
    await page.waitForTimeout(500);
  }
  return false;
}

async function waitForVisibleLocator(page, locators, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const locator of locators) {
      for (let i = 0; i < await locator.count().catch(() => 0); i += 1) {
        const candidate = locator.nth(i);
        if (await candidate.isVisible().catch(() => false) && !await candidate.isDisabled().catch(() => true)) {
          return candidate;
        }
      }
    }
    await page.waitForTimeout(500);
  }
  return null;
}

async function findFooterNextButton(page, scopes = [page, ...page.frames().filter((frame) => frame !== page.mainFrame())]) {
  const candidates = [];
  for (const scope of scopes) {
    const buttons = scope.getByRole("button", { name: /^(next|suivant|التالي)$/i });
    for (let index = 0; index < await buttons.count().catch(() => 0); index += 1) {
      const button = buttons.nth(index);
      if (!await button.isVisible().catch(() => false) || !await button.isEnabled().catch(() => false)) continue;
      const box = await button.boundingBox().catch(() => null);
      if (box) candidates.push({ button, bottom: box.y + box.height, right: box.x + box.width });
    }
  }
  // Meta's thumbnail carousel can also expose a button named Next. The stage
  // control is in the sticky footer, so select the visible candidate nearest
  // the bottom-right corner instead of relying on DOM order.
  candidates.sort((a, b) => b.bottom - a.bottom || b.right - a.right);
  return candidates[0]?.button || null;
}

async function findFooterScheduleButton(scopes) {
  const matches = [];
  for (const scope of scopes) {
    const buttons = scope.getByRole("button", { name: /^(schedule(?: reel| post)?|programmer|planifier|جدولة)$/i });
    for (let index = 0; index < await buttons.count().catch(() => 0); index += 1) {
      const button = buttons.nth(index);
      if (!await button.isVisible().catch(() => false) || !await button.isEnabled().catch(() => false)) continue;
      const box = await button.boundingBox().catch(() => null);
      if (box) matches.push({ button, bottom: box.y + box.height, right: box.x + box.width });
    }
  }
  matches.sort((a, b) => b.bottom - a.bottom || b.right - a.right);
  return matches[0]?.button || null;
}

async function getReelComposerStage(page) {
  return page.evaluate(() => {
    const text = document.body?.innerText || "";
    if (/\bpost to\b|publier sur|النشر على/i.test(text) &&
        /\bmedia\b|médias|الوسائط/i.test(text) &&
        /reel details|détails du reel|تفاصيل الريل/i.test(text)) {
      return "Create";
    }
    // Meta may keep Create highlighted after Next while the Edit form is
    // already visible. The form content is a more reliable stage signal.
    if (/scheduling options|options de programmation|options de planification|share to (?:facebook )?story|partager.{0,20}story|schedule (?:this )?reel|programmer (?:ce )?reel|خيارات الجدولة/i.test(text)) {
      return "Share";
    }
    if (/\bthumbnail\b|\bminiature\b|الصورة المصغرة/i.test(text) &&
        /\btags\b|\bcollaborator\b|mots.clés|collaborateur|العلامات/i.test(text)) {
      return "Edit";
    }
    if (/\baudio\b/i.test(text) && /\bcrop\b|recadrage/i.test(text) &&
        /optimizations|optimisations/i.test(text)) {
      return "Edit";
    }
    const stages = [
      ["Create", /^(?:create|créer|creer|إنشاء)$/i],
      ["Edit", /^(?:edit|modifier|تعديل)$/i],
      ["Share", /^(?:share|partager|مشاركة)$/i],
    ];
    const labels = new Map();
    for (const node of document.querySelectorAll("body *")) {
      if (node.children.length) continue;
      const label = (node.textContent || "").trim();
      const stage = stages.find(([, pattern]) => pattern.test(label))?.[0];
      if (!stage || labels.has(stage)) continue;
      const match = getComputedStyle(node).color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      const blueScore = match ? Number(match[3]) - Number(match[1]) : 0;
      labels.set(stage, blueScore);
    }
    if (!stages.every(([name]) => labels.has(name))) return null;
    const active = stages.map(([name]) => name).filter(name => labels.get(name) > 70);
    return active.length ? active[active.length - 1] : null;
  }).catch(() => null);
}

async function selectInstagramOnlyDestination(page, pageName) {
  if (!pageName) throw new Error("The linked Facebook Page has no identifiable name; refusing cross-posting.");
  const postTo = page.getByRole("combobox", { name: /post to|publier sur|النشر في/i }).first();
  if (!await postTo.count()) throw new Error("Meta Business Suite did not expose the Post to selector for Instagram.");
  await postTo.click();
  const instagram = page.getByRole("checkbox", { name: /instagram/i }).first();
  if (!await instagram.count()) throw new Error("No linked Instagram account was offered in Post to.");
  await instagram.check();
  const facebook = page.getByRole("checkbox", { name: new RegExp(`^${String(pageName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") }).first();
  if (!await facebook.count()) throw new Error("Could not identify the Facebook destination; refusing cross-posting.");
  await facebook.uncheck();
  if (!await instagram.isChecked() || await facebook.isChecked()) {
    throw new Error("Instagram-only destination was not retained; refusing cross-posting.");
  }
  await postTo.click().catch(() => {});
}

async function uploadReel({ videoPath, thumbnailPath, caption, publishAt, accountId, resolvePublishAt, targetPlatform = "facebook" }) {
  if (resolvePublishAt) publishAt = await resolvePublishAt(publishAt);
  const slot = new Date(publishAt || "").getTime();
  if (!Number.isFinite(slot) || slot <= Date.now() + 30 * 60 * 1000) {
    return { ok: false, error: "Facebook Reels require a future schedule more than 30 minutes away." };
  }
  const absolutePath = path.resolve(videoPath);
  if (targetPlatform === "facebook") requireThumbnail(thumbnailPath, "Facebook");
  const expectedPage = getSelectedPage(accountId);
  if (!expectedPage) {
    return { ok: false, error: "No Facebook Page is selected in AutoSocial. Select the target Page before scheduling a Reel." };
  }
  const context = await openContext(accountId);
  let page = null;
  let calendarPage = null;
  let uploadStarted = false;
  let reelId = null;
  let uploadTracker = null;
  try {
    page = await context.newPage();
    await page.goto(facebookHomeUrl(expectedPage.id), { waitUntil: "domcontentloaded" });
    if (/login|checkpoint/i.test(page.url())) throw new Error("Facebook login is required. Open the Facebook login button and sign in first.");
    await assertSelectedPage(page, expectedPage);
    let pageLocale = await managedBrowser.detectPageLocale(page);
    const browserTimezone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone).catch(() => null);
    if (FB_UI_TZ !== "Africa/Casablanca" || browserTimezone !== "Africa/Casablanca") {
      throw new Error(`Facebook schedule timezone mismatch: configured ${FB_UI_TZ}, browser ${browserTimezone || "unknown"}; expected Africa/Casablanca.`);
    }
    const uiScopes = () => [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];

    const composerHeadings = uiScopes().map((scope) => scope.getByRole("heading", { name: /create reel|créer un réel|créer un reel/i }));
    let composerVisible = false;
    for (const heading of composerHeadings) if (await heading.count().catch(() => 0)) { composerVisible = true; break; }
    if (!composerVisible) {
      const reelLabel = /^(create a reel|create reel|reel|créer un réel|créer un reel|créer une reel|إنشاء ريلز?)$/i;
      const directReelButtons = uiScopes().flatMap((scope) => [
        scope.getByRole("button", { name: reelLabel }),
        scope.locator("button, [role='button']").filter({ hasText: reelLabel }),
        scope.getByLabel(reelLabel),
      ]);
      let openedComposer = false;
      // Business Suite can render the Page home before its Create Reel control
      // is attached to the accessibility tree. Wait for the control instead
      // of treating that brief loading gap as a permanent composer failure.
      const directReelButton = await waitForVisibleLocator(page, directReelButtons, 25000);
      if (directReelButton && await clickVisible(page, directReelButton)) {
        openedComposer = true;
      }
      if (!openedComposer) {
        const createButtons = uiScopes().map((scope) => scope.getByRole("button", { name: /^(create|créer|creer|إنشاء)$/i }));
        for (const create of createButtons) {
          if (!await clickVisible(page, create)) continue;
          await page.waitForTimeout(600);
          const reelChoices = uiScopes().flatMap((scope) => [
            scope.getByRole("menuitem", { name: reelLabel }),
            scope.getByRole("button", { name: reelLabel }),
            scope.getByText(reelLabel),
          ]);
          for (const choice of reelChoices) if (await clickVisible(page, choice)) { openedComposer = true; break; }
          if (openedComposer) break;
        }
      }
      if (!openedComposer) throw new Error("Facebook did not expose its Reel composer. Open Business Suite, select the Page, and retry.");
    }
    await assertSelectedPage(page, expectedPage);

    if (targetPlatform === "instagram") {
      await selectInstagramOnlyDestination(page, expectedPage.name);
    }

    // Always use Add Video; the first generic file input may belong to Add Photos.
    const addVideoLabel = /add video|ajouter.{0,16}vidéo|ajouter.{0,16}video|إضافة.{0,12}فيديو/i;
    const addVideoCandidates = uiScopes().flatMap((scope) => [
      scope.getByRole("button", { name: addVideoLabel }),
      scope.locator("button").filter({ hasText: addVideoLabel }),
      scope.locator('[role="button"]').filter({ hasText: addVideoLabel }),
      scope.getByText(addVideoLabel),
    ]);
    const addVideoButton = await waitForVisibleLocator(page, addVideoCandidates, 25000);
    if (!addVideoButton) throw new Error("Meta Business Suite did not finish loading the Reel video picker. The Reel was not uploaded; reopen the Facebook session and try again.");
    const videoInputs = uiScopes().map((scope) => scope.locator('input[type="file"][accept*="video" i], input[type="file"][accept*=".mp4" i], input[type="file"][accept*=".mov" i]'));
    const inputCountBefore = (await Promise.all(uiScopes().map((scope) => scope.locator('input[type="file"]').count()))).reduce((a, b) => a + b, 0);
    uploadTracker = trackVideoUploadRequests(page);
    const chooserPromise = page.waitForEvent("filechooser", { timeout: 5000 }).catch(() => null);
    if (!await clickVisible(page, addVideoButton)) throw new Error("Facebook Reel composer is open but its Add Video control is unavailable.");
    const chooser = await chooserPromise;
    if (chooser) {
      await chooser.setFiles(absolutePath);
      uploadStarted = true;
    } else {
      let fileInput = null;
      for (const candidate of videoInputs) if (await candidate.count()) { fileInput = candidate.last(); break; }
      if (!fileInput) {
        const allInputScopes = uiScopes().map((scope) => scope.locator('input[type="file"]'));
        let totalAfter = 0;
        for (const candidate of allInputScopes) totalAfter += await candidate.count();
        if (totalAfter <= inputCountBefore) throw new Error("Facebook did not open the Reel video picker; refusing to continue.");
        for (const candidate of allInputScopes) {
          if (await candidate.count()) { fileInput = candidate.last(); break; }
        }
      }
      await fileInput.waitFor({ state: "attached", timeout: 10000 });
      await fileInput.setInputFiles(absolutePath);
      uploadStarted = true;
    }
    await page.waitForTimeout(Math.max(config.postDelayMs, 1000));

    for (const scope of uiScopes()) {
      const captionField = scope.locator('[contenteditable="true"], textarea').first();
      if (await captionField.count()) { await captionField.fill(caption || ""); break; }
    }

    // Business Suite may expose an extra intermediate screen before it shows
    // the Share step and its Schedule choice. Stop as soon as that choice is
    // visible; otherwise allow the additional footer Next used by the current
    // composer flow. Share/Publish itself is never clicked.
    const schedulePattern = /^(schedule|schedule for later|schedule this reel|programmer|programmer plus tard|planifier|planifier plus tard|publier plus tard|جدولة)$/i;
    const getScheduleChoices = () => uiScopes().flatMap((scope) => [
      scope.getByRole("radio", { name: /schedule|programmer|planifier|publier plus tard|جدولة/i }),
      scope.getByRole("checkbox", { name: /schedule|programmer|planifier|publier plus tard|جدولة/i }),
      scope.getByLabel(/schedule|programmer|planifier|publier plus tard|جدولة/i),
      scope.getByText(schedulePattern),
    ]);
    let thumbnailSelected = false;
    for (let step = 0; step < 6; step += 1) {
      const currentStage = await getReelComposerStage(page);
      if (currentStage === "Share") break;
      if (currentStage !== "Create" && currentStage !== "Edit") {
        throw new Error("Facebook Reel composer did not expose its active Create/Edit/Share step; refusing to click Next blindly.");
      }
      if (targetPlatform === "facebook" && currentStage === "Edit" && !thumbnailSelected) {
        await uploadCustomCover(page, thumbnailPath, "facebook");
        thumbnailSelected = true;
      }
      const editDetailsBefore = currentStage === "Edit" &&
        /thumbnail|miniature|الصورة المصغرة/i.test(await page.locator("body").innerText().catch(() => ""));
      let enabled = false;
      const uploadReadyDeadline = Date.now() + (currentStage === "Create" ? 30 * 60 * 1000 : 45000);
      let nextButton = null;
      while (Date.now() < uploadReadyDeadline) {
        nextButton = await findFooterNextButton(page, uiScopes());
        enabled = Boolean(nextButton);
        if (enabled) break;
        await page.waitForTimeout(1000);
      }
      if (!enabled) {
        if (currentStage === "Create") throw new Error("Facebook Reel upload did not finish within 30 minutes. Check the connection and the Reel in Business Suite before retrying; no schedule or publish action was taken.");
        throw new Error(`Facebook did not expose footer Next on its ${currentStage} step; no schedule or publish action was taken.`);
      }
      if (currentStage === "Create" && !await waitForReelUploadComplete(page, uploadTracker, nextButton)) {
        throw new Error("Facebook did not confirm that the full Reel finished uploading within 30 minutes. No schedule or publish action was taken.");
      }
      let nextStage = currentStage;
      let editAdvanced = false;
      for (let nextAttempt = 0; nextAttempt < 2; nextAttempt += 1) {
        const footerNext = await findFooterNextButton(page, uiScopes());
        if (!footerNext || !await clickVisible(page, footerNext)) {
          throw new Error("Facebook Next control could not advance the Reel composer; refusing to continue.");
        }
        const transitionDeadline = Date.now() + 30000;
        while (Date.now() < transitionDeadline) {
          nextStage = await getReelComposerStage(page);
          if (currentStage === "Edit" && nextStage === "Edit" && editDetailsBefore) {
            const visibleText = await page.locator("body").innerText().catch(() => "");
            editAdvanced = /optimizations|optimisations|audio|crop|recadrage/i.test(visibleText) &&
              !/thumbnail|miniature|الصورة المصغرة/i.test(visibleText);
            if (editAdvanced) break;
          }
          if ((currentStage === "Create" && ["Edit", "Share"].includes(nextStage)) ||
              (currentStage === "Edit" && nextStage === "Share")) break;
          await page.waitForTimeout(400);
        }
        if (nextStage !== currentStage || editAdvanced) break;
        await page.waitForTimeout(2000);
      }
      if ((nextStage === currentStage && !editAdvanced) || !nextStage) {
        throw new Error(`Facebook Next did not advance from ${currentStage} to the next Reel step within 20 seconds.`);
      }
    }
    if (await getReelComposerStage(page) !== "Share") {
      throw new Error("Facebook Reel composer did not reach Share; refusing to schedule from another step.");
    }
    if (targetPlatform === "facebook" && !thumbnailSelected) {
      throw new Error("Facebook skipped its Thumbnail editor; refusing to schedule the Reel without its cover.");
    }

    // Meta may host the Share composer in a child frame. Page-level locators
    // do not pierce frames, so search the main document and each current frame.
    let scheduleSelected = false;
    const scheduleChoiceDeadline = Date.now() + 45000;
    while (!scheduleSelected && Date.now() < scheduleChoiceDeadline) {
      for (const choice of getScheduleChoices()) {
        if (await clickVisible(page, choice)) { scheduleSelected = true; break; }
      }
      if (!scheduleSelected) await page.waitForTimeout(500);
    }
    if (!scheduleSelected) {
      const controls = await Promise.all(uiScopes().map(async (scope) => {
        const labels = await scope.locator('button,[role="radio"],[role="checkbox"],label').evaluateAll((nodes) =>
          nodes.filter((node) => {
            const rect = node.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          }).map((node) => (node.innerText || node.getAttribute("aria-label") || "").trim()).filter(Boolean).slice(-20)
        ).catch(() => []);
        return `${scope.url?.() || "frame"}: ${labels.join(" | ") || "no controls"}`;
      }));
      throw new Error(`Facebook Share step did not expose a Schedule choice; refusing to publish immediately. ${controls.join(" || ")}`);
    }
    pageLocale = facebookComposerDateLocale(await page.locator("body").innerText().catch(() => ""), pageLocale);

    // These optional controls can be preselected by Business Suite. The user
    // requested a Page Reel, so never also share it to a Story or groups.
    await disableOptionalDistribution(page, /share to facebook story|partager.{0,16}story|مشاركة.{0,18}القصة/i, "Facebook Story sharing");
    await disableOptionalDistribution(page, /share to groups|partager.{0,16}groupes|مشاركة.{0,18}المجموعات/i, "Facebook group sharing");

    if (resolvePublishAt) publishAt = await resolvePublishAt(publishAt);
    const parts = localDateTime(publishAt);
    // Selecting Schedule triggers an animated panel in Business Suite. Wait
    // for the date/time controls before snapshotting the frame scopes.
    const scheduleDatePattern = /^(?:[\p{L}.]+\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+[\p{L}.]+\s+\d{4}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})$/iu;
    const scheduleTimePattern = /^\d{1,2}:\d{2}\s*(?:AM|PM)(?:\s+Africa\/Casablanca)?$/i;
    const schedulePanelDeadline = Date.now() + 15000;
    while (Date.now() < schedulePanelDeadline) {
      let found = false;
      for (const scope of uiScopes()) {
        const date = scope.getByText(scheduleDatePattern).first();
        const time = scope.getByText(scheduleTimePattern).first();
        if (await date.isVisible().catch(() => false) || await time.isVisible().catch(() => false)
          || await findScheduleEditorField([scope], "date") || await findScheduleEditorField([scope], "time")) { found = true; break; }
      }
      if (found) break;
      await page.waitForTimeout(300);
    }
    let scheduleDialog = await findScheduleDialog(uiScopes());
    if (!scheduleDialog && !await findScheduleEditorField(uiScopes(), "date")) {
      // New Business Suite: the footer "Schedule" button opens the "Schedule post" modal.
      const opener = uiScopes().map((scope) => scope.getByRole("button", { name: /^schedule( reel| post)?$|^programmer$|جدولة/i }));
      for (const o of opener) if (await clickVisible(page, o)) break;
      const dlgDeadline = Date.now() + 8000;
      while (!scheduleDialog && Date.now() < dlgDeadline) {
        scheduleDialog = await findScheduleDialog(uiScopes());
        if (!scheduleDialog) await page.waitForTimeout(300);
      }
    }
    // The Schedule post modal can mount after the Share panel exposes its
    // underlying date field. Wait for the modal before using inline controls.
    const modalDeadline = Date.now() + 3000;
    while (!scheduleDialog && Date.now() < modalDeadline) {
      scheduleDialog = await findScheduleDialog(uiScopes());
      if (!scheduleDialog) await page.waitForTimeout(300);
    }
    let scheduleDialogHandled = false;
    if (scheduleDialog) {
      await fillScheduleDialog(page, scheduleDialog, parts, pageLocale);
      scheduleDialogHandled = true;
    }
    if (!scheduleDialogHandled) {
    let dateTimeInput = null;
    let dateInput = null;
    let timeInput = null;
    const scopes = uiScopes();
    const firstVisibleEnabled = async (selector) => {
      for (const scope of uiScopes()) {
        const candidates = scope.locator(selector);
        for (let index = 0; index < await candidates.count().catch(() => 0); index += 1) {
          const candidate = candidates.nth(index);
          if (await candidate.isVisible().catch(() => false) && await candidate.isEnabled().catch(() => false)) return candidate;
        }
      }
      return null;
    };
    dateTimeInput = await firstVisibleEnabled('input[type="datetime-local"]');
    if (!dateTimeInput) {
      dateInput = await firstVisibleEnabled('input[type="date"], input[aria-label*="date" i], input[placeholder*="date" i]');
      timeInput = await firstVisibleEnabled('input[type="time"], input[aria-label*="time" i], input[aria-label*="heure" i], input[placeholder*="time" i], input[placeholder*="heure" i]');
    }
    const [targetYear, targetMonth, targetDay] = parts.date.split("-").map(Number);
    const targetDate = new Date(Date.UTC(targetYear, targetMonth - 1, targetDay, 12));
    const expectedDateLabels = [...new Set([pageLocale, "fr-FR", "en-US", "en-GB", "ar-MA"])].flatMap((locale) => [
      new Intl.DateTimeFormat(locale, { timeZone: FB_UI_TZ, month: "short", day: "numeric", year: "numeric" }).format(targetDate),
      new Intl.DateTimeFormat(locale, { timeZone: FB_UI_TZ, month: "long", day: "numeric", year: "numeric" }).format(targetDate),
      new Intl.DateTimeFormat(locale, { timeZone: FB_UI_TZ, weekday: "short", month: "short", day: "numeric", year: "numeric" }).format(targetDate),
      new Intl.DateTimeFormat(locale, { timeZone: FB_UI_TZ, weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(targetDate),
    ]).map((value) => value.replace(/\s+/g, " ").trim().toLowerCase());
    const targetHour = Number(parts.time.slice(0, 2));
    const targetMinute = parts.time.slice(3, 5);
    const targetPeriod = targetHour >= 12 ? "PM" : "AM";
    const targetTime12 = `${targetHour % 12 || 12}:${targetMinute} ${targetPeriod}`;
    const parseClockTime = (value) => {
      const text = String(value || "").normalize("NFKC")
        .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
        .replace(/\s+/g, " ").trim();
      const match = text.match(/(?:^|\D)(\d{1,2}):(\d{2})\s*(AM|PM)?(?:\b|$)/i);
      if (!match) return null;
      let hour = Number(match[1]);
      const minute = Number(match[2]);
      const period = String(match[3] || "").toUpperCase();
      if (minute > 59 || hour > (period ? 12 : 23) || hour < (period ? 1 : 0)) return null;
      if (period) hour = (hour % 12) + (period === "PM" ? 12 : 0);
      return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    };
    const matchesRequestedTime = (value) => parseClockTime(value) === parts.time;
    const readTimeInput = async (input) => await input.inputValue().catch(async () =>
      await input.evaluate((element) => "value" in element ? String(element.value || "") : String(element.innerText || "")).catch(() => "")
    );
    const writeTimeInput = async (input) => {
      const type = String(await input.getAttribute("type").catch(() => "")).toLowerCase();
      const value = type === "time" ? parts.time : targetTime12;
      await input.fill(value);
      await input.press("Tab").catch(() => {});
      await page.waitForTimeout(400);
      let actual = await readTimeInput(input);
      if (!matchesRequestedTime(actual) && type !== "time") {
        // Meta's masked text field may discard a programmatic fill. Type it as
        // a user would, then blur; Enter can select the unchanged default.
        await input.click({ timeout: 3000 }).catch(() => {});
        await input.press("Control+A").catch(() => {});
        await input.type(value, { delay: 35 }).catch(() => {});
        await input.press("Tab").catch(() => {});
        await page.waitForTimeout(500);
        actual = await readTimeInput(input);
      }
      return { accepted: matchesRequestedTime(actual), actual, type, requested: value };
    };
    // Meta currently renders the selected date/time as ordinary text inputs.
    // Discover them from their current values when native type/labels are absent.
    if (!dateTimeInput && !dateInput) dateInput = await findScheduleEditorField(uiScopes(), "date");
    if (!dateTimeInput && !timeInput) timeInput = await findScheduleEditorField(uiScopes(), "time");
    const dateDisplayPattern = scheduleDatePattern;
    const timeDisplayPattern = /^\d{1,2}:\d{2}\s*(?:AM|PM)(?:\s+Africa\/Casablanca)?$/i;
    const getDisplayedValue = async (scope, pattern) => {
      const locator = scope.getByText(pattern).first();
      return await locator.isVisible().catch(() => false) ? (await locator.innerText().catch(() => "")).trim() : "";
    };
    const dateControls = () => uiScopes().flatMap((scope) => [
      scope.getByRole("button", { name: /select date|choose date|date|calendrier|التاريخ/i }),
      scope.getByText(dateDisplayPattern),
    ]);
    const timeControls = () => uiScopes().flatMap((scope) => [
      scope.getByRole("button", { name: /select time|choose time|time|heure|وقت/i }),
      scope.getByText(timeDisplayPattern),
    ]);
    if (dateTimeInput) {
      await dateTimeInput.fill(parts.date + "T" + parts.time);
      if ((await dateTimeInput.inputValue().catch(() => "")).slice(0, 16) !== parts.date + "T" + parts.time) {
        throw new Error("Facebook did not retain the requested schedule date and time.");
      }
    }
    if (!dateTimeInput) {
      if (dateInput) {
        if (!await repairInlineScheduleDate(page, uiScopes(), dateInput, parts, pageLocale)) {
          throw new Error("Facebook calendar did not commit the requested schedule day.");
        }
      } else {
        let displayed = "";
        for (const scope of uiScopes()) { displayed = await getDisplayedValue(scope, dateDisplayPattern); if (displayed) break; }
        const normalizedDate = displayed.replace(/\s+/g, " ").trim().toLowerCase();
        const targetDateAlreadySelected = expectedDateLabels.includes(normalizedDate) || normalizedDate === parts.date;
        if (!targetDateAlreadySelected) {
          let opened = false;
          for (const control of dateControls()) { if (await clickVisible(page, control)) { opened = true; break; } }
          let dateAccepted = false;
          if (opened) {
            await page.waitForTimeout(500);
            for (const scope of uiScopes()) {
              if (await selectFacebookCalendarDayOnly(page, scope, parts, pageLocale)) {
                dateAccepted = true;
                break;
              }
            }
            dateInput = await findScheduleEditorField(uiScopes(), "date");
            if (dateInput && !dateAccepted) {
              dateAccepted = await repairInlineScheduleDate(page, uiScopes(), dateInput, parts, pageLocale);
              if (!dateAccepted) throw new Error("Facebook calendar did not accept the requested schedule day.");
            } else if (!dateAccepted) {
              // Some Meta builds render a calendar grid with day buttons instead
              // of an editable field. Select only a full label for the exact date.
              const exactDateNames = [...new Set([parts.date, ...expectedDateLabels])];
              const exactDatePattern = new RegExp(exactDateNames
                .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
                .join("|"), "i");
              for (const scope of uiScopes()) {
                const options = [
                  scope.getByRole("button", { name: exactDatePattern }),
                  scope.getByRole("gridcell", { name: exactDatePattern }),
                  scope.getByRole("option", { name: exactDatePattern }),
                  scope.getByText(exactDatePattern),
                ];
                for (const option of options) {
                  if (await clickVisible(page, option)) { dateAccepted = true; break; }
                }
                if (dateAccepted) break;
              }
            }
          }
          if (!opened || !dateAccepted) {
            throw new Error(`Could not select the requested Facebook Reel date (${parts.date}). Visible date: ${displayed || "none"}.`);
          }
        }
      }

      timeInput = await findScheduleEditorField(uiScopes(), "time") || timeInput;
      let timeAccepted = false;
      let observedTime = "";
      const modalBeforeTime = await findScheduleDialog(uiScopes());
      if (modalBeforeTime) {
        await fillScheduleDialog(page, modalBeforeTime, parts, pageLocale);
        scheduleDialogHandled = true;
        timeAccepted = true;
      }
      if (!timeAccepted) for (const scope of uiScopes()) {
        if (!await writeScheduleSpinTime(scope, targetHour % 12 || 12, targetMinute, targetPeriod)) continue;
        observedTime = await readDialogSpinTime(scope) || "";
        timeAccepted = observedTime === parts.time;
        break;
      }
      if (!timeAccepted && timeInput) {
        const result = await writeTimeInput(timeInput);
        timeAccepted = result.accepted;
        observedTime = result.actual;
      }
      if (!timeAccepted) {
        let displayed = "";
        for (const scope of uiScopes()) { displayed = await getDisplayedValue(scope, timeDisplayPattern); if (displayed) break; }
        if (matchesRequestedTime(displayed)) timeAccepted = true;
        if (!timeAccepted) {
          let opened = false;
          for (const control of timeControls()) { if (await clickVisible(page, control)) { opened = true; break; } }
          if (opened) {
            await page.waitForTimeout(250);
            timeInput = await findScheduleEditorField(uiScopes(), "time");
            if (timeInput) {
              const result = await writeTimeInput(timeInput);
              timeAccepted = result.accepted;
              observedTime = result.actual;
            }
          }
        }
      }
      if (!timeAccepted) {
        // Opening the time control can create the Schedule post modal only at
        // this point. Use its three spinbuttons, then Save, before continuing.
        const openedDialog = await findScheduleDialog(uiScopes());
        if (openedDialog) {
          await fillScheduleDialog(page, openedDialog, parts, pageLocale);
          scheduleDialogHandled = true;
        } else {
          throw new Error(`Facebook did not retain the requested schedule time (${targetTime12} Africa/Casablanca); field showed "${observedTime || "unavailable"}".`);
        }
      }
    }

    if (!scheduleDialogHandled) {
    let finalDateValue = dateTimeInput
      ? (await dateTimeInput.inputValue().catch(() => "")).slice(0, 10)
      : dateInput
        ? await dateInput.inputValue().catch(() => "")
        : await (async () => { for (const scope of uiScopes()) { const value = await getDisplayedValue(scope, dateDisplayPattern); if (value) return value; } return ""; })();
    if (!dialogDateValueMatches(finalDateValue, parts, pageLocale)) {
      const repaired = !dateTimeInput && await repairInlineScheduleDate(page, uiScopes(), dateInput, parts, pageLocale);
      if (!repaired) {
        throw new Error(`Facebook schedule date remained "${finalDateValue || "unavailable"}" instead of ${parts.date}; refusing to schedule.`);
      }
      finalDateValue = await (async () => {
        const field = await findScheduleEditorField(uiScopes(), "date") || dateInput;
        if (field) return await field.inputValue().catch(() => "");
        for (const scope of uiScopes()) {
          const value = await getDisplayedValue(scope, dateDisplayPattern);
          if (value) return value;
        }
        return "";
      })();
      if (!dialogDateValueMatches(finalDateValue, parts, pageLocale)) {
        throw new Error(`Facebook date picker did not commit ${parts.date}; refusing to schedule.`);
      }
    }
    let finalTimeValue = dateTimeInput
      ? (await dateTimeInput.inputValue().catch(() => "")).slice(11, 16)
      : timeInput
        ? await readTimeInput(timeInput)
        : await (async () => { for (const scope of uiScopes()) { const value = await getDisplayedValue(scope, timeDisplayPattern); if (value) return value; } return ""; })();
    if (!matchesRequestedTime(finalTimeValue)) {
      const bodyText = await page.locator("body").innerText().catch(() => "");
      finalTimeValue = inlineScheduleTimeFromText(bodyText);
    }
    if (!matchesRequestedTime(finalTimeValue)) {
      throw new Error(`Facebook schedule time remained "${finalTimeValue || "unavailable"}" instead of ${parts.time}; refusing to schedule.`);
    }
    }

    }

    // Only the explicit Schedule action is allowed. Publish / Share buttons are never clicked.
    if (targetPlatform === "instagram") {
      await selectInstagramOnlyDestination(page, expectedPage.name);
    }
    const scheduleButton = await findFooterScheduleButton(uiScopes());
    await page.screenshot({ path: path.resolve(config.projectRoot, "last-facebook-schedule-before.png"), fullPage: false }).catch(() => {});
    if (!scheduleButton || !await clickVisible(page, scheduleButton)) {
      throw new Error("Facebook footer Schedule button was unavailable; refusing immediate publication.");
    }
    // Keep the composer open while Meta saves. Navigating it away after a
    // fixed four-second delay can cancel a still-pending Schedule request.
    const saveDeadline = Date.now() + 30000;
    let scheduleAccepted = false;
    while (Date.now() < saveDeadline) {
      const confirmation = await page.locator('body').innerText().catch(() => '');
      if (hasReelScheduledConfirmation(confirmation)) {
        scheduleAccepted = true;
        break;
      }
      if (await getReelComposerStage(page) !== "Share") break;
      await page.waitForTimeout(500);
    }
    await page.screenshot({ path: path.resolve(config.projectRoot, "last-facebook-schedule-after.png"), fullPage: false }).catch(() => {});
    reelId = getReelId(page);
    if (scheduleAccepted) {
      // Meta accepted the schedule. Its Scheduled posts list may lag until
      // processing finishes; verify this Reel after the next one is submitted.
      return { ok: true, uploaded: true, scheduled: true, publishAt,
        platformPostId: reelId, postUrl: null, platformState: "schedule_accepted", thumbnailSelected };
    }
    calendarPage = await context.newPage();
    await calendarPage.goto(facebookScheduledPostsUrl(expectedPage.id), { waitUntil: "domcontentloaded" });
    await calendarPage.waitForTimeout(2500);
    const titleKey = String(caption || "").trim().split(/\r?\n/)[0].slice(0, 24);
    const verificationDeadline = Date.now() + 45000;
    let verified = false;
    while (Date.now() < verificationDeadline) {
      const match = await matchScheduledReelWithoutOpeningDetails(calendarPage, titleKey, publishAt, pageLocale);
      if (match.found) {
        reelId ||= match.reelId;
        verified = true;
        break;
      }
      await calendarPage.waitForTimeout(5000);
      if (Date.now() < verificationDeadline) await calendarPage.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    }
    if (!verified) {
      throw new Error("The Reel did not appear in Facebook's Scheduled posts list; automatic re-upload is disabled.");
    }
    return { ok: true, uploaded: true, scheduled: true, publishAt, platformPostId: reelId, postUrl: null, platformState: "scheduled_verified", thumbnailSelected };
  } catch (error) {
    if (page && uploadStarted) {
      const confirmationText = await page.locator('[role="dialog"]:visible').allInnerTexts().catch(() => []);
      const bodyText = await page.locator("body").innerText().catch(() => "");
      if (confirmationText.some(text => confirmedReelScheduleAfterError(text, bodyText, publishAt))) {
        return { ok: true, uploaded: true, scheduled: true, publishAt,
          platformPostId: reelId || getReelId(page), postUrl: null, platformState: "schedule_accepted", thumbnailSelected };
      }
    }
    const screenshotPath = path.resolve(config.projectRoot, "last-facebook-upload-error.png");
    if (page) await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
    if (page && /schedule|time|date|next/i.test(error.message)) {
      const controls = await page.evaluate(() => ({
        dialogs: [...document.querySelectorAll('[role="dialog"]')].filter(n => n.getBoundingClientRect().width)
          .map(n => ({ text: n.innerText.slice(0, 500), inputs: [...n.querySelectorAll("input")].map(i => ({
            label: i.getAttribute("aria-label"), placeholder: i.getAttribute("placeholder"),
            value: i.value, now: i.getAttribute("aria-valuenow"), text: i.getAttribute("aria-valuetext")
          })) })),
        visibleButtons: [...document.querySelectorAll('button,[role="button"]')]
          .filter(n => n.getBoundingClientRect().width && n.getBoundingClientRect().height)
          .map(n => (n.innerText || n.getAttribute("aria-label") || "").trim()).filter(Boolean).slice(-30),
        visibleInputs: [...document.querySelectorAll('input')]
          .filter(n => n.getBoundingClientRect().width && n.getBoundingClientRect().height)
          .map(n => ({ label: n.getAttribute("aria-label"), placeholder: n.getAttribute("placeholder"),
            type: n.type, value: n.value })).slice(-15),
      })).catch(() => null);
      if (controls) fs.writeFileSync(path.resolve(config.projectRoot, "last-facebook-controls.json"), JSON.stringify(controls, null, 2));
    }
    return { ok: false, uploaded: uploadStarted, platformPostId: reelId || (page ? getReelId(page) : null), error: error.message, screenshotPath };
  } finally {
    if (calendarPage) await calendarPage.close().catch(() => {});
    if (page) await page.close().catch(() => {});
  }
}

async function verifyScheduledReel({ accountId, videoId }) {
  const context = await openContext(accountId);
  const page = await context.newPage();
  try {
    const selectedPage = getSelectedPage(accountId);
    await page.goto(facebookScheduledPostsUrl(selectedPage?.id), { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5000);
    let row = await findFacebookReelRow(page, videoId);
    if (row) {
      const queueItem = db.getQueue().find(item =>
        item.platform === "facebook" && String(item.platformPostId) === String(videoId));
      const expected = queueItem?.acceptedPublishAt || queueItem?.slotTime || null;
      const pageLocale = await managedBrowser.detectPageLocale(page);
      const rowText = await row.innerText().catch(() => "");
      return {
        exists: true, isScheduled: true, isPublic: false,
        scheduledPublishTime: expected && scheduledRowMatchesLocalTime(rowText, expected, pageLocale) ? expected : null,
        permalinkUrl: null,
      };
    }
    const publishedUrl = new URL("https://business.facebook.com/latest/posts/published_posts");
    if (selectedPage?.id) publishedUrl.searchParams.set("asset_id", selectedPage.id);
    await page.goto(publishedUrl.toString(), { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5000);
    row = await findFacebookReelRow(page, videoId);
    return { exists: Boolean(row), isScheduled: false, isPublic: Boolean(row), scheduledPublishTime: null, permalinkUrl: null };
  } finally {
    await page.close().catch(() => {});
  }
}

module.exports = {
  startLoginSession,
  getLoginSessionStatus,
  closeLoginSession,
  uploadReel,
  verifyScheduledReel,
  verifyScheduledReelsByCaption,
  __test: { reelUploadProgressComplete, waitForReelUploadComplete, findFooterNextButton, findFooterScheduleButton, getReelComposerStage, findScheduleDialog, fillScheduleDialog, scheduledRowMatchesLocalTime, matchScheduledReelWithoutOpeningDetails, hasReelScheduledConfirmation, confirmedReelScheduleAfterError, facebookComposerDateLocale, repairInlineScheduleDate, inlineScheduleTimeFromText, dialogDateValueMatches, localDateTime, selectFacebookCalendarDayOnly },
};
