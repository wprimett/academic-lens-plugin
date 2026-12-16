/* eslint-disable no-undef */

var chromeHandle;

function resolveZotero() {
  if (typeof Zotero !== "undefined" && Zotero) {
    return Zotero;
  }
  try {
    if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.importESModule === "function") {
      const mod = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");
      if (mod && mod.Zotero) return mod.Zotero;
    }
  } catch (_) {}
  try {
    if (typeof Components !== "undefined" && Components.classes && Components.classes["@zotero.org/Zotero;1"]) {
      return Components.classes["@zotero.org/Zotero;1"]
        .getService(Components.interfaces.nsISupports)
        .wrappedJSObject;
    }
  } catch (_) {}
  return null;
}

function install(data, reason) {}

async function startup({ id, version, resourceURI, rootURI }, reason) {
  const zotero = resolveZotero();
  if (!zotero) {
    throw new Error("[AcademicLens] Unable to resolve Zotero runtime");
  }
  await zotero.initializationPromise;

  if (!rootURI) {
    rootURI = resourceURI.spec;
  }
  if (!rootURI.endsWith("/")) {
    rootURI += "/";
  }

  var aomStartup = Components.classes[
    "@mozilla.org/addons/addon-manager-startup;1"
  ].getService(Components.interfaces.amIAddonManagerStartup);
  var manifestURI = Services.io.newURI(rootURI + "manifest.json");
  chromeHandle = aomStartup.registerChrome(manifestURI, [
    ["content", "academic-lens", rootURI + "content/"],
  ]);

  const ctx = {
    rootURI,
    Zotero: zotero,
  };
  ctx._globalThis = ctx;

  Services.scriptloader.loadSubScript(
    `${rootURI}content/academic-lens.js`,
    ctx,
  );

  try {
    await zotero.AcademicLens?.onStartup?.({ id, version, rootURI });
  } catch (error) {
    zotero.logError(error);
  }

  // Initialize for all already-opened windows
  const windows = zotero.getMainWindows ? zotero.getMainWindows() : [];
  if (windows.length > 0) {
    for (const win of windows) {
      try {
        await zotero.AcademicLens?.onMainWindowLoad?.(win);
      } catch (err) {
        zotero.logError(err);
      }
    }
  } else if (typeof zotero.getMainWindow === "function" && zotero.getMainWindow()) {
    try {
      await zotero.AcademicLens?.onMainWindowLoad?.(zotero.getMainWindow());
    } catch (err) {
      zotero.logError(err);
    }
  }
}

async function onMainWindowLoad({ window }, reason) {
  const zotero = resolveZotero();
  try {
    await zotero?.AcademicLens?.onMainWindowLoad?.(window);
  } catch (error) {
    zotero?.logError?.(error);
  }
}

async function onMainWindowUnload({ window }, reason) {
  const zotero = resolveZotero();
  try {
    await zotero?.AcademicLens?.onMainWindowUnload?.(window);
  } catch (error) {
    zotero?.logError?.(error);
  }
}

async function shutdown({ id, version, resourceURI, rootURI }, reason) {
  const zotero = resolveZotero();
  try {
    await zotero?.AcademicLens?.onShutdown?.();
  } catch (err) {
    zotero?.logError?.(err);
  } finally {
    if (chromeHandle) {
      try {
        chromeHandle.destruct();
        chromeHandle = null;
      } catch (_) {}
    }
    try {
      if (zotero && zotero.AcademicLens) {
        delete zotero.AcademicLens;
      }
    } catch (_) {}
  }
}

function uninstall(data, reason) {}
