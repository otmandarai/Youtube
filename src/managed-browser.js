const fs = require("fs/promises");
const { chromium } = require("playwright");
const { config } = require("./config");
const { getActiveAccount, getPlatformProfileDir } = require("./account-manager");

let context = null;
let accountId = null;
let launchPromise = null;
let dashboardPage = null;
const tabs = new Map();

async function getProfileDir(targetAccountId) {
  // Reuse YouTube's existing profile where possible, and keep both platforms
  // in the same persistent Chrome profile from now on.
  return getPlatformProfileDir("youtube", targetAccountId);
}

async function getContext(targetAccountId) {
  const activeAccount = targetAccountId || (await getActiveAccount()).id;
  if (context && accountId === activeAccount && !context.browser()?.isConnected?.()) {
    context = null;
    accountId = null;
  }
  if (context && accountId !== activeAccount) {
    await closeAll();
  }
  if (context) return context;
  if (launchPromise) return launchPromise;

  launchPromise = (async () => {
    const profileDir = await getProfileDir(activeAccount);
    await fs.mkdir(profileDir, { recursive: true });
    const options = {
      headless: false,
      // Use the real maximized window size so sticky platform footers and
      // bottom Schedule controls are not placed below a fixed viewport.
      viewport: null,
      locale: config.browserLocale,
      timezoneId: "Africa/Casablanca",
      args: ["--disable-blink-features=AutomationControlled", "--start-maximized"],
    };
    let opened;
    try {
      opened = await chromium.launchPersistentContext(profileDir, { ...options, channel: "chrome" });
    } catch (chromeError) {
      try {
        opened = await chromium.launchPersistentContext(profileDir, options);
      } catch (bundledError) {
        throw new Error("Could not open Chrome or Playwright Chromium. " + chromeError.message + " / " + bundledError.message);
      }
    }
    await opened.addInitScript(() => {
      const host = location.hostname.toLowerCase();
      const isTargetPlatform =
        host === "youtube.com" || host.endsWith(".youtube.com") ||
        host === "facebook.com" || host.endsWith(".facebook.com");
      if (!isTargetPlatform) return;
      const applyAutomationZoom = () => {
        if (document.documentElement) {
          document.documentElement.style.setProperty("zoom", "67%", "important");
        }
      };
      applyAutomationZoom();
      document.addEventListener("DOMContentLoaded", applyAutomationZoom, { once: true });
    });
    context = opened;
    accountId = activeAccount;
    opened.on("close", () => {
      if (context === opened) {
        context = null;
        accountId = null;
        dashboardPage = null;
        tabs.clear();
      }
    });
    return opened;
  })();
  try {
    return await launchPromise;
  } finally {
    launchPromise = null;
  }
}

async function openPlatform(platform, url, targetAccountId) {
  const shared = await getContext(targetAccountId);
  let page = tabs.get(platform);
  if (!page || page.isClosed()) {
    const source = dashboardPage && !dashboardPage.isClosed() ? dashboardPage : (shared.pages()[0] || await shared.newPage());
    const popupPromise = source.waitForEvent("popup", { timeout: 5000 });
    await source.evaluate((targetUrl) => window.open(targetUrl, "_blank"), url);
    page = await popupPromise;
    await page.bringToFront().catch(() => {});
  } else {
    await page.bringToFront();
    await page.goto(url, { waitUntil: "domcontentloaded" });
  }
  tabs.set(platform, page);
  return { ok: true, alreadyOpen: false, url: page.url() };
}

async function getPlatformStatus(platform, targetAccountId) {
  const shared = context && (!targetAccountId || targetAccountId === accountId) ? context : null;
  const page = tabs.get(platform);
  return { open: Boolean(shared && page && !page.isClosed()), context: shared };
}

async function closePlatform(platform) {
  const page = tabs.get(platform);
  tabs.delete(platform);
  if (page && !page.isClosed()) await page.close().catch(() => {});
  return { ok: true, alreadyClosed: !page || page.isClosed() };
}

async function openDashboard(url) {
  const shared = await getContext();
  const pages = shared.pages();
  let page = pages.find((candidate) => candidate.url().startsWith(url));
  if (!page) page = pages[0] || await shared.newPage();
  dashboardPage = page;
  await page.goto(url, { waitUntil: "domcontentloaded" });
  return page;
}

async function closeAll() {
  const old = context;
  context = null;
  accountId = null;
  dashboardPage = null;
  tabs.clear();
  if (old) await old.close().catch(() => {});
}

/**
 * Detects the active UI locale of the given Playwright page, preferring
 * document.documentElement.lang, then navigator.language, then config.browserLocale.
 */
async function detectPageLocale(page) {
  try {
    const detected = await page.evaluate(() => {
      const htmlLang = (document.documentElement?.lang || "").trim();
      const navLang = (navigator.language || "").trim();
      const intlLocale = (() => {
        try { return Intl.DateTimeFormat().resolvedOptions().locale || ""; } catch { return ""; }
      })();
      return htmlLang || navLang || intlLocale || "";
    });
    if (detected) return detected;
  } catch {
    // Fall back to configured browser locale if page evaluation fails.
  }
  return config.browserLocale || "en-US";
}

module.exports = { getContext, getProfileDir, openPlatform, getPlatformStatus, closePlatform, openDashboard, closeAll, detectPageLocale };
