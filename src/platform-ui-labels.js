// Localized third-party platform labels used only for browser automation selectors.
const LABELS = {
  create: ["create", "erstellen"],
  instagramPostFormat: ["post", "beitrag"],
  instagramReelFormat: ["reel", "reels"],
  instagramUploadTrigger: ["from computer", "select from computer", "vom computer", "ausw\u00e4hlen"],
  next: ["next", "weiter"],
  captionAttribute: ["caption", "beschreib"],
  share: ["share", "post", "publish", "teilen", "posten"],
  posted: ["shared", "posted", "geteilt", "ver\u00f6ffentlicht", "beitrag wurde geteilt"],
  error: ["error", "failed", "couldn't", "fehler", "nicht m\u00f6glich", "konnte nicht"],

  youtubeCreate: ["create", "erstellen", "cr\u00e9er", "creer"],
  youtubeUploadVideo: [
    "upload videos", "upload video", "videos hochladen", "video hochladen",
    "mettre en ligne des vid\u00e9os", "mettre en ligne des videos", "mettre en ligne une vid\u00e9o",
    "mettre en ligne une video", "importer des vid\u00e9os", "importer des videos", "importer une vid\u00e9o",
    "t\u00e9l\u00e9verser des vid\u00e9os", "televerser des videos", "t\u00e9l\u00e9verser une vid\u00e9o",
  ],
  youtubeSelectFiles: ["select files", "dateien ausw\u00e4hlen", "s\u00e9lectionner des fichiers", "selectionner des fichiers"],
  youtubeTitleAttribute: ["title", "titel", "titre"],
  youtubeDescriptionAttribute: ["description", "beschreibung"],
  youtubeNotMadeForKids: [
    "not made for kids",
    "nicht fur kinder",
    "nicht f\u00fcr kinder",
    "nicht speziell fur kinder",
    "nicht speziell f\u00fcr kinder",
  ],
  youtubePublic: ["public", "\u00f6ffentlich"],
  youtubeSchedule: [
    "schedule", "schedule video", "programmer", "programmer la vidéo", "programmer la video",
    "planifier", "planifier la vidéo", "planifier la video", "جدولة", "جدولة الفيديو",
  ],
  youtubePublish: ["publish", "ver\u00f6ffentlichen"],
  youtubeSave: ["save", "speichern"],
  youtubePublished: ["published", "processing", "ver\u00f6ffentlicht", "verarbeitet"],

  tiktokSearchSounds: ["Search sounds", "Sounds suchen"],
  tiktokEdit: ["edit", "bearbeiten"],
  tiktokSounds: ["sound", "sounds", "audio"],
  tiktokText: ["text"],
  tiktokSave: ["Save", "Speichern"],
  tiktokCancel: ["Cancel", "Abbrechen"],
  tiktokShortContentCheck: ["short content check", "kurze inhaltsprufung", "kurze inhaltspr\u00fcfung"],
  tiktokEnable: ["enable", "turn on", "allow", "ok", "einschalten", "aktivieren"],
  tiktokContinue: ["got it", "continue", "verstanden", "weiter", "fortfahren"],
  tiktokLater: ["later", "not now", "skip", "spater", "spaeter", "sp\u00e4ter"],
  tiktokClose: ["cancel", "close", "abbrechen", "schliessen", "schlie\u00dfen"],
  tiktokPublish: ["publish", "post", "ver\u00f6ffentlichen", "veroeffentlichen", "publicar", "publier", "pubblica"],
  tiktokPublished: [
    "published",
    "posted",
    "success",
    "scheduled",
    "ver\u00f6ffentlicht",
    "veroeffentlicht",
    "erfolgreich",
    "geplant",
    "zur prufung eingereicht",
    "zur pr\u00fcfung eingereicht",
  ],
  tiktokFailed: [
    "failed",
    "error",
    "could not",
    "retry",
    "nicht moglich",
    "nicht m\u00f6glich",
    "fehlgeschlagen",
    "erneut versuchen",
  ],
  tiktokConfirm: [
    "publish",
    "post",
    "confirm",
    "continue",
    "ver\u00f6ffentlichen",
    "veroeffentlichen",
    "best\u00e4tigen",
    "bestaetigen",
    "fortfahren",
  ],
};

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function terms(...keys) {
  return keys.flatMap((key) => LABELS[key] || []);
}

function pattern(...keys) {
  const values = terms(...keys);
  if (values.length === 0) {
    throw new Error(`No platform UI labels configured for: ${keys.join(", ")}`);
  }
  return new RegExp(values.map(escapeRegExp).join("|"), "i");
}

function textSelector(selector, ...keys) {
  return terms(...keys)
    .map((value) => `${selector}:has-text("${value.replace(/"/g, '\\"')}")`)
    .join(", ");
}

function attrSelector(selector, attr, ...keys) {
  return terms(...keys)
    .map((value) => `${selector}[${attr}*="${value.replace(/"/g, '\\"')}" i]`)
    .join(", ");
}

module.exports = {
  attrSelector,
  pattern,
  terms,
  textSelector,
};
