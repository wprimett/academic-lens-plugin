/* eslint-disable no-undef, no-restricted-globals */
/**
 * Script for Academic Lens pane in Zotero's Preferences window.
 * Registered via scripts option in Zotero.PreferencePanes.register() (Beaver pattern).
 */
document.addEventListener("command", (event) => {
  const target = event.target;
  if (!target || target.id !== "al-open-settings-btn") {
    return;
  }

  let zoteroObj = (typeof Zotero !== "undefined" && Zotero) || window.opener?.Zotero || window.Zotero || null;
  if (!zoteroObj) {
    try {
      if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.importESModule === "function") {
        zoteroObj = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs")?.Zotero || null;
      }
    } catch (_) {}
  }

  try {
    const al = zoteroObj?.AcademicLens || window.opener?.Zotero?.AcademicLens;
    if (al && typeof al.openSettingsWindow === "function") {
      al.openSettingsWindow(window);
    }
  } catch (err) {
    if (zoteroObj && typeof zoteroObj.logError === "function") zoteroObj.logError(err);
  }
});
