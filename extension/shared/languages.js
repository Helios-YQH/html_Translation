/**
 * Languages offered by the translation UI. The code is sent to the model as
 * a label; names are also used to tell the model which language to produce.
 */
export const LANGUAGES = Object.freeze([
  { code: "zh-CN", name: "简体中文", english: "Simplified Chinese", flag: "中" },
  { code: "zh-TW", name: "繁體中文", english: "Traditional Chinese", flag: "繁" },
  { code: "en", name: "English", english: "English", flag: "EN" },
  { code: "ja", name: "日本語", english: "Japanese", flag: "日" },
  { code: "ko", name: "한국어", english: "Korean", flag: "한" },
  { code: "fr", name: "Français", english: "French", flag: "FR" },
  { code: "de", name: "Deutsch", english: "German", flag: "DE" },
  { code: "es", name: "Español", english: "Spanish", flag: "ES" },
  { code: "ru", name: "Русский", english: "Russian", flag: "RU" },
  { code: "pt", name: "Português", english: "Portuguese", flag: "PT" }
]);

export const DEFAULT_LANGUAGE = "zh-CN";

export function getLanguage(code) {
  return LANGUAGES.find((language) => language.code === code) || LANGUAGES[0];
}

export function languageLabel(code) {
  const language = getLanguage(code);
  return `${language.name} (${language.code})`;
}

export function isSupportedLanguage(code) {
  return LANGUAGES.some((language) => language.code === code);
}
