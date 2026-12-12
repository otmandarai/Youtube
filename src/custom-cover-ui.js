const fs = require("fs");
const path = require("path");

const COVER_WORDS = /thumbnail|cover|miniature|couverture|الصورة المصغرة|الغلاف/i;
const EDIT_COVER = /edit (?:cover|thumbnail)|change (?:cover|thumbnail)|select cover|choose (?:a )?(?:cover|thumbnail)|modifier (?:la )?(?:miniature|couverture)|changer (?:la )?(?:miniature|couverture)|اختيار (?:صورة )?الغلاف|تعديل (?:صورة )?الغلاف/i;
const UPLOAD_IMAGE = /upload (?:an? )?(?:image|photo|cover|thumbnail)|add (?:an? )?(?:image|photo|cover)|importer (?:une? )?(?:image|photo|miniature|couverture)|téléverser (?:une? )?(?:image|photo)|تحميل (?:صورة|غلاف)|رفع (?:صورة|غلاف)/i;
const CONFIRM_COVER = /^(save|confirm|apply|done|enregistrer|confirmer|appliquer|terminé|terminer|حفظ|تأكيد|تم)$/i;

function requireThumbnail(thumbnailPath, platform) {
  if (!thumbnailPath || !fs.existsSync(thumbnailPath) || !/\.jpe?g$/i.test(thumbnailPath)) {
    throw new Error(`${platform} thumbnail JPG is missing; video upload was not started.`);
  }
  return path.resolve(thumbnailPath);
}

async function findImageInput(scopes, platform) {
  for (const scope of scopes) {
    const inputs = scope.locator('input[type="file"]');
    const details = await inputs.evaluateAll(nodes => nodes.map((node, index) => {
      let ancestor = node.parentElement;
      let context = "";
      for (let level = 0; level < 4 && ancestor; level++, ancestor = ancestor.parentElement) {
        context += ` ${(ancestor.textContent || ancestor.getAttribute("aria-label") || "").slice(0, 250)}`;
      }
      return { index, accept: node.getAttribute("accept") || "", context };
    })).catch(() => []);
    const candidates = details.filter(item => /image|\.jpe?g|\.png/i.test(item.accept));
    const match = candidates.find(item => COVER_WORDS.test(item.context) &&
      !/add photos|ajouter des photos|إضافة صور/i.test(item.context));
    if (match) return inputs.nth(match.index);
  }
  return null;
}

async function clickForCoverFile(page, scopes, platform) {
  if (platform === "facebook") {
    // Business Suite first switches to the Upload image tab, then shows a
    // separate blue Upload image control inside the Thumbnail section.
    const imageLabel = /^(upload image|importer une image|téléverser une image|رفع صورة|تحميل صورة)$/i;
    for (const scope of scopes) {
      const thumbnail = scope.getByText(/^(thumbnail|miniature|الصورة المصغرة)$/i).first();
      if (!await thumbnail.isVisible().catch(() => false)) continue;
      const controls = scope.getByText(imageLabel);
      if (!await controls.first().isVisible().catch(() => false)) continue;
      await controls.first().click({ timeout: 5000 });
      await page.waitForTimeout(300);
      const uploadControls = scope.getByText(imageLabel);
      const count = await uploadControls.count().catch(() => 0);
      if (count < 2) continue;
      const blueUpload = uploadControls.last();
      if (!await blueUpload.isVisible().catch(() => false)) continue;
      const chooserPromise = page.waitForEvent("filechooser", { timeout: 2500 }).catch(() => null);
      await blueUpload.click({ timeout: 5000 });
      const chooser = await chooserPromise;
      if (chooser) return chooser;
      if (await findImageInput(scopes, platform)) return null;
    }
  }
  if (platform === "youtube") {
    // Studio labels the image tile "Upload file" beneath "Thumbnail".
    // Require that surrounding section so it cannot select the video picker.
    const uploadFile = /^(upload file|importer un fichier|téléverser un fichier|رفع ملف|تحميل ملف)$/i;
    for (const scope of scopes) {
      const tiles = scope.getByText(uploadFile);
      for (let index = 0; index < await tiles.count().catch(() => 0); index += 1) {
        const tile = tiles.nth(index);
        if (!await tile.isVisible().catch(() => false)) continue;
        const sectionText = await tile.evaluate(node => {
          let ancestor = node;
          for (let level = 0; level < 6 && ancestor; level++, ancestor = ancestor.parentElement) {
            const text = (ancestor.innerText || ancestor.textContent || "").slice(0, 700);
            if (/thumbnail|miniature|الصورة المصغرة/i.test(text)) return text;
          }
          return "";
        }).catch(() => "");
        if (!COVER_WORDS.test(sectionText)) continue;
        const chooserPromise = page.waitForEvent("filechooser", { timeout: 2500 }).catch(() => null);
        await tile.click({ timeout: 5000 });
        const chooser = await chooserPromise;
        if (chooser) return chooser;
        if (await findImageInput(scopes, platform)) return null;
      }
    }
  }
  for (const pattern of [EDIT_COVER, UPLOAD_IMAGE, COVER_WORDS]) {
    for (const scope of scopes) {
      if (pattern === UPLOAD_IMAGE) {
        const dialogs = scope.getByRole("dialog");
        for (let index = 0; index < await dialogs.count().catch(() => 0); index++) {
          const dialog = dialogs.nth(index);
          if (!COVER_WORDS.test(await dialog.innerText().catch(() => ""))) continue;
          const uploadPattern = /^(upload|importer|téléverser|رفع|تحميل)$/i;
          const uploadButtons = [
            dialog.getByRole("button", { name: uploadPattern }).first(),
            dialog.locator('[role="button"],label').filter({ hasText: uploadPattern }).first()
          ];
          const upload = (await uploadButtons[0].isVisible().catch(() => false)) ? uploadButtons[0] : uploadButtons[1];
          if (!await upload.isVisible().catch(() => false)) continue;
          const chooserPromise = page.waitForEvent("filechooser", { timeout: 2500 }).catch(() => null);
          await upload.click({ timeout: 5000 });
          const chooser = await chooserPromise;
          if (chooser) return chooser;
          if (await findImageInput(scopes, platform)) return null;
        }
      }
      const candidates = [
        scope.getByRole("button", { name: pattern }),
        scope.locator('[role="button"],label').filter({ hasText: pattern }),
      ];
      for (const group of candidates) {
        for (let index = 0; index < await group.count().catch(() => 0); index++) {
          const control = group.nth(index);
          if (!await control.isVisible().catch(() => false)) continue;
          const chooserPromise = page.waitForEvent("filechooser", { timeout: 2500 }).catch(() => null);
          await control.click({ timeout: 5000 });
          const chooser = await chooserPromise;
          if (chooser) return chooser;
          if (await findImageInput(scopes, platform)) return null;
        }
      }
    }
  }
  return null;
}

async function confirmCoverEditor(scopes, platform) {
  for (const scope of scopes) {
    const dialogs = scope.getByRole("dialog");
    for (let index = 0; index < await dialogs.count().catch(() => 0); index++) {
      const dialog = dialogs.nth(index);
      if (!await dialog.isVisible().catch(() => false)) continue;
      if (!COVER_WORDS.test(await dialog.innerText().catch(() => ""))) continue;
      const button = dialog.getByRole("button", { name: CONFIRM_COVER }).last();
      if (await button.isVisible().catch(() => false) && await button.isEnabled().catch(() => false)) {
        await button.click({ timeout: 10000 });
        return;
      }
    }
  }
  // TikTok's cover cropper may be an overlay without role="dialog".
  // On YouTube, the global Save button commits the video, so never click it.
  if (platform !== "tiktok") return;
  for (const scope of scopes) {
    const button = scope.getByRole("button", { name: CONFIRM_COVER }).last();
    if (await button.isVisible().catch(() => false) && await button.isEnabled().catch(() => false)) {
      await button.click({ timeout: 10000 });
      return;
    }
  }
}

async function uploadCustomCover(page, thumbnailPath, platform) {
  const absolutePath = requireThumbnail(thumbnailPath, platform);
  const scopes = [page, ...page.frames().filter(frame => frame !== page.mainFrame())];
  const deadline = Date.now() + 30000;
  let input = platform === "facebook" ? null : await findImageInput(scopes, platform);
  let chooser = null;
  while (!input && !chooser && Date.now() < deadline) {
    chooser = await clickForCoverFile(page, scopes, platform);
    input = await findImageInput(scopes, platform);
    if (!input && !chooser) await page.waitForTimeout(700);
  }
  if (chooser) await chooser.setFiles(absolutePath);
  else if (input) await input.setInputFiles(absolutePath);
  else throw new Error(`${platform} did not expose a custom cover image picker; refusing to schedule without its thumbnail.`);

  const expectedName = path.basename(absolutePath);
  const retained = !chooser && input ? await input.evaluate((node, name) =>
    Array.from(node.files || []).some(file => file.name === name), expectedName).catch(() => false) : true;
  if (!retained) {
    const visibleName = await page.locator("body").innerText().then(text => text.includes(expectedName)).catch(() => false);
    if (!visibleName) throw new Error(`${platform} did not retain the selected thumbnail file.`);
  }
  await page.waitForTimeout(1200);
  await confirmCoverEditor(scopes, platform);
  const errorText = await page.locator("body").innerText().catch(() => "");
  if (/invalid (?:cover|thumbnail|image)|unsupported (?:cover|thumbnail|image)|image upload failed|échec.*(?:miniature|image)|فشل.*(?:الغلاف|الصورة)/i.test(errorText)) {
    throw new Error(`${platform} rejected the custom thumbnail.`);
  }
  return { selected: true, fileName: expectedName };
}

module.exports = { uploadCustomCover, requireThumbnail, __test: { findImageInput } };
