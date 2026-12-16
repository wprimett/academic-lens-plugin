/**
 * Academic Lens - Zotero 7 Addon
 * Local AI Research Assistant powered by Qwen.
 *
 * Key implementation note (XUL namespace pitfall):
 *   Zotero's item pane is a XUL <vbox>. If you call vbox.innerHTML = "...",
 *   Gecko parses child elements into the XUL namespace where <div> / <button>
 *   have no HTML layout, so flex/height rules are silently ignored and you see
 *   only native widgets (e.g. <textarea>). The fix (same as Beaver's ui.ts:78):
 *     1. createXULElement("vbox") — outer shell lives in XUL layout
 *     2. createElement("div")    — HTML namespace div, append to vbox
 *     3. set innerHTML on the HTML div → all children parse as HTML
 */

/* eslint-disable no-undef */

if (typeof Zotero === "undefined" || !Zotero) {
  let _resolvedZotero = null;
  try {
    if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.importESModule === "function") {
      _resolvedZotero = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs")?.Zotero || null;
    }
  } catch (_) {}
  if (!_resolvedZotero) {
    try {
      if (typeof Components !== "undefined" && Components.classes && Components.classes["@zotero.org/Zotero;1"]) {
        _resolvedZotero = Components.classes["@zotero.org/Zotero;1"].getService(
          Components.interfaces.nsISupports
        ).wrappedJSObject;
      }
    } catch (_) {}
  }
  if (_resolvedZotero) {
    Zotero = _resolvedZotero;
  }
}

Zotero.AcademicLens = {
  // Configuration
  DEFAULT_ENDPOINT: "http://127.0.0.1:8080/",
  DEFAULT_MODEL: "Llama-3.2-3B-Instruct-Q4_K_M",
  FALLBACK_MODEL: "Qwen3.5-4B-Q4_K_S",
  DEFAULT_EMBED_MODEL: "jina-embeddings-v2-small-en-q5_k_m",
  DEFAULT_CHUNK_SIZE: 256,
  DEFAULT_CHUNK_OVERLAP: 50,
  DEFAULT_FAISS_K: 6,
  DEFAULT_MAX_TOKENS: 800,
  DEFAULT_MAX_CONTEXT_CHARS: 2000,

  endpoint: "http://127.0.0.1:8080/",
  modelName: "Llama-3.2-3B-Instruct-Q4_K_M",
  embedModel: "jina-embeddings-v2-small-en-q5_k_m",
  maxTokens: 800,
  abstractOnly: false,

  // State
  addonVersion: "1.3.1-alpha",
  ENDPOINT_POLL_INTERVAL_MS: 5000,
  rootURI: null,
  windows: new Map(),      // win → { isOpen: boolean, isMaximized: boolean }
  selectedDocuments: [],   // [{ id, title, authors, year, abstract, url, display, hasPdf, isExtracting, fullText, txtPath }]
  savedIndexes: new Map(), // name → { name, binPath, chunksPath, dim, ntotal, paperCount, docsSummary, embedMode, embedModel, createdAt, texts, metas, vectors }
  activeIndexName: "",     // selected search index name for next prompt ("" = No index)
  expandedIndexName: "",   // index currently shown in the Index Contents column
  sessionId: "",           // unique session identifier for JSON export/import
  sessionLogs: [],         // [{ type: "chat", session_id, msg_id, timestamp, query, response, sources }]
  chatHistory: [],         // [{ role, content }]
  abortController: null,
  isGenerating: false,
  stylesheetRegistered: false,
  connectionEnabled: true,
  _prefObservers: [],
  _settingsWindow: null,
  _indexProgressTimer: null,
  _endpointPollTimers: new Map(), // win → intervalId
  _endpointCheckInFlight: false,
  _lastEndpointOnline: null,
  _librarySearchCache: null,
  _embedEndpointFailed: new Set(),

  /* ============================================================
     Lifecycle
  ============================================================ */

  async onStartup({ id, version, rootURI }) {
    this.rootURI = rootURI;
    if (version) this.addonVersion = version;
    this.activeIndexName = ""; // Default to "No index" on startup
    this.sessionId = this.generateSessionId();
    this.sessionLogs = [];
    this.loadSettings();
    this.registerGlobalStylesheet();
    this.registerPreferencesPane(id, rootURI);
    this.registerTabObserver();
    this.registerPrefObservers();
    await this.loadSavedIndexesFromDisk();
    Zotero.debug("[AcademicLens] Addon started (v" + this.addonVersion + "). Endpoint: " + this.endpoint);
  },

  async onShutdown() {
    this.stopAllEndpointPolling();
    this.unregisterPrefObservers();
    this.unregisterTabObserver();
    this.unregisterGlobalStylesheet();
    for (const [win] of this.windows) {
      this.cleanupWindow(win);
    }
    this.windows.clear();
    Zotero.debug("[AcademicLens] Addon shut down.");
  },

  registerGlobalStylesheet() {
    try {
      const ssService = Components.classes["@mozilla.org/content/style-sheet-service;1"]
        .getService(Components.interfaces.nsIStyleSheetService);
      const styleURI = Services.io.newURI("chrome://academic-lens/content/style.css");
      if (ssService.sheetRegistered(styleURI, Components.interfaces.nsIStyleSheetService.AUTHOR_SHEET)) {
        try {
          ssService.unregisterSheet(styleURI, Components.interfaces.nsIStyleSheetService.AUTHOR_SHEET);
        } catch (_) {}
      }
      ssService.loadAndRegisterSheet(styleURI, Components.interfaces.nsIStyleSheetService.AUTHOR_SHEET);
      this.stylesheetRegistered = true;
      Zotero.debug("[AcademicLens] Registered global stylesheet via nsIStyleSheetService");
    } catch (err) {
      Zotero.debug("[AcademicLens] Failed to register global stylesheet: " + err);
    }
  },

  unregisterGlobalStylesheet() {
    if (!this.stylesheetRegistered) return;
    try {
      const ssService = Components.classes["@mozilla.org/content/style-sheet-service;1"]
        .getService(Components.interfaces.nsIStyleSheetService);
      const styleURI = Services.io.newURI("chrome://academic-lens/content/style.css");
      if (ssService.sheetRegistered(styleURI, Components.interfaces.nsIStyleSheetService.AUTHOR_SHEET)) {
        ssService.unregisterSheet(styleURI, Components.interfaces.nsIStyleSheetService.AUTHOR_SHEET);
      }
      this.stylesheetRegistered = false;
    } catch (err) {
      Zotero.debug("[AcademicLens] Failed to unregister stylesheet: " + err);
    }
  },

  async onMainWindowLoad(win) {
    if (!win || win.closed || !win.document) return;

    try {
      if (Zotero.initializationPromise) await Zotero.initializationPromise;
      if (Zotero.unlockPromise)         await Zotero.unlockPromise;
      if (Zotero.uiReadyPromise)        await Zotero.uiReadyPromise;
    } catch (e) {
      Zotero.debug("[AcademicLens] Promise wait warning: " + e);
    }

    if (win.document.readyState === "loading") {
      win.addEventListener("DOMContentLoaded", () => this.initWindowWithRetry(win), { once: true });
      win.addEventListener("load",             () => this.initWindowWithRetry(win), { once: true });
    } else {
      await this.initWindowWithRetry(win);
    }
  },

  async initWindowWithRetry(win, retries = 30) {
    if (!win || win.closed || !win.document) return;

    const toolbar     = win.document.getElementById("zotero-tabs-toolbar");
    const itemPane    = win.document.getElementById("zotero-item-pane");
    const contextPane = win.document.getElementById("zotero-context-pane");

    if ((!toolbar || (!itemPane && !contextPane)) && retries > 0) {
      win.setTimeout(() => this.initWindowWithRetry(win, retries - 1), 200);
      return;
    }

    this.initWindowUI(win);
  },

  initWindowUI(win) {
    if (this.windows.has(win)) return;
    this.windows.set(win, { isOpen: false, isMaximized: false });

    Zotero.debug("[AcademicLens] Initializing window UI...");

    const step = (name, fn) => {
      try { fn(); }
      catch (err) {
        Zotero.debug(`[AcademicLens] ${name} FAILED: ${err}\n${err && err.stack}`);
        Zotero.logError(err);
      }
    };

    step("addToolbarButton",     () => this.addToolbarButton(win));
    step("addToolsMenuItem",     () => this.addToolsMenuItem(win));
    step("addContextMenuItems",  () => this.addContextMenuItems(win));
    step("setupSidebar",         () => this.setupSidebar(win));
    step("startEndpointPolling", () => this.startEndpointPolling(win));

    // Open automatically so user sees the panel right away
    step("toggleSidebar",        () => this.toggleSidebar(win, true));
    // Zotero may restore a persisted collapsed item pane after load; re-open once settled
    win.setTimeout(() => step("toggleSidebar(delayed)", () => this.toggleSidebar(win, true)), 1500);
  },

  async onMainWindowUnload(win) {
    this.cleanupWindow(win);
    this.windows.delete(win);
  },

  cleanupWindow(win) {
    if (!win || !win.document) return;
    try {
      this.stopEndpointPolling(win);
      this.applyMaximizeState(win, false);
      this.unobserveItemPane(win);
      win.document.getElementById("zotero-academic-lens-tb-toggle")?.remove();
      win.document.getElementById("menu-academic-lens")?.remove();
      win.document.getElementById("menu-academic-lens-prefs")?.remove();
      win.document.getElementById("context-academic-lens-add")?.remove();
      win.document.getElementById("context-academic-lens-index-items")?.remove();
      win.document.getElementById("context-academic-lens-index-collection")?.remove();
      win.document.getElementById("context-academic-lens-add-collection")?.remove();
      win.document.getElementById("academic-lens-pane-library")?.remove();
      win.document.getElementById("academic-lens-pane-reader")?.remove();

      // Restore native item-pane children
      const itemPane = win.document.getElementById("zotero-item-pane");
      if (itemPane) {
        for (const child of itemPane.children) {
          if (child.id !== "academic-lens-pane-library") {
            child.style.removeProperty("display");
          }
        }
      }

      const contextPane = win.document.getElementById("zotero-context-pane");
      if (contextPane) {
        for (const child of contextPane.children) {
          if (child.id !== "academic-lens-pane-reader") {
            child.style.removeProperty("display");
          }
        }
      }
    } catch (err) {
      Zotero.debug("[AcademicLens] Error during window cleanup: " + err);
    }
  },

  observeItemPane(win) {
    if (this._itemPaneObservers?.has(win)) return;
    if (!this._itemPaneObservers) this._itemPaneObservers = new Map();

    const domItemPane = win.document.getElementById("zotero-item-pane");
    if (!domItemPane) return;

    try {
      const observer = new win.MutationObserver(() => {
        const winState = this.windows.get(win);
        if (!winState || !winState.isOpen) return;

        const alPane = win.document.getElementById("academic-lens-pane-library");
        if (!alPane || alPane.style.display === "none") return;

        for (const child of domItemPane.children) {
          if (child !== alPane && child.style.display !== "none") {
            child.style.display = "none";
          }
        }

        if (domItemPane.collapsed) {
          domItemPane.collapsed = false;
          domItemPane.removeAttribute("collapsed");
        }
      });

      observer.observe(domItemPane, { childList: true, subtree: false });
      this._itemPaneObservers.set(win, observer);
    } catch (_) {}
  },

  unobserveItemPane(win) {
    const obs = this._itemPaneObservers?.get(win);
    if (obs) {
      obs.disconnect();
      this._itemPaneObservers.delete(win);
    }
  },

  /* ============================================================
     UI Injection
  ============================================================ */

  addToolbarButton(win) {
    const toolbar = win.document.getElementById("zotero-tabs-toolbar");
    if (!toolbar) return;
    if (win.document.getElementById("zotero-academic-lens-tb-toggle")) return;

    const btn = win.document.createXULElement("toolbarbutton");
    btn.setAttribute("id", "zotero-academic-lens-tb-toggle");
    btn.setAttribute("class", "zotero-tb-button");
    btn.setAttribute("tooltiptext", "Toggle Academic Lens");
    btn.setAttribute("aria-label", "Toggle Academic Lens");
    btn.setAttribute("aria-pressed", "false");
    btn.setAttribute("tabindex", "0");
    // XUL toolbarbutton list-style-image picks up the icon in most themes
    btn.setAttribute("image", "chrome://academic-lens/content/icons/icon.png");
    btn.style.listStyleImage = "url('chrome://academic-lens/content/icons/icon.png')";

    // Explicit <image> child guarantees the icon renders even when CSS is absent
    const img = win.document.createXULElement("image");
    img.setAttribute("src", "chrome://academic-lens/content/icons/icon.png");
    img.setAttribute("width", "18");
    img.setAttribute("height", "18");
    btn.appendChild(img);

    btn.addEventListener("command", () => this.toggleSidebar(win));

    const syncBtn = toolbar.querySelector("#zotero-tb-sync");
    if (syncBtn) {
      toolbar.insertBefore(btn, syncBtn);
    } else {
      toolbar.appendChild(btn);
    }

    Zotero.debug("[AcademicLens] Toolbar button injected.");
  },

  addToolsMenuItem(win) {
    const toolsPopup = win.document.getElementById("menu_ToolsPopup");
    if (!toolsPopup || win.document.getElementById("menu-academic-lens-prefs")) return;

    const miPrefs = win.document.createXULElement("menuitem");
    miPrefs.setAttribute("id", "menu-academic-lens-prefs");
    miPrefs.setAttribute("label", "Academic Lens Settings…");
    miPrefs.label = "Academic Lens Settings…";
    miPrefs.setAttribute("class", "menuitem-iconic");
    miPrefs.addEventListener("command", () => this.openSettingsWindow(win));
    toolsPopup.appendChild(miPrefs);
  },

  addContextMenuItems(win) {
    // 1. Item Table right-click menu (#zotero-itemmenu)
    const itemMenu = win.document.getElementById("zotero-itemmenu");
    if (itemMenu) {
      if (!win.document.getElementById("context-academic-lens-add")) {
        const mi = win.document.createXULElement("menuitem");
        mi.setAttribute("id", "context-academic-lens-add");
        mi.setAttribute("label", "Ask Academic Lens About Selected Item(s)");
        mi.label = "Ask Academic Lens About Selected Item(s)";
        mi.addEventListener("command", async () => {
          const selected = win.ZoteroPane?.getSelectedItems();
          if (selected && selected.length > 0) {
            await this.addItems(selected, win);
            this.toggleSidebar(win, true);
          }
        });
        itemMenu.appendChild(mi);
      }

      if (!win.document.getElementById("context-academic-lens-index-items")) {
        const miIdx = win.document.createXULElement("menuitem");
        miIdx.setAttribute("id", "context-academic-lens-index-items");
        miIdx.setAttribute("label", "Create Academic Lens Search Index from Selected Item(s)");
        miIdx.label = "Create Academic Lens Search Index from Selected Item(s)";
        miIdx.addEventListener("command", async () => {
          const selected = win.ZoteroPane?.getSelectedItems();
          if (selected && selected.length > 0) {
            this.toggleSidebar(win, true);
            await this.addItems(selected, win);
            const idxName = this.deriveIndexName(this.selectedDocuments);
            await this.createNewFaissIndex(idxName, win, null);
          }
        });
        itemMenu.appendChild(miIdx);
      }
    }

    // 2. Collections & Sub-Collections right-click menu (#zotero-collectionmenu)
    const collectionMenu = win.document.getElementById("zotero-collectionmenu");
    if (collectionMenu) {
      if (!win.document.getElementById("context-academic-lens-index-collection")) {
        const miColIdx = win.document.createXULElement("menuitem");
        miColIdx.setAttribute("id", "context-academic-lens-index-collection");
        miColIdx.setAttribute("label", "Create Academic Lens Search Index from Collection");
        miColIdx.label = "Create Academic Lens Search Index from Collection";
        miColIdx.addEventListener("command", async () => {
          const cols = this.getSelectedCollectionsFromPane(win);
          if (cols.length > 0) {
            this.toggleSidebar(win, true);
            await this.ingestCollectionsAndOpenIndexBuilder(cols, win);
          }
        });
        collectionMenu.appendChild(miColIdx);
      }

      if (!win.document.getElementById("context-academic-lens-add-collection")) {
        const miColAdd = win.document.createXULElement("menuitem");
        miColAdd.setAttribute("id", "context-academic-lens-add-collection");
        miColAdd.setAttribute("label", "Ask Academic Lens About Collection");
        miColAdd.label = "Ask Academic Lens About Collection";
        miColAdd.addEventListener("command", async () => {
          const cols = this.getSelectedCollectionsFromPane(win);
          if (cols.length > 0) {
            this.toggleSidebar(win, true);
            const items = await this.getItemsFromCollections(cols, true);
            if (items.length > 0) {
              await this.addItems(items, win);
            }
          }
        });
        collectionMenu.appendChild(miColAdd);
      }
    }
  },

  /**
   * Reads selected Zotero.Collection objects from ZoteroPane / collectionsView
   * (compatible across Zotero 7–10 collection tree APIs).
   */
  getSelectedCollectionsFromPane(win) {
    const zp = win?.ZoteroPane;
    if (!zp) return [];
    // Zotero 10+ & Zotero 7–9 plural getters (safe under multi-collection selection)
    try {
      if (typeof zp.getSelectedCollections === "function") {
        const cols = zp.getSelectedCollections();
        if (Array.isArray(cols) && cols.length > 0) return cols.filter(Boolean);
      }
    } catch (_) {}
    try {
      if (zp.collectionsView && typeof zp.collectionsView.getSelectedCollections === "function") {
        const cols = zp.collectionsView.getSelectedCollections();
        if (Array.isArray(cols) && cols.length > 0) return cols.filter(Boolean);
      }
    } catch (_) {}
    try {
      if (typeof zp.getCollectionTreeRows === "function") {
        const rows = zp.getCollectionTreeRows() || [];
        const cols = rows
          .filter(r => r && r.ref && (typeof r.isCollection !== "function" || r.isCollection()))
          .map(r => r.ref);
        if (cols.length > 0) return cols;
      }
    } catch (_) {}
    // Legacy Zotero 7–9 singular getters (skip when Zotero 10 plural APIs exist, since singular getters throw in Zotero 10)
    if (typeof zp.getSelectedCollections !== "function") {
      try {
        if (typeof zp.getSelectedCollection === "function") {
          const col = zp.getSelectedCollection();
          if (col) return [col];
        }
      } catch (_) {}
    }
    if (typeof zp.getCollectionTreeRows !== "function") {
      try {
        if (typeof zp.getCollectionTreeRow === "function") {
          const row = zp.getCollectionTreeRow();
          if (row && row.ref && (typeof row.isCollection !== "function" || row.isCollection())) {
            return [row.ref];
          }
        }
      } catch (_) {}
    }
    return [];
  },

  /**
   * Recursively retrieves all regular items inside one or more Zotero collections
   * and their nested sub-collections.
   */
  async getItemsFromCollections(collections, includeSubcollections = true) {
    const itemIdsSet = new Set();
    const directItems = [];
    const visitedCols = new Set();

    const collectFromCol = async (col) => {
      if (!col || col.deleted) return;
      const colId = col.id || col.key;
      if (colId && visitedCols.has(colId)) return;
      if (colId) visitedCols.add(colId);

      try {
        if (typeof col.getChildItems === "function") {
          const rawChildren = col.getChildItems(true, false);
          if (Array.isArray(rawChildren)) {
            for (const entry of rawChildren) {
              if (typeof entry === "number") {
                itemIdsSet.add(entry);
              } else if (entry && typeof entry === "object" && entry.id) {
                directItems.push(entry);
              }
            }
          }
        }
      } catch (_) {
        try {
          const objs = col.getChildItems(false, false);
          if (Array.isArray(objs)) {
            for (const obj of objs) {
              if (obj && obj.id) directItems.push(obj);
            }
          }
        } catch (_2) {}
      }

      if (includeSubcollections) {
        try {
          let subCols = [];
          if (typeof col.getChildCollections === "function") {
            subCols = col.getChildCollections(false, false) || [];
          } else if (Zotero.Collections?.getByParent && col.id) {
            subCols = Zotero.Collections.getByParent(col.id, false) || [];
          }
          for (const sub of subCols) {
            const subObj = (typeof sub === "number" && Zotero.Collections?.get)
              ? Zotero.Collections.get(sub)
              : sub;
            if (subObj) await collectFromCol(subObj);
          }
        } catch (_) {}
      }
    };

    for (const c of (Array.isArray(collections) ? collections : [collections])) {
      await collectFromCol(c);
    }

    let fetchedItems = [];
    if (itemIdsSet.size > 0 && Zotero.Items?.getAsync) {
      try {
        fetchedItems = await Zotero.Items.getAsync(Array.from(itemIdsSet));
      } catch (_) {}
    }

    const all = [...directItems, ...(Array.isArray(fetchedItems) ? fetchedItems : [fetchedItems])];
    const seen = new Set();
    return all.filter(it => {
      if (!it || it.deleted || !it.id || seen.has(it.id)) return false;
      seen.add(it.id);
      return true;
    });
  },

  async ingestCollectionsAndOpenIndexBuilder(collections, win) {
    const colList = (Array.isArray(collections) ? collections : [collections]).filter(Boolean);
    if (colList.length === 0) return;

    const colNames = colList.map(c => c.name || "collection").filter(Boolean);
    const preferredName = this.sanitizeIndexName(colNames.join("_") || "collection_index");

    this.setIndexProgress(5, `Loading papers from "${colNames.join(", ")}"…`, "running");
    const items = await this.getItemsFromCollections(colList, true);
    if (!items || items.length === 0) {
      this.setIndexProgress(100, `No papers found in "${colNames.join(", ")}".`, "error");
      this.hideIndexProgress(4000);
      return;
    }

    this.selectedDocuments = [];
    this.setIndexProgress(10, `Extracting ${items.length} paper(s)…`, "running");
    await this.addItems(items, win, (done, total) => {
      const pct = 10 + Math.round((done / Math.max(1, total)) * 25);
      this.setIndexProgress(pct, `Extracting PDFs (${done}/${total})…`, "running");
    });
    await this.createNewFaissIndex(preferredName, win, null);
  },

  openIndexBuilder(win = null, suggestedName = null) {
    const name = suggestedName || this.deriveIndexName(this.selectedDocuments);
    this.createNewFaissIndex(name, win, null);
  },

  /*
   * setupSidebar — the critical rendering fix
   */
  getMaximizeIcon(isMaximized = false) {
    return isMaximized ? "⤡" : "⤢";
  },

  getWelcomeMessageHTML() {
    return `
      <div class="al-message assistant">
        <div class="al-msg-header">
          <span>Academic Lens</span>
        </div>
        <div class="al-msg-content">Welcome to <b>Academic Lens</b>. Drag or select papers from your library to query specific sources, save them as a reusable <b>search index</b>, or enter keywords below with no papers selected for fast library search (<b>1–3 matching papers</b>).</div>
      </div>
    `;
  },

  getSidebarHTML() {
    return `
      <div class="al-header" style="display:flex;align-items:center;justify-content:space-between;padding:9px 14px;background:#1c1c22;border-bottom:1px solid #2c2c34;flex-shrink:0;">
        <div class="al-title-area" style="display:flex;align-items:center;gap:8px;min-width:0;">
          <img class="al-logo" src="chrome://academic-lens/content/icons/icon.png" alt="Logo" />
          <h3 class="al-title" style="margin:0;white-space:nowrap;color:#ffffff;">Academic Lens</h3>
        </div>
        <div class="al-header-actions" style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
          <span id="al-btn-restart" class="al-header-btn" role="button" tabindex="0" title="Restart Session — clear chat, selected sources, and active index" aria-label="Restart Session"
            style="display:inline-flex;align-items:center;justify-content:center;gap:4px;height:24px;min-height:24px;padding:0 8px;background:#32323a;border:1px solid #484854;border-radius:5px;color:#ffffff;font-size:11px;font-weight:500;cursor:pointer;user-select:none;line-height:1;white-space:nowrap;flex-shrink:0;box-sizing:border-box;">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>
            <span>Restart</span>
          </span>
          <span id="al-btn-maximize" class="al-header-btn" role="button" tabindex="0" title="Maximise Panel" aria-label="Maximise Panel" aria-pressed="false"
            style="display:inline-flex;align-items:center;justify-content:center;gap:4px;height:24px;min-height:24px;padding:0 8px;background:#32323a;border:1px solid #484854;border-radius:5px;color:#ffffff;font-size:11.5px;font-weight:500;cursor:pointer;user-select:none;line-height:1;white-space:nowrap;flex-shrink:0;box-sizing:border-box;">${this.getMaximizeIcon(false)}</span>
          <span id="al-btn-close" class="al-header-btn" role="button" tabindex="0" title="Close Sidebar" aria-label="Close"
            style="display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;min-width:24px;min-height:24px;padding:0;background:#32323a;border:1px solid #484854;border-radius:5px;color:#ffffff;font-size:12.5px;font-weight:500;cursor:pointer;user-select:none;line-height:1;flex-shrink:0;box-sizing:border-box;">✕</span>
        </div>
      </div>

      <!-- ── Inline Model and Endpoint Configuration Bar ── -->
      <div class="al-config-bar" id="al-config-bar">
        <div class="al-config-header">
          <div class="al-config-title">
            <span>Endpoint</span>
            <span class="al-cfg-status-text checking" id="al-cfg-status-text">Checking…</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            <button class="al-btn-toggle-conn disconnect" id="al-btn-toggle-conn" title="Toggle connection status">Disconnect</button>
            <button class="al-btn al-btn-secondary al-btn-xs" id="al-btn-cfg-test" title="Test endpoint &amp; model">Test</button>
          </div>
        </div>

        <div class="al-config-fields">
          <div class="al-config-row">
            <input type="text" class="al-config-input" id="al-input-model"
                   value="${this.escapeHtml(this.modelName)}"
                   placeholder="Model (e.g. Llama-3.2-3B-Instruct-Q4_K_M)"
                   title="Model name matching /v1/models" />
            <select class="al-config-select" id="al-select-model" style="display:none;" title="Select available model from endpoint">
              <option value="">Select model…</option>
            </select>
          </div>
          <div class="al-config-row">
            <input type="text" class="al-config-input" id="al-input-endpoint"
                   value="${this.escapeHtml(this.endpoint)}"
                   placeholder="Endpoint (e.g. http://127.0.0.1:8080/)"
                   title="OpenAI-compatible server URL" />
          </div>
        </div>

        <div class="al-config-status-row">
          <span class="al-conn-badge checking" id="al-cfg-conn-badge">Checking connection…</span>
          <button class="al-config-toggle" id="al-btn-fetch-models" title="Refresh list of models hosted on endpoint">↻ Fetch Models</button>
        </div>

        <div class="al-conn-warning" id="al-cfg-warning"></div>
      </div>

      <!-- ── Two-Column Region: Selected Sources (left) & Index Contents (right) ── -->
      <div class="al-sources-columns" id="al-sources-columns"
        style="display:flex;flex-direction:row;align-items:stretch;border-bottom:1px solid #2c2c34;background:#18181c;flex-shrink:0;width:100%;box-sizing:border-box;overflow:hidden;">

        <div class="al-context-section al-col-selected" id="al-col-selected"
          style="flex:1 1 50%;min-width:0;padding:9px 10px 9px 14px;background:#18181c;border-bottom:none;display:flex;flex-direction:column;gap:7px;box-sizing:border-box;">
          <div class="al-context-header" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span class="al-context-title" style="font-size:11px;font-weight:500;color:#ffffff;">Selected Sources (<span id="al-doc-count">0</span>)</span>
              <span id="al-btn-create-index" role="button" tabindex="0"
                style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:4px;font-size:10.5px;font-weight:500;cursor:pointer;user-select:none;white-space:nowrap;border:1px solid #52525e;background:#3a3a44;color:#ffffff;"
                title="Build and save a search index from selected papers or collection">+ Create New Index</span>
            </div>
            <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
              <span class="al-btn-dev-toggle ${this.abstractOnly ? "active" : ""}" id="al-btn-abstract-only"
                role="button" tabindex="0"
                aria-pressed="${this.abstractOnly ? "true" : "false"}"
                style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:4px;font-size:10.5px;font-weight:500;cursor:pointer;user-select:none;white-space:nowrap;border:1px solid #484854;background:${this.abstractOnly ? "#44444e" : "#32323a"};color:#ffffff;"
                title="Developer toggle: when active, queries only use item abstracts and ignore extracted PDF text">${this.abstractOnly ? "Abstract-Only: ON" : "Mode: PDF + Abstract"}</span>
              <button class="al-btn al-btn-secondary al-btn-xs" id="al-btn-clear-sources" title="Clear all selected sources">Clear</button>
              <button class="al-btn al-btn-secondary al-btn-sm" id="al-btn-add-selected">+ Add Selected</button>
            </div>
          </div>

          <div class="al-index-progress-wrap" id="al-index-progress-wrap" style="display:none;" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
            <div class="al-index-progress-meta">
              <span class="al-index-progress-label" id="al-index-progress-label">Building index…</span>
              <span class="al-index-progress-pct" id="al-index-progress-pct">0%</span>
            </div>
            <div class="al-index-progress-track">
              <div class="al-index-progress-fill" id="al-index-progress-fill" style="width:0%;"></div>
            </div>
          </div>

          <div class="al-drop-zone" id="al-drop-zone">
            Drag papers, a Collection, or a Sub-Collection here (or right-click to build search index)
          </div>
          <div class="al-doc-list" id="al-doc-list"></div>
        </div>

        <!-- ── Column 2: Expanded Saved Index Contents ─────────────── -->
        <div class="al-index-contents-panel al-col-index-contents" id="al-index-contents-panel"
          style="display:none;flex:1 1 50%;min-width:0;flex-direction:column;gap:6px;padding:9px 14px 9px 10px;background:#1a1a21;border-left:1px solid #2c2c34;max-height:225px;overflow:hidden;box-sizing:border-box;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span id="al-index-contents-title" style="font-size:11px;font-weight:600;color:#7bc09d;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Index Contents</span>
            <span id="al-btn-close-index-contents" role="button" tabindex="0" title="Close index contents" aria-label="Close index contents"
              style="display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:4px;background:#32323a;border:1px solid #484854;color:#ffffff;font-size:11px;cursor:pointer;user-select:none;flex-shrink:0;">✕</span>
          </div>
          <div id="al-index-contents-meta" style="font-size:10px;color:#9a9aaa;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>
          <div id="al-index-contents-list" style="display:flex;flex-direction:column;gap:4px;overflow-y:auto;max-height:145px;padding-right:2px;"></div>
        </div>

      </div>

      <div class="al-messages-area" id="al-messages-area">
        ${this.getWelcomeMessageHTML()}
      </div>

      <!-- ── Persistent Quick Prompts Toolbar ────────────────────── -->
      <div class="al-quick-prompts" id="al-quick-prompts" style="display:flex;flex-direction:column;gap:5px;padding:7px 14px;background:#1c1c22;border-top:1px solid #2c2c34;flex-shrink:0;">
        <div class="al-quick-list" style="display:flex;flex-wrap:wrap;gap:6px;width:100%;">
          <span class="al-quick-btn" role="button" tabindex="0" data-prompt="Summarize the key findings of these papers." style="display:inline-flex;align-items:center;background:#32323a;border:1px solid #484854;border-radius:5px;color:#ffffff;font-size:11px;padding:3px 9px;cursor:pointer;user-select:none;line-height:1.35;white-space:nowrap;">Summarize findings</span>
          <span class="al-quick-btn" role="button" tabindex="0" data-prompt="Compare the methodologies used across these papers." style="display:inline-flex;align-items:center;background:#32323a;border:1px solid #484854;border-radius:5px;color:#ffffff;font-size:11px;padding:3px 9px;cursor:pointer;user-select:none;line-height:1.35;white-space:nowrap;">Compare methods</span>
          <span class="al-quick-btn" role="button" tabindex="0" data-prompt="What are the main contributions of these papers?" style="display:inline-flex;align-items:center;background:#32323a;border:1px solid #484854;border-radius:5px;color:#ffffff;font-size:11px;padding:3px 9px;cursor:pointer;user-select:none;line-height:1.35;white-space:nowrap;">Key contributions</span>
        </div>
      </div>

      <div class="al-composer-area">
        <!-- ── Active Index Custom Dropdown (Pure HTML, Zotero-safe) ── -->
        <div class="al-index-dropdown-wrap" id="al-index-dropdown-wrap" style="position:relative;width:100%;box-sizing:border-box;">
          <div class="al-index-dropdown-trigger" id="al-index-dropdown-trigger" role="button" tabindex="0" aria-haspopup="listbox" aria-expanded="false"
            style="display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:5px 9px;background:#24242b;border:1px solid #3a3a44;border-radius:5px;cursor:pointer;user-select:none;box-sizing:border-box;"
            title="Click to select a previously built index or No index. Right-click to expand, rename, or remove index.">
            <span class="al-index-dropdown-text" id="al-index-dropdown-text" style="font-size:11px;font-weight:500;color:#7bc09d;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">No index selected</span>
            <span class="al-index-dropdown-caret" id="al-index-dropdown-caret" aria-hidden="true" style="font-size:10px;color:#c6c6d2;flex-shrink:0;">▾</span>
          </div>
          <div class="al-index-dropdown-menu" id="al-index-dropdown-menu" role="listbox"
            style="display:none;flex-direction:column;gap:2px;position:absolute;left:0;right:0;bottom:calc(100% + 4px);z-index:9999;max-height:200px;overflow-y:auto;background:#1e1e25;border:1px solid #484854;border-radius:5px;box-shadow:0 6px 18px rgba(0,0,0,0.55);padding:4px;box-sizing:border-box;"></div>
        </div>
        <textarea class="al-textarea" id="al-input-query" placeholder="Ask about selected papers, or enter keywords for fast library search… (Enter to send)" rows="2"></textarea>
        <div class="al-composer-actions" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;width:100%;box-sizing:border-box;">
          <div class="al-action-group" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span class="al-btn al-btn-secondary" id="al-btn-clear-chat" role="button" tabindex="0" title="Clear conversation"
              style="display:inline-flex;align-items:center;justify-content:center;padding:5px 10px;background:#32323a;border:1px solid #484854;border-radius:4px;color:#ffffff;font-size:11.5px;font-weight:500;cursor:pointer;user-select:none;white-space:nowrap;line-height:1.2;box-sizing:border-box;">Clear</span>
            <span class="al-btn al-btn-secondary" id="al-btn-save-session" role="button" tabindex="0" title="Export chat session and sources as JSON"
              style="display:inline-flex;align-items:center;justify-content:center;padding:5px 10px;background:#32323a;border:1px solid #484854;border-radius:4px;color:#ffffff;font-size:11.5px;font-weight:500;cursor:pointer;user-select:none;white-space:nowrap;line-height:1.2;box-sizing:border-box;">Save Session</span>
            <span class="al-btn al-btn-secondary" id="al-btn-load-session" role="button" tabindex="0" title="Import a previously saved JSON session"
              style="display:inline-flex;align-items:center;justify-content:center;padding:5px 10px;background:#32323a;border:1px solid #484854;border-radius:4px;color:#ffffff;font-size:11.5px;font-weight:500;cursor:pointer;user-select:none;white-space:nowrap;line-height:1.2;box-sizing:border-box;">Load Session</span>
          </div>
          <div class="al-action-group" style="display:flex;align-items:center;gap:6px;">
            <button id="send-btn" title="Send question (Enter)">Send</button>
          </div>
        </div>
        <div class="al-index-status" id="al-composer-status" style="display:none;font-size:10.5px;line-height:1.35;color:#d4d4dc;"></div>
        <div class="al-disclaimer" style="font-size:10px;line-height:1.4;color:#8e8e9a;margin-top:2px;">
          Outputs may be incomplete, inaccurate, or reproduce material from your sources. Verify outputs against the cited source before relying on or sharing them. Citations do not grant permission to reuse copyrighted material. You remain responsible for complying with copyright, database-right, confidentiality, privacy, contractual, and professional obligations.
        </div>
      </div>

      <!-- ── Custom Right-Click Context Menu for Saved Indexes ─── -->
      <div class="al-index-context-menu" id="al-index-context-menu" role="menu"
        style="display:none;position:fixed;z-index:100000;min-width:175px;padding:4px;background:#1e1e25;border:1px solid #484854;border-radius:5px;box-shadow:0 8px 22px rgba(0,0,0,0.55);box-sizing:border-box;"></div>
    `;
  },

  createSidebarMount(win, location) {
    const paneId = location === "reader" ? "academic-lens-pane-reader" : "academic-lens-pane-library";

    // ── 1. XUL shell — integrates into Zotero's XUL layout ──────────────
    const mountVBox = win.document.createXULElement("vbox");
    mountVBox.setAttribute("id", paneId);
    mountVBox.setAttribute("flex", "1");
    mountVBox.setAttribute("class", "al-vbox-shell");
    mountVBox.style.cssText = [
      "display: none",
      "flex: 1 1 0%",
      "min-height: 0",
      "width: 100%",
      "min-width: 300px",
      "height: 100%",
    ].join("; ");

    // ── 2. HTML root — parse all children as HTML ───────────────────────
    const htmlRoot = win.document.createElement("div");
    htmlRoot.setAttribute("id", "al-html-root-" + location);
    htmlRoot.setAttribute("class", "al-html-root");
    htmlRoot.style.cssText = [
      "display: flex",
      "flex-direction: column",
      "height: 100%",
      "width: 100%",
      "min-height: 0",
      "overflow: hidden",
      "box-sizing: border-box;",
    ].join("; ");

    htmlRoot.innerHTML = this.getSidebarHTML();

    mountVBox.appendChild(htmlRoot);

    this.bindEvents(win, htmlRoot);
    this.bindDragDrop(win, mountVBox, htmlRoot);

    return mountVBox;
  },

  setupSidebar(win) {
    if (!win || win.closed || !win.document) return;

    // Clean up any existing instances first
    try {
      win.document.getElementById("academic-lens-pane-library")?.remove();
      win.document.getElementById("academic-lens-pane-reader")?.remove();
    } catch (_) {}

    const itemPane = win.document.getElementById("zotero-item-pane");
    if (itemPane) {
      const libMount = this.createSidebarMount(win, "library");
      itemPane.appendChild(libMount);
      Zotero.debug("[AcademicLens] Mounted library sidebar to #zotero-item-pane");
    }

    const contextPane = win.document.getElementById("zotero-context-pane");
    if (contextPane) {
      const rdrMount = this.createSidebarMount(win, "reader");
      contextPane.appendChild(rdrMount);
      Zotero.debug("[AcademicLens] Mounted reader sidebar to #zotero-context-pane");
    }

    this.renderDocumentChips(win);
    this.loadSavedIndexesFromDisk().then(() => this.renderIndexDropdowns());
  },

  /* ============================================================
     Event Binding
  ============================================================ */

  bindEvents(win, root) {
    // Header restart, maximise & close
    const restartBtn = root.querySelector("#al-btn-restart");
    const maxBtn = root.querySelector("#al-btn-maximize");
    const closeBtn = root.querySelector("#al-btn-close");

    restartBtn?.addEventListener("click", () => this.restartSession(win));
    restartBtn?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this.restartSession(win);
      }
    });

    maxBtn?.addEventListener("click", () => this.toggleMaximize(win));
    maxBtn?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this.toggleMaximize(win);
      }
    });

    closeBtn?.addEventListener("click", () => this.toggleSidebar(win, false));
    closeBtn?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this.toggleSidebar(win, false);
      }
    });

    root.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !this.isGenerating && this.windows.get(win)?.isMaximized) {
        e.preventDefault();
        e.stopPropagation();
        this.toggleMaximize(win, false);
      }
    });

    // Inline Model and Endpoint input sync
    const modelInput = root.querySelector("#al-input-model");
    const modelSelect = root.querySelector("#al-select-model");
    const epInput = root.querySelector("#al-input-endpoint");
    const toggleConnBtn = root.querySelector("#al-btn-toggle-conn");

    modelInput?.addEventListener("change", () => {
      const val = modelInput.value.trim();
      if (val) {
        this.modelName = val;
        this._embedEndpointFailed.clear();
        this.saveSettings();
        if (this.connectionEnabled) {
          this.testEndpoint(root);
        }
      }
    });

    modelSelect?.addEventListener("change", () => {
      const selected = modelSelect.value;
      if (selected && modelInput) {
        modelInput.value = selected;
        this.modelName = selected;
        this._embedEndpointFailed.clear();
        this.saveSettings();
        if (this.connectionEnabled) {
          this.testEndpoint(root);
        }
      }
    });

    let epDebounce = null;
    epInput?.addEventListener("input", () => {
      if (epDebounce) win.clearTimeout(epDebounce);
      epDebounce = win.setTimeout(() => {
        const val = epInput.value.trim();
        if (val) {
          this.endpoint = val;
          this._embedEndpointFailed.clear();
          this.saveSettings();
          if (this.connectionEnabled) {
            this.testEndpoint(root);
          }
        }
      }, 600);
    });

    toggleConnBtn?.addEventListener("click", () => {
      this.connectionEnabled = !this.connectionEnabled;
      if (this.connectionEnabled) {
        toggleConnBtn.textContent = "Disconnect";
        toggleConnBtn.className = "al-btn-toggle-conn disconnect";
        this._embedEndpointFailed.clear();
        this.testEndpoint(root);
      } else {
        toggleConnBtn.textContent = "Reconnect";
        toggleConnBtn.className = "al-btn-toggle-conn reconnect";
        this.setPausedState(root);
      }
    });

    root.querySelector("#al-btn-cfg-test")?.addEventListener("click", () => {
      this.connectionEnabled = true;
      this._embedEndpointFailed.clear();
      if (toggleConnBtn) {
        toggleConnBtn.textContent = "Disconnect";
        toggleConnBtn.className = "al-btn-toggle-conn disconnect";
      }
      this.testEndpoint(root);
    });

    root.querySelector("#al-btn-fetch-models")?.addEventListener("click", () => this.fetchAndSelectModel(root));

    // Initial check on mount
    win.setTimeout(() => {
      if (this.connectionEnabled) {
        this.testEndpoint(root);
      } else {
        this.setPausedState(root);
      }
    }, 250);

    // Developer toggle: Abstract-Only vs PDF + Abstract
    const devToggleBtn = root.querySelector("#al-btn-abstract-only");
    devToggleBtn?.addEventListener("click", () => {
      this.toggleAbstractOnly(win);
    });
    devToggleBtn?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this.toggleAbstractOnly(win);
      }
    });

    // Clear selected sources
    root.querySelector("#al-btn-clear-sources")?.addEventListener("click", () => {
      this.clearSelectedDocuments(win);
    });

    // Add selected library items
    root.querySelector("#al-btn-add-selected")?.addEventListener("click", async () => {
      try {
        const selected = win.ZoteroPane?.getSelectedItems();
        if (selected && selected.length > 0) {
          await this.addItems(selected, win);
        } else {
          this._alert(win, "No items selected in your library. Click a paper in the list first.");
        }
      } catch (err) {
        Zotero.debug("[AcademicLens] Error adding selected items: " + err);
      }
    });

    // FAISS Index custom dropdown, right-click context menu & creation
    const dropdownWrap       = root.querySelector("#al-index-dropdown-wrap");
    const dropdownTrigger    = root.querySelector("#al-index-dropdown-trigger");
    const dropdownMenu       = root.querySelector("#al-index-dropdown-menu");
    const dropdownCaret      = root.querySelector("#al-index-dropdown-caret");
    const contextMenu        = root.querySelector("#al-index-context-menu");
    const closeContentsBtn   = root.querySelector("#al-btn-close-index-contents");
    const createIndexBtn     = root.querySelector("#al-btn-create-index");

    const setIndexMenuOpen = (open) => {
      if (!dropdownMenu || !dropdownTrigger) return;
      const isOpen = Boolean(open);
      dropdownMenu.classList.toggle("open", isOpen);
      dropdownMenu.style.display = isOpen ? "flex" : "none";
      dropdownTrigger.classList.toggle("open", isOpen);
      dropdownTrigger.setAttribute("aria-expanded", isOpen ? "true" : "false");
      if (dropdownCaret) dropdownCaret.textContent = isOpen ? "▴" : "▾";
    };

    const toggleIndexMenu = async (e) => {
      if (e) {
        e.preventDefault();
        e.stopPropagation();
      }
      this.hideIndexContextMenu(root);
      if (!dropdownMenu) return;
      const isCurrentlyOpen = dropdownMenu.style.display === "flex" || dropdownMenu.classList.contains("open");
      const willOpen = !isCurrentlyOpen;
      if (willOpen) {
        // Render currently known indexes and open immediately so click feels instant
        this.renderIndexDropdowns();
        setIndexMenuOpen(true);
        // Refresh from disk to include any previously built indexes saved on disk
        try {
          await this.loadSavedIndexesFromDisk();
          if (dropdownMenu.style.display === "flex" || dropdownMenu.classList.contains("open")) {
            this.renderIndexDropdowns();
            setIndexMenuOpen(true);
          }
        } catch (_) {}
      } else {
        setIndexMenuOpen(false);
      }
    };

    dropdownTrigger?.addEventListener("click", toggleIndexMenu);
    dropdownTrigger?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        toggleIndexMenu(e);
      } else if (e.key === "Escape") {
        setIndexMenuOpen(false);
        this.hideIndexContextMenu(root);
      }
    });

    // Right-click on the Active Index trigger bar -> "Expand index contents"
    dropdownTrigger?.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.openIndexContextMenu(this.activeIndexName || "", e, win, root);
    });

    // Prevent clicks inside dropdown menu from bubbling to document closer
    dropdownMenu?.addEventListener("mousedown", (e) => {
      e.stopPropagation();
    });
    contextMenu?.addEventListener("mousedown", (e) => {
      e.stopPropagation();
    });

    // Close the Active Index dropdown & context menu when clicking outside them
    const onDocPointerDownCloseMenus = (e) => {
      if (!root.isConnected) {
        try { win.document.removeEventListener("mousedown", onDocPointerDownCloseMenus, false); } catch (_) {}
        return;
      }
      const target = e.target;
      const inDropdown = Boolean(dropdownWrap && (dropdownWrap.contains(target) || target?.closest?.("#al-index-dropdown-wrap") === dropdownWrap));
      const inCtxMenu  = Boolean(contextMenu && (contextMenu.contains(target) || target?.closest?.("#al-index-context-menu") === contextMenu));
      if (!inDropdown) {
        setIndexMenuOpen(false);
      }
      if (!inCtxMenu) {
        this.hideIndexContextMenu(root);
      }
    };
    win.document.addEventListener("mousedown", onDocPointerDownCloseMenus, false);

    // Close expanded index contents viewer
    closeContentsBtn?.addEventListener("click", () => this.hideIndexContents(root));
    closeContentsBtn?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this.hideIndexContents(root);
      }
    });

    const handleCreateIndex = async () => {
      try {
        // If no sources are pinned yet, automatically ingest any items or collection highlighted in Zotero
        if (this.selectedDocuments.length === 0) {
          const selected = win.ZoteroPane?.getSelectedItems();
          if (selected && selected.length > 0) {
            await this.addItems(selected, win);
          } else {
            const cols = this.getSelectedCollectionsFromPane(win);
            if (cols && cols.length > 0) {
              await this.ingestCollectionsAndOpenIndexBuilder(cols, win);
              return;
            }
          }
        }
        const idxName = this.deriveIndexName(this.selectedDocuments);
        await this.createNewFaissIndex(idxName, win, root);
      } catch (err) {
        Zotero.debug("[AcademicLens] Error creating FAISS index: " + err);
      }
    };

    createIndexBtn?.addEventListener("click", handleCreateIndex);
    createIndexBtn?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        handleCreateIndex();
      }
    });

    // Quick-prompt chips
    root.querySelectorAll(".al-quick-btn").forEach(btn => {
      const applyPrompt = () => {
        const prompt = btn.getAttribute("data-prompt");
        if (!prompt) return;
        const ta = root.querySelector("#al-input-query");
        if (ta) { ta.value = prompt; ta.focus(); }
      };
      btn.addEventListener("click", applyPrompt);
      btn.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          applyPrompt();
        }
      });
    });

    // Composer
    const textarea       = root.querySelector("#al-input-query");
    const sendBtn        = root.querySelector("#send-btn") || root.querySelector("#al-btn-send");
    const clearBtn       = root.querySelector("#al-btn-clear-chat");
    const saveSessionBtn = root.querySelector("#al-btn-save-session");
    const loadSessionBtn = root.querySelector("#al-btn-load-session");

    sendBtn?.addEventListener("click", () => {
      if (this.isGenerating) {
        this.abortGeneration(win);
      } else {
        this.handleSend(win);
      }
    });

    sendBtn?.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === "c" || e.key === "C")) {
        if (this.isGenerating) {
          e.preventDefault();
          this.abortGeneration(win);
        }
      }
    });

    textarea?.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === "c" || e.key === "C")) {
        if (this.isGenerating) {
          const hasSelection = (textarea.selectionStart !== textarea.selectionEnd);
          if (!hasSelection) {
            e.preventDefault();
            this.abortGeneration(win);
            return;
          }
        }
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        if (!this.isGenerating) {
          this.handleSend(win);
        }
      }
    });

    const handleClearChat = () => {
      const area = root.querySelector("#al-messages-area");
      if (area) area.innerHTML = "";
      this.chatHistory = [];
      this.sessionLogs = [];
      this.sessionId = this.generateSessionId();
    };
    clearBtn?.addEventListener("click", handleClearChat);
    clearBtn?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        handleClearChat();
      }
    });

    const handleSaveSession = () => this.saveSession(win, root);
    saveSessionBtn?.addEventListener("click", handleSaveSession);
    saveSessionBtn?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        handleSaveSession();
      }
    });

    const handleLoadSession = () => this.loadSession(win, root);
    loadSessionBtn?.addEventListener("click", handleLoadSession);
    loadSessionBtn?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        handleLoadSession();
      }
    });
  },

  /*
   * bindDragDrop — capturing drag listeners on the whole sidebar pane.
   * Supports dragging both individual Zotero items ("zotero/item") and
   * Zotero Collections or Sub-Collections ("zotero/collection").
   */
  bindDragDrop(win, mountVBox, htmlRoot) {
    const dropZone = htmlRoot.querySelector("#al-drop-zone");
    let dragCount = 0;   // track enter/leave pairs to handle child-element crossings

    const hasDragType = (dt, type) => {
      if (!dt || !dt.types) return false;
      if (typeof dt.types.includes === "function") return dt.types.includes(type);
      if (typeof dt.types.contains === "function") return dt.types.contains(type);
      return Array.from(dt.types).includes(type);
    };

    const isZoteroDrag = (dt) => Boolean(
      hasDragType(dt, "zotero/item") || hasDragType(dt, "zotero/collection")
    );

    const onDragEnter = (e) => {
      if (!isZoteroDrag(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      dragCount++;
      if (dropZone) dropZone.classList.add("drag-active");
    };

    const onDragOver = (e) => {
      if (!isZoteroDrag(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "copy";
      if (dropZone && !dropZone.classList.contains("drag-active")) {
        dropZone.classList.add("drag-active");
      }
    };

    const onDragLeave = (e) => {
      if (!isZoteroDrag(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      dragCount--;
      if (dragCount <= 0) {
        dragCount = 0;
        if (dropZone) dropZone.classList.remove("drag-active");
      }
    };

    const onDrop = async (e) => {
      if (!isZoteroDrag(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      dragCount = 0;
      if (dropZone) dropZone.classList.remove("drag-active");

      // 1. Check if a Zotero Collection or Sub-Collection was dropped
      if (hasDragType(e.dataTransfer, "zotero/collection")) {
        try {
          const rawColIDs = e.dataTransfer.getData("zotero/collection");
          const collections = [];
          if (rawColIDs) {
            const colIds = rawColIDs.split(",")
              .map(s => parseInt(s.trim(), 10))
              .filter(n => !isNaN(n));
            for (const cid of colIds) {
              let col = Zotero.Collections?.get?.(cid);
              if (!col && Zotero.Collections?.getAsync) {
                col = await Zotero.Collections.getAsync(cid);
              }
              if (col && !col.deleted) collections.push(col);
            }
          }
          if (collections.length === 0) {
            collections.push(...this.getSelectedCollectionsFromPane(win));
          }
          if (collections.length > 0) {
            await this.ingestCollectionsAndOpenIndexBuilder(collections, win);
            return;
          }
        } catch (colErr) {
          Zotero.debug("[AcademicLens] Collection drop error: " + colErr);
        }
      }

      // 2. Otherwise parse comma-separated item IDs from the drag data
      const rawIDs = e.dataTransfer.getData("zotero/item");
      if (rawIDs) {
        const ids = rawIDs.split(",")
          .map(s => parseInt(s.trim(), 10))
          .filter(n => !isNaN(n));
        if (ids.length > 0) {
          await this.addItemsByIds(ids, win);
          return;
        }
      }

      // 3. Fallback: use whatever is currently selected in the library pane
      try {
        const selected = win.ZoteroPane?.getSelectedItems();
        if (selected && selected.length > 0) {
          await this.addItems(selected, win);
        }
      } catch (err) {
        Zotero.debug("[AcademicLens] Drop fallback error: " + err);
      }
    };

    // Attach with useCapture=true so we intercept before child elements
    mountVBox.addEventListener("dragenter", onDragEnter, true);
    mountVBox.addEventListener("dragover",  onDragOver,  true);
    mountVBox.addEventListener("dragleave", onDragLeave, true);
    mountVBox.addEventListener("drop",      onDrop,      true);
  },

  /* ============================================================
     Toggle Sidebar
  ============================================================ */

  toggleSidebar(win, forceState = null) {
    try {
      this._toggleSidebarImpl(win, forceState);
    } catch (err) {
      Zotero.debug("[AcademicLens] toggleSidebar FAILED: " + err + "\n" + (err && err.stack));
      Zotero.logError(err);
    }
  },

  _toggleSidebarImpl(win, forceState = null) {
    if (!win || win.closed || !win.document) return;
    const doc = win.document;

    const domItemPane    = doc.getElementById("zotero-item-pane");
    const domContextPane = doc.getElementById("zotero-context-pane");
    const tbBtn          = doc.getElementById("zotero-academic-lens-tb-toggle");

    // Lazily mount if the container exists but our pane is missing
    if (domItemPane && !doc.getElementById("academic-lens-pane-library")) {
      domItemPane.appendChild(this.createSidebarMount(win, "library"));
    }
    if (domContextPane && !doc.getElementById("academic-lens-pane-reader")) {
      domContextPane.appendChild(this.createSidebarMount(win, "reader"));
    }

    const alPaneLib = doc.getElementById("academic-lens-pane-library");
    const alPaneRdr = doc.getElementById("academic-lens-pane-reader");

    const isLibraryTab = win.Zotero_Tabs
      ? (typeof win.Zotero_Tabs.selectedIsLibrary === "boolean"
          ? win.Zotero_Tabs.selectedIsLibrary
          : (win.Zotero_Tabs.selectedType === "library" || win.Zotero_Tabs.selectedType === "library-unloaded" || !win.Zotero_Tabs.selectedType))
      : Boolean(domItemPane);

    const isReaderTab = Boolean(
      (!isLibraryTab && domContextPane) ||
      (!domItemPane && domContextPane)
    );

    const prevWinState = this.windows.get(win) || { isOpen: false, isMaximized: false };
    const wasOpen    = Boolean(prevWinState.isOpen);
    const shouldOpen = forceState !== null ? forceState : !wasOpen;

    Zotero.debug(`[AcademicLens] toggleSidebar: shouldOpen=${shouldOpen}, isReaderTab=${isReaderTab}, wasOpen=${wasOpen}`);

    // Helpers: show our pane inside a container (hiding native children), or restore the container
    const showIn = (container, pane) => {
      for (const child of container.children) {
        if (child !== pane) child.style.display = "none";
      }
      pane.style.display = "flex";
    };
    const hideIn = (container, pane) => {
      if (pane) pane.style.display = "none";
      if (!container) return;
      for (const child of container.children) {
        if (child !== pane) child.style.removeProperty("display");
      }
    };

    if (shouldOpen) {
      if (isReaderTab && domContextPane && alPaneRdr) {
        // Reader tab: only touch the context pane
        hideIn(domItemPane, alPaneLib);
        try {
          if (win.ZoteroContextPane?.collapsed) win.ZoteroContextPane.togglePane?.();
        } catch (_) {}
        showIn(domContextPane, alPaneRdr);
      } else if (domItemPane && alPaneLib) {
        // Library tab: only touch the item pane — never uncollapse the reader context pane here
        hideIn(domContextPane, alPaneRdr);
        try {
          if (win.ZoteroPane?.itemPane?.collapsed) win.ZoteroPane.itemPane.collapsed = false;
        } catch (_) {}
        showIn(domItemPane, alPaneLib);
      }

      tbBtn?.setAttribute("aria-pressed", "true");
      if (tbBtn?.toggleAttribute) tbBtn.toggleAttribute("selected", true);
      else tbBtn?.setAttribute("selected", "true");
      this.windows.set(win, { isOpen: true, isMaximized: Boolean(prevWinState.isMaximized) });
      this.applyMaximizeState(win, Boolean(prevWinState.isMaximized));
      this.observeItemPane(win);
    } else {
      this.applyMaximizeState(win, false);
      hideIn(domItemPane, alPaneLib);
      hideIn(domContextPane, alPaneRdr);

      tbBtn?.setAttribute("aria-pressed", "false");
      if (tbBtn?.toggleAttribute) tbBtn.toggleAttribute("selected", false);
      else tbBtn?.removeAttribute("selected");
      this.windows.set(win, { isOpen: false, isMaximized: false });
      this.unobserveItemPane(win);
    }
  },

  /* ============================================================
     Maximise / Restore Panel (Antigravity Code Viewer Style)
  ============================================================ */

  toggleMaximize(win, forceState = null) {
    if (!win || win.closed || !win.document) return;
    const winState = this.windows.get(win) || { isOpen: true, isMaximized: false };
    const nextMaximized = forceState !== null ? Boolean(forceState) : !winState.isMaximized;

    this.windows.set(win, { ...winState, isMaximized: nextMaximized });
    this.applyMaximizeState(win, nextMaximized);
    Zotero.debug(`[AcademicLens] Panel maximised: ${nextMaximized}`);
  },

  applyMaximizeState(win, isMaximized) {
    if (!win || win.closed || !win.document) return;
    const doc = win.document;

    const toolbar = doc.getElementById("zotero-tabs-toolbar") || doc.getElementById("navigator-toolbox");
    const topOffset = toolbar ? Math.max(0, Math.round(toolbar.getBoundingClientRect().bottom)) : 0;

    const panes = [
      doc.getElementById("academic-lens-pane-library"),
      doc.getElementById("academic-lens-pane-reader"),
    ].filter(Boolean);

    const containers = [
      doc.getElementById("zotero-item-pane"),
      doc.getElementById("zotero-context-pane"),
    ].filter(Boolean);

    // Always restore any container fallback styles first before re-evaluating
    containers.forEach(container => {
      container.classList.remove("al-container-maximized");
      if (container.dataset && container.dataset.alPrevStyle !== undefined) {
        const prev = container.dataset.alPrevStyle;
        if (prev) {
          container.setAttribute("style", prev);
        } else {
          container.removeAttribute("style");
        }
        delete container.dataset.alPrevStyle;
      }
    });

    panes.forEach(pane => {
      const htmlRoot = pane.querySelector(".al-html-root");
      const maxBtn   = pane.querySelector("#al-btn-maximize");

      if (isMaximized) {
        pane.classList.add("al-maximized");
        htmlRoot?.classList.add("al-maximized");

        pane.style.setProperty("position", "fixed", "important");
        pane.style.setProperty("top", `${topOffset}px`, "important");
        pane.style.setProperty("left", "0px", "important");
        pane.style.setProperty("right", "0px", "important");
        pane.style.setProperty("bottom", "0px", "important");
        pane.style.setProperty("width", "100vw", "important");
        pane.style.setProperty("max-width", "100vw", "important");
        pane.style.setProperty("height", `calc(100vh - ${topOffset}px)`, "important");
        pane.style.setProperty("z-index", "99999", "important");

        if (maxBtn) {
          maxBtn.textContent = this.getMaximizeIcon(true);
          maxBtn.setAttribute("title", "Restore Panel Size (Esc)");
          maxBtn.setAttribute("aria-label", "Restore Panel Size");
          maxBtn.setAttribute("aria-pressed", "true");
          maxBtn.classList.add("active");
          maxBtn.style.background = "#484854";
          maxBtn.style.borderColor = "#70707e";
          maxBtn.style.color = "#ffffff";
        }

        // If an ancestor has `contain` or `transform` that traps fixed positioning,
        // expand the immediate Zotero pane container as a fallback.
        const parentContainer = pane.parentElement;
        if (parentContainer && pane.style.display !== "none") {
          const rect = pane.getBoundingClientRect();
          if (win.innerWidth > 0 && rect.width < win.innerWidth * 0.85) {
            if (parentContainer.dataset && parentContainer.dataset.alPrevStyle === undefined) {
              parentContainer.dataset.alPrevStyle = parentContainer.getAttribute("style") || "";
            }
            parentContainer.classList.add("al-container-maximized");
            parentContainer.style.setProperty("position", "fixed", "important");
            parentContainer.style.setProperty("top", `${topOffset}px`, "important");
            parentContainer.style.setProperty("left", "0px", "important");
            parentContainer.style.setProperty("right", "0px", "important");
            parentContainer.style.setProperty("bottom", "0px", "important");
            parentContainer.style.setProperty("width", "100vw", "important");
            parentContainer.style.setProperty("max-width", "100vw", "important");
            parentContainer.style.setProperty("height", `calc(100vh - ${topOffset}px)`, "important");
            parentContainer.style.setProperty("z-index", "99998", "important");
          }
        }
      } else {
        pane.classList.remove("al-maximized");
        htmlRoot?.classList.remove("al-maximized");

        ["position", "top", "left", "right", "bottom", "max-width", "z-index"].forEach(prop => {
          pane.style.removeProperty(prop);
        });
        pane.style.width = "100%";
        pane.style.height = "100%";

        if (maxBtn) {
          maxBtn.textContent = this.getMaximizeIcon(false);
          maxBtn.setAttribute("title", "Maximise Panel");
          maxBtn.setAttribute("aria-label", "Maximise Panel");
          maxBtn.setAttribute("aria-pressed", "false");
          maxBtn.classList.remove("active");
          maxBtn.style.background = "#32323a";
          maxBtn.style.borderColor = "#484854";
          maxBtn.style.color = "#ffffff";
        }
      }
    });
  },

  /* ============================================================
     Restart Session (Clear chat, sources & active/last index)
  ============================================================ */

  restartSession(win = null) {
    // 1. Stop any active response stream
    if (this.isGenerating || this.abortController) {
      this.abortGeneration(win);
    }

    // 2. Clear conversation history, session logs, selected sources, and cached library search
    this.chatHistory = [];
    this.sessionLogs = [];
    this.sessionId = this.generateSessionId();
    this.selectedDocuments = [];
    this._librarySearchCache = null;

    // 3. Clear / deactivate the active (last trained) index from the current session
    //    (saved indexes remain on disk and can be reactivated anytime via the dropdown)
    const prevIndex = this.activeIndexName;
    if (prevIndex) {
      const entry = this.savedIndexes.get(prevIndex);
      if (entry && entry.binPath) {
        // Release in-memory float buffer so reactivation cleanly reloads from disk
        entry.vectors = null;
      }
    }
    this.activeIndexName = "";
    this.saveSettings();

    // 4. Reset UI across all open windows and both library/reader panes
    this.hideIndexProgress(0);
    this.hideIndexContents();
    this.hideIndexContextMenu();
    const winsToReset = [];
    if (win && !win.closed && win.document) winsToReset.push(win);
    if (this.windows) {
      for (const [w] of this.windows) {
        if (w && !w.closed && w.document && !winsToReset.includes(w)) {
          winsToReset.push(w);
        }
      }
    }

    winsToReset.forEach(w => {
      const roots = w.document.querySelectorAll(".al-html-root");
      roots.forEach(root => {
        const msgArea = root.querySelector("#al-messages-area");
        if (msgArea) {
          msgArea.innerHTML = this.getWelcomeMessageHTML();
          msgArea.scrollTop = 0;
        }
        const textarea = root.querySelector("#al-input-query");
        if (textarea) textarea.value = "";
      });
    });

    this.renderDocumentChips(win);
    const note = prevIndex
      ? `Session restarted — chat, sources, and active index "${prevIndex}" cleared.`
      : "Session restarted — chat and sources cleared.";
    this.renderIndexDropdowns(note, "info");

    // Auto-clear the transient restart notice after 3.5 s
    const hostWin = win || winsToReset[0];
    if (hostWin && hostWin.setTimeout) {
      hostWin.setTimeout(() => {
        if (!this.activeIndexName) {
          this.setIndexStatus(null, "", "");
        }
      }, 3500);
    }

    Zotero.debug("[AcademicLens] Session restarted from scratch.");
  },

  /* Re-apply sidebar visibility when the user switches between library and reader tabs */
  registerTabObserver() {
    if (this._tabObserverID) return;
    try {
      this._tabObserverID = Zotero.Notifier.registerObserver({
        notify: (event, type) => {
          if (type !== "tab" || event !== "select") return;
          for (const [win, state] of this.windows) {
            if (state?.isOpen) {
              win.setTimeout(() => this.toggleSidebar(win, true), 50);
            }
          }
        }
      }, ["tab"], "academic-lens");
    } catch (err) {
      Zotero.debug("[AcademicLens] Could not register tab observer: " + err);
    }
  },

  unregisterTabObserver() {
    if (!this._tabObserverID) return;
    try { Zotero.Notifier.unregisterObserver(this._tabObserverID); } catch (_) {}
    this._tabObserverID = null;
  },

  /* ============================================================
     Settings Window (pop-out, Beaver pattern)
  ============================================================ */

  openSettingsWindow(win) {
    if (this._settingsWindow && !this._settingsWindow.closed) {
      this._settingsWindow.focus();
      return;
    }

    const hostWin = win || (typeof Zotero !== "undefined" && Zotero.getMainWindow ? Zotero.getMainWindow() : window);
    const settingsURL = "chrome://academic-lens/content/settings.xhtml";
    const opened = hostWin.openDialog(
      settingsURL,
      "academic-lens-settings-window",
      "chrome,resizable,centerscreen,dialog=false,width=560,height=640",
      null
    );

    if (opened) {
      this._settingsWindow = opened;
      opened.addEventListener("unload", () => {
        this._settingsWindow = null;
        this.updateAllSidebars();
      }, { once: true });
    }

    Zotero.debug("[AcademicLens] Opened settings window.");
  },

  /* ============================================================
     Item Ingestion (Automatic PDF → .txt + Abstract & Metadata)
  ============================================================ */

  toggleAbstractOnly(win = null, forceState = null) {
    this.abstractOnly = forceState !== null ? Boolean(forceState) : !this.abstractOnly;
    try {
      Zotero.Prefs?.set?.("extensions.academic-lens.abstractOnly", Boolean(this.abstractOnly));
    } catch (_) {}
    Zotero.debug(`[AcademicLens] Developer Abstract-Only mode: ${this.abstractOnly}`);
    this.renderDocumentChips(win);
  },

  async addItemsByIds(ids, win) {
    if (!ids || ids.length === 0) return;
    try {
      const items = await Zotero.Items.getAsync(ids);
      await this.addItems(items, win);
    } catch (err) {
      Zotero.debug("[AcademicLens] Failed to load items: " + err);
    }
  },

  async buildDocEntryFromItem(rawItem, win, options = {}) {
    if (!rawItem) return null;

    let item = rawItem;
    let directAttachment = null;

    // Support dragging/selecting either a regular parent item OR a child PDF/TXT attachment directly
    try {
      if (rawItem.isAttachment && rawItem.isAttachment()) {
        directAttachment = rawItem;
        if (rawItem.parentItemID) {
          const parent = await Zotero.Items.getAsync(rawItem.parentItemID);
          if (parent && parent.isRegularItem && parent.isRegularItem()) {
            item = parent;
          }
        }
      }
    } catch (_) {}

    const isReg = Boolean(item.isRegularItem && item.isRegularItem());
    const isAtt = Boolean(item.isAttachment && item.isAttachment());
    if (!isReg && !isAtt) return null;

    const title    = item.getField("title") || directAttachment?.getField?.("title") || "Untitled";
    const creators = (isReg && item.getCreators) ? (item.getCreators() || []) : [];
    const firstAuthor = creators.length > 0
      ? (creators[0].lastName || creators[0].name || "Unknown")
      : "Unknown";
    const authors  = creators.map(c => c.lastName || c.name).filter(Boolean).join(", ") || firstAuthor;
    const rawDate  = (isReg && (item.getField("date") || item.getField("year"))) || "";
    const yearMatch = String(rawDate).match(/\b(19\d{2}|20\d{2})\b/);
    const year     = yearMatch ? yearMatch[1] : (rawDate ? String(rawDate).substring(0, 4) : "n.d.");
    const abstract = isReg ? this.normalizeWs(item.getField("abstractNote") || "") : "";
    const doi      = isReg ? item.getField("DOI") : "";
    const url      = item.getField("url") || (doi ? `https://doi.org/${doi}` : "");
    const display  = isReg ? `${firstAuthor} (${year})` : title;

    const docEntry = {
      id: item.id,
      title,
      firstAuthor,
      authors,
      year,
      abstract,
      url,
      display,
      hasPdf: false,
      isExtracting: !options.skipExtraction,
      fullText: "",
      txtPath: null,
      _extractPromise: null,
    };

    if (!options.skipExtraction) {
      const p = this.extractItemPdfToTxt(item, directAttachment, docEntry, win, {
        cacheOnly: Boolean(options.cacheOnly),
      });
      docEntry._extractPromise = p;
    }
    return docEntry;
  },

  async addItems(items, win, onExtractProgress = null) {
    const list = Array.isArray(items) ? items : [items];
    const extractionTasks = [];

    for (const rawItem of list) {
      if (!rawItem) continue;
      const docEntry = await this.buildDocEntryFromItem(rawItem, win);
      if (!docEntry) continue;
      if (this.selectedDocuments.some(d => d.id === docEntry.id)) continue; // no dups

      this.selectedDocuments.push(docEntry);
      if (docEntry._extractPromise) {
        extractionTasks.push(docEntry._extractPromise);
      }
    }

    this.renderDocumentChips(win);
    if (extractionTasks.length > 0) {
      if (typeof onExtractProgress === "function") {
        let done = 0;
        const total = extractionTasks.length;
        await Promise.allSettled(
          extractionTasks.map(p =>
            Promise.resolve(p).finally(() => {
              done++;
              try { onExtractProgress(done, total); } catch (_) {}
            })
          )
        );
      } else {
        await Promise.allSettled(extractionTasks);
      }
      this.renderDocumentChips(win);
    }
  },

  /**
   * Builds (or reuses a 60s TTL) lightweight in-memory metadata index for fast
   * keyword search without running repeated Zotero full-text SQLite scans.
   */
  async getFastLibrarySearchEntries(libraryID) {
    const now = Date.now();
    if (
      this._librarySearchCache &&
      this._librarySearchCache.libraryID === libraryID &&
      (now - this._librarySearchCache.timestamp) < 60000
    ) {
      return this._librarySearchCache.entries;
    }

    const entries = [];
    try {
      const allLibraryItems = await Zotero.Items.getAll(libraryID, false, false);
      if (Array.isArray(allLibraryItems)) {
        for (const it of allLibraryItems) {
          if (!it || it.deleted || !it.isRegularItem || !it.isRegularItem()) continue;
          const title = String(it.getField("title") || "").toLowerCase();
          const abstract = String(it.getField("abstractNote") || "").toLowerCase();
          const creators = (it.getCreators ? (it.getCreators() || []) : [])
            .map(c => `${c.lastName || ""} ${c.name || ""}`)
            .join(" ")
            .toLowerCase();
          const tags = (it.getTags ? (it.getTags() || []) : [])
            .map(t => (typeof t === "string" ? t : (t.tag || "")))
            .join(" ")
            .toLowerCase();
          entries.push({ id: it.id, title, abstract, creators, tags });
        }
      }
    } catch (err) {
      Zotero.debug("[AcademicLens] Fast library cache load warning: " + err);
    }

    this._librarySearchCache = { libraryID, timestamp: now, entries };
    return entries;
  },

  /**
   * Lightweight, fast keyword search across the active Zotero library.
   * Matches up to 4 keywords directly against cached title/tags/authors/abstract
   * and returns 1–3 top papers without blocking on heavy PDF.js extraction.
   */
  async searchLibraryPapers(query, win, minResults = 1, maxResults = 3) {
    if (!query || !String(query).trim()) return [];

    const stopWords = new Set([
      "the", "and", "for", "that", "this", "with", "from", "what", "are", "how",
      "which", "where", "when", "who", "why", "does", "did", "can", "could",
      "would", "should", "will", "was", "were", "been", "have", "has", "had",
      "into", "between", "about", "these", "those", "their", "they", "them",
      "paper", "papers", "article", "articles", "study", "studies", "research",
      "find", "search", "show", "list", "explain", "summarize", "compare",
      "discuss", "describe", "using", "used", "based", "main", "key", "findings"
    ]);

    const tokens = String(query)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, " ")
      .split(/\s+/)
      .filter(w => w.length >= 2);

    let keywords = tokens.filter(
      w => !stopWords.has(w) && (w.length >= 3 || /^(ai|ml|vr|ar|xr|3d|2d|ui|ux|llm|rag|nlp|hci|iot)$/.test(w))
    );
    if (keywords.length === 0) keywords = tokens;
    // Keep top 4 unique most specific (longest) keywords for fastest scan
    keywords = Array.from(new Set(keywords))
      .sort((a, b) => b.length - a.length)
      .slice(0, 4);
    if (keywords.length === 0) return [];

    let libraryID = Zotero.Libraries?.userLibraryID || 1;
    try {
      const zp = win?.ZoteroPane;
      if (zp && typeof zp.getSelectedLibraryIDs === "function") {
        const ids = zp.getSelectedLibraryIDs();
        if (Array.isArray(ids) && ids.length > 0 && ids[0]) {
          libraryID = ids[0];
        }
      } else if (zp && typeof zp.getSelectedLibraryID === "function") {
        libraryID = zp.getSelectedLibraryID() || libraryID;
      }
    } catch (_) {}

    const entries = await this.getFastLibrarySearchEntries(libraryID);
    if (entries.length === 0) return [];

    // Simple fast substring scoring (no SQLite full-text scans, no regexes, no stemming)
    const scored = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      let score = 0;
      let hits = 0;
      for (let k = 0; k < keywords.length; k++) {
        const kw = keywords[k];
        let kwScore = 0;
        if (e.title.includes(kw)) kwScore += 4;
        if (e.tags.includes(kw) || e.creators.includes(kw)) kwScore += 2;
        if (e.abstract.includes(kw)) kwScore += 1;
        if (kwScore > 0) {
          score += kwScore;
          hits++;
        }
      }
      if (score > 0) {
        if (hits > 1) score += hits * 2;
        scored.push({ id: e.id, score });
      }
    }

    if (scored.length === 0) return [];
    scored.sort((a, b) => b.score - a.score);

    const topScore = scored[0].score;
    const chosenIds = [];
    for (let i = 0; i < scored.length && chosenIds.length < maxResults; i++) {
      if (chosenIds.length < minResults || scored[i].score >= topScore * 0.4) {
        chosenIds.push(scored[i].id);
      }
    }

    const fetched = await Zotero.Items.getAsync(chosenIds);
    const itemList = Array.isArray(fetched) ? fetched : (fetched ? [fetched] : []);
    // Preserve relevance order
    const byId = new Map(itemList.filter(Boolean).map(it => [it.id, it]));
    const orderedItems = chosenIds.map(id => byId.get(id)).filter(Boolean);

    Zotero.debug(`[AcademicLens] Fast keyword search for "${query}" matched ${orderedItems.length} paper(s) out of ${entries.length}.`);

    // Build docEntries using cacheOnly extraction (reads existing .txt/.zotero-ft-cache in ~2ms, never stalls on PDF.js)
    const docEntries = [];
    const extractionPromises = [];
    for (const item of orderedItems) {
      const docEntry = await this.buildDocEntryFromItem(item, win, {
        cacheOnly: true,
        skipExtraction: Boolean(this.abstractOnly),
      });
      if (docEntry) {
        docEntries.push(docEntry);
        if (docEntry._extractPromise) {
          extractionPromises.push(docEntry._extractPromise);
        }
      }
    }

    if (extractionPromises.length > 0) {
      await Promise.allSettled(extractionPromises);
    }

    return docEntries;
  },

  async extractItemPdfToTxt(item, directAttachment, docEntry, win, options = {}) {
    const cacheOnly = Boolean(options.cacheOnly);
    try {
      const candidateAttachments = [];
      if (directAttachment) {
        candidateAttachments.push(directAttachment);
      }

      if (item.isRegularItem && item.isRegularItem()) {
        try {
          if (typeof item.getBestAttachment === "function") {
            const best = await item.getBestAttachment();
            if (best && !candidateAttachments.some(a => a.id === best.id)) {
              candidateAttachments.push(best);
            }
          }
        } catch (_) {}

        if (!cacheOnly || candidateAttachments.length === 0) {
          try {
            const attIds = (typeof item.getAttachments === "function") ? (item.getAttachments() || []) : [];
            if (attIds.length > 0) {
              const atts = await Zotero.Items.getAsync(attIds);
              for (const a of (Array.isArray(atts) ? atts : [atts])) {
                if (a && !candidateAttachments.some(existing => existing.id === a.id)) {
                  candidateAttachments.push(a);
                }
              }
            }
          } catch (_) {}
        }
      }

      const isPdfAtt = (att) => Boolean(
        att && (
          (typeof att.isPDFAttachment === "function" && att.isPDFAttachment()) ||
          att.attachmentContentType === "application/pdf" ||
          String(att.attachmentFilename || "").toLowerCase().endsWith(".pdf")
        )
      );

      const isTxtAtt = (att) => Boolean(
        att && (
          att.attachmentContentType === "text/plain" ||
          String(att.attachmentFilename || "").toLowerCase().endsWith(".txt")
        )
      );

      const pdfAtt = candidateAttachments.find(isPdfAtt);
      const txtAtt = candidateAttachments.find(isTxtAtt);

      let extractedText = "";
      let savedTxtPath = null;

      if (pdfAtt) {
        docEntry.hasPdf = true;
        const pdfPath = (typeof pdfAtt.getFilePathAsync === "function")
          ? await pdfAtt.getFilePathAsync()
          : (typeof pdfAtt.getFilePath === "function" ? pdfAtt.getFilePath() : null);

        const targetTxtPath = pdfPath ? pdfPath.replace(/\.pdf$/i, ".txt") : null;

        // 1. If a converted .txt file already exists alongside the PDF, read it first
        if (targetTxtPath) {
          try {
            if (typeof IOUtils !== "undefined" && IOUtils.exists && await IOUtils.exists(targetTxtPath)) {
              extractedText = await IOUtils.readUTF8(targetTxtPath);
              if (extractedText && extractedText.trim()) {
                savedTxtPath = targetTxtPath;
              }
            } else if (Zotero.File?.pathToFile) {
              const nsTxtFile = Zotero.File.pathToFile(targetTxtPath);
              if (nsTxtFile && nsTxtFile.exists()) {
                extractedText = await Zotero.File.getContentsAsync(nsTxtFile.path);
                if (extractedText && extractedText.trim()) {
                  savedTxtPath = targetTxtPath;
                }
              }
            }
          } catch (_) {}
        }

        // 2. Fast cache check (Zotero 7–10 compatible: avoids removed/changed Fulltext indexing methods in Zotero 10)
        const ftService = Zotero.Fulltext || Zotero.FullText || null;
        if (!extractedText || !extractedText.trim()) {
          try {
            if (ftService && typeof ftService.getItemCacheFile === "function") {
              const cacheFile = ftService.getItemCacheFile(pdfAtt);
              if (cacheFile && cacheFile.exists()) {
                extractedText = await Zotero.File.getContentsAsync(cacheFile.path);
              }
            }
          } catch (ftErr) {
            Zotero.debug("[AcademicLens] Fulltext cache read warning: " + ftErr);
          }
        }

        if (!extractedText || !extractedText.trim()) {
          try {
            if (ftService && typeof ftService.getItemContent === "function") {
              const itemContent = await ftService.getItemContent(pdfAtt.id);
              if (itemContent && typeof itemContent.content === "string" && itemContent.content.trim()) {
                extractedText = itemContent.content;
              } else if (typeof itemContent === "string" && itemContent.trim()) {
                extractedText = itemContent;
              }
            }
          } catch (_) {}
        }

        // 3. Active extraction (skipped in cacheOnly fast mode):
        //    Prefer Zotero.PDFWorker.getFullText (stable across Zotero 7–10), then legacy Fulltext.indexItems fallback
        if (!cacheOnly && (!extractedText || !extractedText.trim())) {
          try {
            const workerRes = await Zotero.PDFWorker?.getFullText?.(pdfAtt.id);
            if (workerRes && typeof workerRes.text === "string" && workerRes.text.trim()) {
              extractedText = workerRes.text;
            }
          } catch (workerErr) {
            Zotero.debug("[AcademicLens] PDFWorker extraction warning: " + workerErr);
          }
        }

        if (!cacheOnly && (!extractedText || !extractedText.trim()) && ftService) {
          try {
            if (typeof ftService.indexItems === "function") {
              try {
                await ftService.indexItems([pdfAtt.id], { complete: true });
              } catch (_) {
                try { await ftService.indexItems([pdfAtt.id]); } catch (_2) {}
              }
            }
            if (typeof ftService.getItemCacheFile === "function") {
              const cacheFile = ftService.getItemCacheFile(pdfAtt);
              if (cacheFile && cacheFile.exists()) {
                extractedText = await Zotero.File.getContentsAsync(cacheFile.path);
              }
            }
            if ((!extractedText || !extractedText.trim()) && typeof ftService.getItemContent === "function") {
              const itemContent = await ftService.getItemContent(pdfAtt.id);
              if (itemContent && typeof itemContent.content === "string" && itemContent.content.trim()) {
                extractedText = itemContent.content;
              } else if (typeof itemContent === "string" && itemContent.trim()) {
                extractedText = itemContent;
              }
            }
          } catch (ftErr) {
            Zotero.debug("[AcademicLens] Legacy Fulltext fallback warning: " + ftErr);
          }
        }

        // 4. Write converted .txt file alongside the PDF in Zotero storage (only outside cacheOnly fast mode)
        if (!cacheOnly && extractedText && extractedText.trim() && targetTxtPath && !savedTxtPath) {
          try {
            if (typeof IOUtils !== "undefined" && IOUtils.writeUTF8) {
              await IOUtils.writeUTF8(targetTxtPath, extractedText);
              savedTxtPath = targetTxtPath;
            } else if (Zotero.File?.putContentsAsync && Zotero.File?.pathToFile) {
              await Zotero.File.putContentsAsync(Zotero.File.pathToFile(targetTxtPath), extractedText);
              savedTxtPath = targetTxtPath;
            }
            Zotero.debug(`[AcademicLens] Converted PDF to TXT: ${targetTxtPath} (${extractedText.length} chars)`);
          } catch (writeErr) {
            Zotero.debug("[AcademicLens] Could not write .txt file alongside PDF: " + writeErr);
          }
        }
      } else if (txtAtt) {
        // Direct .txt attachment support
        try {
          const txtPath = (typeof txtAtt.getFilePathAsync === "function")
            ? await txtAtt.getFilePathAsync()
            : null;
          if (txtPath) {
            extractedText = await Zotero.File.getContentsAsync(txtPath);
            savedTxtPath = txtPath;
            docEntry.hasPdf = true;
          }
        } catch (_) {}
      }

      if (extractedText && extractedText.trim()) {
        docEntry.fullText = this.normalizePdfText(extractedText);
        docEntry.txtPath  = savedTxtPath;
      }
    } catch (err) {
      Zotero.debug("[AcademicLens] PDF extraction error: " + err);
    } finally {
      docEntry.isExtracting = false;
      if (!cacheOnly) {
        this.renderDocumentChips(win);
      }
    }
  },

  normalizePdfText(text) {
    if (!text) return "";
    return text
      .replace(/\r\n/g, "\n")
      .replace(/[ \t\u3000]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  },

  removeDocument(id, win) {
    this.selectedDocuments = this.selectedDocuments.filter(d => d.id !== id);
    this.renderDocumentChips(win);
  },

  clearSelectedDocuments(win) {
    this.selectedDocuments = [];
    this.renderDocumentChips(win);
  },

  renderDocumentChips(win = null) {
    const winsToUpdate = [];
    if (win && !win.closed && win.document) {
      winsToUpdate.push(win);
    }
    if (this.windows) {
      for (const [w] of this.windows) {
        if (w && !w.closed && w.document && !winsToUpdate.includes(w)) {
          winsToUpdate.push(w);
        }
      }
    }
    if (winsToUpdate.length === 0) {
      try {
        const mw = (typeof Zotero !== "undefined" && Zotero.getMainWindow) ? Zotero.getMainWindow() : null;
        if (mw && !mw.closed && mw.document) winsToUpdate.push(mw);
      } catch (_) {}
    }

    winsToUpdate.forEach(w => {
      const panes = w.document.querySelectorAll("#academic-lens-pane-library, #academic-lens-pane-reader");
      if (!panes || panes.length === 0) return;

      panes.forEach(pane => {
        const listContainer = pane.querySelector("#al-doc-list");
        const countSpan     = pane.querySelector("#al-doc-count");
        const devToggleBtn  = pane.querySelector("#al-btn-abstract-only");

        if (countSpan) countSpan.textContent = String(this.selectedDocuments.length);
        if (devToggleBtn) {
          devToggleBtn.classList.toggle("active", Boolean(this.abstractOnly));
          devToggleBtn.setAttribute("aria-pressed", this.abstractOnly ? "true" : "false");
          devToggleBtn.textContent = this.abstractOnly ? "Abstract-Only: ON" : "Mode: PDF + Abstract";
          devToggleBtn.style.borderColor = this.abstractOnly ? "#70707e" : "#484854";
          devToggleBtn.style.background = this.abstractOnly ? "#484854" : "#32323a";
          devToggleBtn.style.color = "#ffffff";
        }

        if (!listContainer) return;

        listContainer.innerHTML = "";

        this.selectedDocuments.forEach((doc, idx) => {
          const docOwner = pane.ownerDocument || w.document;
          const chip = docOwner.createElement("div");
          chip.className = "al-doc-chip";

          let badgeHtml = "";
          if (doc.isExtracting) {
            badgeHtml = `<span class="al-doc-source-badge extracting" title="Extracting text from attached PDF…">Extracting PDF…</span>`;
          } else if (doc.fullText && doc.fullText.length > 0) {
            const charK = Math.max(1, Math.round(doc.fullText.length / 1000));
            if (this.abstractOnly) {
              badgeHtml = `<span class="al-doc-source-badge abstract-dev" title="Abstract-Only developer mode active (PDF .txt extracted: ${charK}k chars, ignored in query)">Abstract Only (PDF ${charK}k)</span>`;
            } else {
              const pathHint = doc.txtPath ? `Saved: ${doc.txtPath}` : "Extracted from attached PDF";
              badgeHtml = `<span class="al-doc-source-badge pdf-ready" title="${this.escapeHtml(pathHint)}">PDF .txt (${charK}k chars)</span>`;
            }
          } else {
            badgeHtml = `<span class="al-doc-source-badge no-pdf" title="No PDF attachment detected; using abstract only">Abstract Only</span>`;
          }

          chip.innerHTML = `
            <div class="al-doc-info">
              <div class="al-doc-header-row">
                <span class="al-doc-header">[${idx + 1}] ${this.escapeHtml(doc.display)}</span>
                ${badgeHtml}
              </div>
              <div class="al-doc-title" title="${this.escapeHtml(doc.title)}">${this.escapeHtml(doc.title)}</div>
            </div>
            <span class="al-doc-remove" role="button" tabindex="0" title="Remove source" aria-label="Remove source" style="display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;min-width:20px;min-height:20px;border-radius:4px;background:#32323a;border:1px solid #484854;color:#ffffff;font-size:11px;font-weight:500;cursor:pointer;flex-shrink:0;user-select:none;margin-left:6px;line-height:1;text-align:center;">✕</span>
          `;
          const rmBtn = chip.querySelector(".al-doc-remove");
          rmBtn?.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.removeDocument(doc.id, w);
          });
          rmBtn?.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              e.stopPropagation();
              this.removeDocument(doc.id, w);
            }
          });
          listContainer.appendChild(chip);
        });
      });
    });
  },

  /* ============================================================
     Text Cleaning (ported from app.py)
  ============================================================ */

  normalizeWs(text) {
    if (!text) return "";
    return text.replace(/[ \t\u3000]+/g, " ").trim();
  },

  stripBracketCitations(text) {
    if (!text) return "";
    return text.replace(/\[\d+(?:,\s*\d+)*\]/g, "");
  },

  cleanMojibake(text) {
    if (!text) return "";
    return text
      .replace(/â\x80\x94/g, " - ")
      .replace(/â\x80\x99/g, "'")
      .replace(/â\x80\x9c/g, '"')
      .replace(/â\x80\x9d/g, '"');
  },

  formatBulletPoints(text) {
    if (!text) return "";
    return text.replace(/^- /gm, "• ");
  },

  cleanResponseTags(text) {
    if (!text) return "";
    return text
      .replace(/\|MESSAGE_ID\|[^|]*\|END_ID\|/g, "")
      .replace(/\|BIB_KEYWORDS\|[^|]*\|END_BIB\|/g, "")
      .replace(/\|SOURCES\|[^|]*\|END_SOURCES\|/g, "")
      .replace(/\|CONFIDENCE\|\d+\|/g, "")
      .trim();
  },

  /* ============================================================
     Prompt Generation & Chat
  ============================================================ */

  /**
   * Splits extracted PDF .txt into passages and selects the most relevant
   * excerpts for the user's query within `maxChars` so the prompt fits
   * within llama-server's 2048-token context window (`--ctx-size 2048`).
   */
  selectRelevantPdfExcerpts(fullText, query, maxChars = 2200) {
    if (!fullText || maxChars <= 0) return "";
    const cleaned = this.stripBracketCitations(fullText).trim();
    if (cleaned.length <= maxChars) return cleaned;

    // Split into ~500-char chunks along paragraph/sentence boundaries
    const chunkSize = 500;
    const chunks = [];
    let pos = 0;
    while (pos < cleaned.length) {
      let end = Math.min(pos + chunkSize, cleaned.length);
      if (end < cleaned.length) {
        const nextBreak = cleaned.lastIndexOf("\n", end);
        const nextDot   = cleaned.lastIndexOf(". ", end);
        if (nextBreak > pos + 200) end = nextBreak + 1;
        else if (nextDot > pos + 200) end = nextDot + 2;
      }
      const text = cleaned.slice(pos, end).trim();
      if (text.length > 40) {
        chunks.push({ idx: chunks.length, text });
      }
      pos = Math.max(pos + 1, end);
    }

    if (chunks.length === 0) return cleaned.slice(0, maxChars);

    // Extract query keywords (ignore stop words)
    const stopWords = new Set([
      "the", "and", "for", "that", "this", "with", "from", "what", "are", "how",
      "these", "papers", "paper", "study", "studies", "about", "used", "across",
      "into", "their", "they", "have", "has", "was", "were", "will", "can"
    ]);
    const queryTerms = String(query || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter(w => w.length >= 3 && !stopWords.has(w));

    const academicBoostTerms = [
      "result", "results", "finding", "findings", "method", "methodology",
      "conclusion", "conclusions", "contribution", "propose", "demonstrate",
      "experiment", "evaluation", "discussion", "summary", "we show"
    ];

    // Score each chunk
    const scored = chunks.map(c => {
      const lower = c.text.toLowerCase();
      // Skip likely bibliography / reference list chunks near the end
      const isRefList = /\b(references|bibliography|acknowledg(e)?ments)\b/i.test(lower) &&
        (c.text.match(/\b(19|20)\d{2}\b/g) || []).length >= 4;
      if (isRefList) return { ...c, score: -10 };

      let score = 0;
      for (const term of queryTerms) {
        let idx = lower.indexOf(term);
        let hits = 0;
        while (idx !== -1 && hits < 5) {
          hits++;
          idx = lower.indexOf(term, idx + term.length);
        }
        if (hits > 0) score += 4 + Math.min(hits, 3);
      }
      for (const boost of academicBoostTerms) {
        if (lower.includes(boost)) score += 1.5;
      }
      // Slight preference for early/mid body sections over boilerplate header/footer
      if (c.idx >= 1 && c.idx <= Math.ceil(chunks.length * 0.75)) {
        score += 1;
      }
      return { ...c, score };
    });

    scored.sort((a, b) => b.score - a.score || a.idx - b.idx);

    const selected = [];
    let usedChars = 0;
    for (const item of scored) {
      if (usedChars + item.text.length + 10 > maxChars) {
        if (selected.length === 0) {
          selected.push({ idx: item.idx, text: item.text.slice(0, maxChars) });
        }
        break;
      }
      selected.push(item);
      usedChars += item.text.length + 6;
    }

    // Re-order selected chunks in natural document order
    selected.sort((a, b) => a.idx - b.idx);
    return selected.map(s => s.text).join("\n...\n");
  },

  buildContext(docs = null, query = "", totalCharBudget = null) {
    const list = (docs && docs.length > 0) ? docs : this.selectedDocuments;
    const budget = totalCharBudget || this.DEFAULT_MAX_CONTEXT_CHARS || 3200;
    const perDocBudget = Math.max(400, Math.floor(budget / Math.max(1, list.length)));

    return list.map((doc, idx) => {
      let cleanAbstract = this.stripBracketCitations(doc.abstract || "No abstract available.");
      const useFullText = !this.abstractOnly && doc.fullText && doc.fullText.trim().length > 0;

      if (useFullText && cleanAbstract.length > Math.floor(perDocBudget * 0.45)) {
        cleanAbstract = cleanAbstract.slice(0, Math.floor(perDocBudget * 0.45)) + "…";
      } else if (!useFullText && cleanAbstract.length > perDocBudget) {
        cleanAbstract = cleanAbstract.slice(0, perDocBudget) + "…";
      }

      let bodySection = `Abstract: ${cleanAbstract}`;
      if (useFullText) {
        const pdfCharBudget = Math.max(250, perDocBudget - cleanAbstract.length - 120);
        const excerpts = this.selectRelevantPdfExcerpts(doc.fullText, query, pdfCharBudget);
        if (excerpts) {
          bodySection += `\nPDF Text Excerpts:\n${excerpts}`;
        }
      }

      return (
        `--- START SOURCE [${idx + 1}] ---\n` +
        `Title: ${doc.title}\n` +
        `Authors: ${doc.authors} (${doc.year})\n` +
        `${bodySection}\n` +
        `--- END SOURCE [${idx + 1}] ---`
      );
    }).join("\n\n");
  },

  renderMatchedPapersCard(msgEl, matchedDocs, win = null) {
    if (!msgEl || !matchedDocs || matchedDocs.length === 0) return;
    const doc = msgEl.ownerDocument || win?.document;
    if (!doc) return;

    msgEl.querySelector(".al-matched-papers-card")?.remove();

    const card = doc.createElement("div");
    card.className = "al-matched-papers-card";
    card.style.cssText = "display:flex;flex-direction:column;gap:6px;margin-bottom:10px;padding:8px 10px;background:#202028;border:1px solid #2e2e3a;border-radius:5px;";

    const hdr = doc.createElement("div");
    hdr.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;";

    const titleEl = doc.createElement("span");
    titleEl.style.cssText = "font-size:10.5px;font-weight:500;color:#ffffff;font-variant-numeric:tabular-nums;";
    titleEl.textContent = `Matched Library Papers (${matchedDocs.length})`;
    hdr.appendChild(titleEl);

    const addAllBtn = doc.createElement("span");
    addAllBtn.setAttribute("role", "button");
    addAllBtn.setAttribute("tabindex", "0");
    addAllBtn.style.cssText = "display:inline-flex;align-items:center;padding:2px 7px;background:#32323a;border:1px solid #484854;border-radius:4px;color:#ffffff;font-size:10px;font-weight:500;cursor:pointer;user-select:none;";
    addAllBtn.textContent = "+ Pin All to Sources";
    addAllBtn.title = "Add all matched papers to Selected Sources for follow-up questions";
    addAllBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      for (const d of matchedDocs) {
        if (!this.selectedDocuments.some(existing => existing.id === d.id)) {
          this.selectedDocuments.push({ ...d });
        }
      }
      this.renderDocumentChips(win);
      addAllBtn.textContent = "Pinned";
    });
    hdr.appendChild(addAllBtn);
    card.appendChild(hdr);

    const listEl = doc.createElement("div");
    listEl.style.cssText = "display:flex;flex-direction:column;gap:5px;";

    matchedDocs.forEach((d, idx) => {
      const row = doc.createElement("div");
      row.className = "al-matched-paper-row";
      row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 8px;background:#191920;border:1px solid #292932;border-radius:4px;cursor:pointer;";
      row.title = `Click to select "${d.title}" in Zotero`;

      const info = doc.createElement("div");
      info.style.cssText = "display:flex;flex-direction:column;min-width:0;flex:1;gap:2px;";

      const topLine = doc.createElement("div");
      topLine.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";

      const citeSpan = doc.createElement("span");
      citeSpan.style.cssText = "font-size:11px;font-weight:600;color:#ffffff;font-variant-numeric:tabular-nums;";
      citeSpan.textContent = `[${idx + 1}] ${d.display}`;
      topLine.appendChild(citeSpan);

      const badge = doc.createElement("span");
      const hasPdfTxt = Boolean(d.fullText && d.fullText.trim().length > 0);
      badge.className = "al-doc-source-badge " + (hasPdfTxt ? (this.abstractOnly ? "abstract-dev" : "pdf-ready") : "no-pdf");
      badge.textContent = hasPdfTxt
        ? (this.abstractOnly ? "Abstract Only" : "PDF .txt")
        : "Abstract";
      topLine.appendChild(badge);
      info.appendChild(topLine);

      const paperTitle = doc.createElement("div");
      paperTitle.style.cssText = "font-size:11px;color:#d4d4dc;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
      paperTitle.textContent = d.title;
      info.appendChild(paperTitle);

      row.appendChild(info);

      const addOneBtn = doc.createElement("span");
      addOneBtn.setAttribute("role", "button");
      addOneBtn.setAttribute("tabindex", "0");
      addOneBtn.style.cssText = "display:inline-flex;align-items:center;padding:2px 6px;background:#32323a;border:1px solid #484854;border-radius:4px;color:#ffffff;font-size:10px;font-weight:500;cursor:pointer;user-select:none;flex-shrink:0;";
      addOneBtn.textContent = "+ Pin";
      addOneBtn.title = "Add this paper to Selected Sources";
      addOneBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!this.selectedDocuments.some(existing => existing.id === d.id)) {
          this.selectedDocuments.push({ ...d });
          this.renderDocumentChips(win);
        }
        addOneBtn.textContent = "Pinned";
      });
      row.appendChild(addOneBtn);

      row.addEventListener("click", () => {
        try {
          if (win && win.ZoteroPane && d.id) {
            win.ZoteroPane.selectItem(d.id);
          }
        } catch (_) {}
      });

      listEl.appendChild(row);
    });

    card.appendChild(listEl);

    const contentEl = msgEl.querySelector(".al-msg-content");
    if (contentEl) {
      msgEl.insertBefore(card, contentEl);
    } else {
      msgEl.appendChild(card);
    }
  },

  /* ============================================================
     FAISS Indexing & Retrieval (ported from app.py)
  ============================================================ */

  async getIndexesDir() {
    try {
      let baseDir = Zotero.DataDirectory?.dir || "";
      if (!baseDir && typeof PathUtils !== "undefined" && PathUtils.profileDir) {
        baseDir = PathUtils.profileDir;
      }
      if (!baseDir) return null;

      const dirPath = (typeof PathUtils !== "undefined" && PathUtils.join)
        ? PathUtils.join(baseDir, "academic-lens-indexes")
        : (baseDir.replace(/[\\/]+$/, "") + "/academic-lens-indexes");

      if (typeof IOUtils !== "undefined" && IOUtils.makeDirectory) {
        await IOUtils.makeDirectory(dirPath, { ignoreExisting: true, createAncestors: true });
      } else if (Zotero.File?.pathToFile) {
        const nsDir = Zotero.File.pathToFile(dirPath);
        if (nsDir && !nsDir.exists()) {
          nsDir.create(Components.interfaces.nsIFile.DIRECTORY_TYPE, 0o755);
        }
      }
      return dirPath;
    } catch (err) {
      Zotero.debug("[AcademicLens] getIndexesDir error: " + err);
      return null;
    }
  },

  /**
   * Opens the FAISS indexes directory (<ZoteroDataDir>/academic-lens-indexes)
   * in Finder (macOS), File Explorer (Windows), or the system file manager (Linux).
   */
  async openIndexesFolder() {
    const dirPath = await this.getIndexesDir();
    if (!dirPath) {
      throw new Error("Could not resolve Academic Lens indexes directory.");
    }

    let nsDir = null;
    try {
      if (Zotero.File?.pathToFile) {
        nsDir = Zotero.File.pathToFile(dirPath);
      } else if (typeof Components !== "undefined" && Components.classes) {
        nsDir = Components.classes["@mozilla.org/file/local;1"]
          .createInstance(Components.interfaces.nsIFile);
        nsDir.initWithPath(dirPath);
      }
    } catch (_) {}

    if (nsDir) {
      try {
        if (!nsDir.exists()) {
          nsDir.create(Components.interfaces.nsIFile.DIRECTORY_TYPE, 0o755);
        }
      } catch (_) {}

      try {
        nsDir.launch();
        return dirPath;
      } catch (_) {
        try {
          nsDir.reveal();
          return dirPath;
        } catch (_) {}
      }
    }

    if (typeof Zotero !== "undefined" && Zotero.launchURL) {
      const normalized = dirPath.replace(/\\/g, "/");
      const fileUrl = normalized.startsWith("/") ? ("file://" + normalized) : ("file:///" + normalized);
      Zotero.launchURL(fileUrl);
      return dirPath;
    }

    throw new Error("Unable to open folder in file manager: " + dirPath);
  },

  sanitizeIndexName(rawName) {
    if (!rawName) return "faiss_index";
    return String(rawName)
      .trim()
      .replace(/\.(bin|faiss|pkl|json)$/i, "")
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 64) || "faiss_index";
  },

  /**
   * Port of LangChain's RecursiveCharacterTextSplitter from app.py:
   *   RecursiveCharacterTextSplitter(chunk_size=256, chunk_overlap=50, separators=["\n\n", "\n", ".", " ", ""])
   */
  recursiveCharacterTextSplit(text, chunkSize = 256, chunkOverlap = 50, separators = ["\n\n", "\n", ".", " ", ""]) {
    const clean = String(text || "").trim();
    if (!clean) return [];
    if (clean.length <= chunkSize) return [clean];

    const splitRec = (str, sepIdx) => {
      if (str.length <= chunkSize || sepIdx >= separators.length) {
        const hardChunks = [];
        const step = Math.max(1, chunkSize - chunkOverlap);
        for (let i = 0; i < str.length; i += step) {
          const piece = str.slice(i, i + chunkSize).trim();
          if (piece) hardChunks.push(piece);
          if (i + chunkSize >= str.length) break;
        }
        return hardChunks;
      }

      const sep = separators[sepIdx];
      if (sep === "") {
        return splitRec(str, separators.length);
      }

      const rawParts = str.split(sep);
      if (rawParts.length <= 1) {
        return splitRec(str, sepIdx + 1);
      }

      const parts = [];
      for (let i = 0; i < rawParts.length; i++) {
        const p = (i < rawParts.length - 1 && sep === ".") ? (rawParts[i] + ".") : rawParts[i];
        if (p.trim()) parts.push(p.trim());
      }

      const merged = [];
      let current = "";
      const joiner = (sep === "\n\n" || sep === "\n") ? "\n" : " ";

      for (const part of parts) {
        if (part.length > chunkSize) {
          if (current) {
            merged.push(current);
            current = "";
          }
          const subPieces = splitRec(part, sepIdx + 1);
          for (const sp of subPieces) merged.push(sp);
          continue;
        }

        const candidate = current ? (current + joiner + part) : part;
        if (candidate.length <= chunkSize) {
          current = candidate;
        } else {
          if (current) merged.push(current);
          // Carry overlap from the end of `current`
          if (chunkOverlap > 0 && current.length > chunkOverlap) {
            let overlapTail = current.slice(current.length - chunkOverlap);
            const firstSpace = overlapTail.indexOf(" ");
            if (firstSpace > 0 && firstSpace < overlapTail.length - 1) {
              overlapTail = overlapTail.slice(firstSpace + 1);
            }
            const overlappedCandidate = (overlapTail + joiner + part).trim();
            current = overlappedCandidate.length <= chunkSize ? overlappedCandidate : part;
          } else {
            current = part;
          }
        }
      }
      if (current) merged.push(current);
      return merged;
    };

    return splitRec(clean, 0);
  },

  /**
   * Port of build_chunks_from_folder in app.py (lines 303-313).
   * Splits each selected Zotero document into chunks with source metadata.
   */
  buildChunksFromDocs(docs, chunkSize = 256, chunkOverlap = 50) {
    const chunkDocs = [];
    const list = Array.isArray(docs) ? docs : [];

    for (const doc of list) {
      if (!doc) continue;
      const useFullText = !this.abstractOnly && doc.fullText && doc.fullText.trim().length > 0;
      const rawBody = useFullText
        ? `${doc.title}. ${doc.authors} (${doc.year}). ${doc.abstract || ""}\n${doc.fullText}`
        : `${doc.title}. ${doc.authors} (${doc.year}). ${doc.abstract || "No abstract available."}`;

      const raw = this.normalizeWs(this.stripBracketCitations(rawBody));
      if (!raw) continue;

      const chunks = this.recursiveCharacterTextSplit(raw, chunkSize, chunkOverlap);
      const sourcePath = doc.txtPath || `${doc.display} - ${doc.title}.txt`;

      chunks.forEach((ch, i) => {
        chunkDocs.push({
          page_content: ch,
          metadata: {
            source: sourcePath,
            docId: doc.id,
            title: doc.title,
            authors: doc.authors,
            firstAuthor: doc.firstAuthor,
            year: doc.year,
            display: doc.display,
            url: doc.url || "#",
            abstract: doc.abstract || "",
            hasPdf: Boolean(doc.hasPdf || useFullText),
            chunk_index: i,
            total_chars: raw.length
          }
        });
      });
    }
    return chunkDocs;
  },

  /**
   * Deterministic 512-dim local feature-hashing + n-gram/word-stem embedder.
   * Used when the endpoint does not expose /v1/embeddings so FAISS IndexFlatIP
   * creation and cosine retrieval work reliably on any local setup.
   */
  computeLocalEmbeddings(inputs, dim = 512) {
    const stopWords = new Set([
      "the", "and", "for", "that", "this", "with", "from", "what", "are", "how",
      "was", "were", "been", "have", "has", "had", "into", "onto", "within",
      "these", "those", "their", "they", "them", "there", "here", "some", "such"
    ]);

    const fnv1a = (str, seed = 2166136261) => {
      let h = seed >>> 0;
      for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
      }
      return h >>> 0;
    };

    const stem = (w) => {
      if (w.length < 5) return w;
      return w.replace(/(?:ing|tion|sion|ment|ness|able|ible|ive|ous|ies|es|ed|s)$/i, (m) => (m === "ies" ? "y" : "")) || w;
    };

    return (inputs || []).map(text => {
      const vec = new Float32Array(dim);
      const clean = String(text || "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, " ")
        .replace(/\s+/g, " ")
        .trim();

      const words = clean.split(" ").filter(w => w.length >= 2);
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const weight = stopWords.has(w) ? 0.25 : 1.5;
        const st = stem(w);

        // Unigram + stemmed unigram
        const h1 = fnv1a(w);
        vec[h1 % dim] += (h1 & 1 ? 1 : -1) * weight;

        const hStem = fnv1a("st:" + st);
        vec[hStem % dim] += (hStem & 1 ? 1 : -1) * (weight * 1.2);

        // Word bigram
        if (i + 1 < words.length) {
          const bg = w + "_" + words[i + 1];
          const hBg = fnv1a("bg:" + bg);
          vec[hBg % dim] += (hBg & 1 ? 1 : -1) * (weight * 0.9);
        }

        // Character 3-grams and 4-grams for morphological/fuzzy matching
        if (!stopWords.has(w) && w.length >= 3) {
          const padded = `^${w}$`;
          for (let j = 0; j <= padded.length - 3; j++) {
            const tri = padded.slice(j, j + 3);
            const hTri = fnv1a("c3:" + tri);
            vec[hTri % dim] += (hTri & 1 ? 1 : -1) * 0.35;
          }
        }
      }

      // L2 normalize row
      let normSq = 0;
      for (let d = 0; d < dim; d++) normSq += vec[d] * vec[d];
      const norm = Math.sqrt(normSq) + 1e-8;
      const out = new Array(dim);
      for (let d = 0; d < dim; d++) out[d] = vec[d] / norm;
      return out;
    });
  },

  async computeLocalEmbeddingsAsync(inputs, dim = 512, onProgress = null) {
    const list = inputs || [];
    const total = list.length;
    if (total === 0) return [];
    const batchSize = 150;
    const out = [];
    for (let i = 0; i < total; i += batchSize) {
      const slice = list.slice(i, i + batchSize);
      const vecs = this.computeLocalEmbeddings(slice, dim);
      for (let k = 0; k < vecs.length; k++) out.push(vecs[k]);
      if (typeof onProgress === "function") {
        try { onProgress(Math.min(total, i + slice.length), total); } catch (_) {}
      }
      if (i + batchSize < total) {
        await new Promise(r => setTimeout(r, 0));
      }
    }
    return out;
  },

  /**
   * Port of call_nexa_embeddings in app.py (lines 225-241).
   * Calls /v1/embeddings in batches of B=64; falls back cleanly to local 512-dim
   * embeddings if the active endpoint does not serve an embeddings model.
   */
  async callNexaEmbeddings(inputs, win = null, forceMode = null, onProgress = null) {
    if (!inputs || inputs.length === 0) {
      return { vectors: [], embedMode: "local", embedModel: "local-512", dim: 512 };
    }

    if (forceMode === "local") {
      const vecs = typeof onProgress === "function"
        ? await this.computeLocalEmbeddingsAsync(inputs, 512, onProgress)
        : this.computeLocalEmbeddings(inputs, 512);
      return {
        vectors: vecs,
        embedMode: "local",
        embedModel: "local-512",
        dim: 512
      };
    }

    const base = (this.endpoint || this.DEFAULT_ENDPOINT).replace(/\/+$/, "");
    const url = `${base}/v1/embeddings`;
    const fetchFunc = (win && win.fetch) || (typeof fetch !== "undefined" ? fetch : (typeof window !== "undefined" ? window.fetch : null));

    if (fetchFunc && this.connectionEnabled && !this._embedEndpointFailed.has(base)) {
      const candidateModels = Array.from(new Set([
        this.embedModel || this.DEFAULT_EMBED_MODEL,
        this.modelName || this.DEFAULT_MODEL
      ].filter(Boolean)));

      let anyServerSuccess = false;
      for (const candidateModel of candidateModels) {
        try {
          const out = [];
          const B = 64;
          let valid = true;

          for (let i = 0; i < inputs.length; i += B) {
            const batch = inputs.slice(i, i + B);
            const resp = await fetchFunc(url, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Authorization": "Bearer ollama"
              },
              body: JSON.stringify({
                model: candidateModel,
                input: batch,
                encoding_format: "float"
              })
            });

            if (!resp.ok) {
              valid = false;
              break;
            }

            const data = await resp.json();
            const dataArr = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.embedding) ? [{ index: 0, embedding: data.embedding }] : []);
            if (dataArr.length === 0) {
              valid = false;
              break;
            }

            const vecs = new Array(batch.length).fill(null);
            for (const item of dataArr) {
              const idx = typeof item.index === "number" ? item.index : 0;
              const vec = item.embedding;
              if (idx >= 0 && idx < batch.length && Array.isArray(vec) && vec.length > 0) {
                vecs[idx] = vec;
              }
            }
            if (vecs.some(v => v === null)) {
              for (let k = 0; k < batch.length; k++) {
                const fallbackVec = dataArr[k]?.embedding;
                if (Array.isArray(fallbackVec) && fallbackVec.length > 0) {
                  vecs[k] = fallbackVec;
                }
              }
            }
            if (vecs.some(v => !Array.isArray(v) || v.length === 0)) {
              valid = false;
              break;
            }
            out.push(...vecs);
            if (typeof onProgress === "function") {
              try { onProgress(out.length, inputs.length); } catch (_) {}
            }
          }

          if (valid && out.length === inputs.length && out[0]?.length > 0) {
            anyServerSuccess = true;
            return {
              vectors: out,
              embedMode: "server",
              embedModel: candidateModel,
              dim: out[0].length
            };
          }
        } catch (err) {
          Zotero.debug(`[AcademicLens] /v1/embeddings with model "${candidateModel}" unavailable (${err.message}); trying fallback.`);
        }
      }

      if (!anyServerSuccess) {
        // Remember this chat-only endpoint has no /v1/embeddings so future queries skip failing probes
        this._embedEndpointFailed.add(base);
      }
    }

    // Fallback: deterministic 512-dim local embeddings
    const localVecs = typeof onProgress === "function"
      ? await this.computeLocalEmbeddingsAsync(inputs, 512, onProgress)
      : this.computeLocalEmbeddings(inputs, 512);
    return {
      vectors: localVecs,
      embedMode: "local",
      embedModel: "local-512",
      dim: 512
    };
  },

  /**
   * Port of L2 normalization in _ServerEmbeddingRetriever.__init__ (app.py lines 323-324):
   *   mat = np.array(vecs, dtype=np.float32)
   *   mat /= (np.linalg.norm(mat, axis=1, keepdims=True) + 1e-8)
   */
  l2NormalizeMatrix(vecs, dim) {
    const ntotal = vecs.length;
    const flat = new Float32Array(ntotal * dim);
    for (let i = 0; i < ntotal; i++) {
      const row = vecs[i];
      let sumSq = 0;
      for (let j = 0; j < dim; j++) {
        const val = Number(row[j]) || 0;
        sumSq += val * val;
      }
      const norm = Math.sqrt(sumSq) + 1e-8;
      const offset = i * dim;
      for (let j = 0; j < dim; j++) {
        flat[offset + j] = (Number(row[j]) || 0) / norm;
      }
    }
    return flat;
  },

  /**
   * Serializes an L2-normalized Float32Array matrix into a genuine binary
   * FAISS IndexFlatIP ("IxFI") file compatible with faiss.read_index() in Python.
   */
  serializeFaissIndexFlatIP(flatFloat32, ntotal, dim) {
    const headerSize = 45;
    const floatBytesLen = ntotal * dim * 4;
    const out = new Uint8Array(headerSize + floatBytesLen);
    const dv = new DataView(out.buffer);

    // 0..3: Magic "IxFI" (IndexFlatIP)
    out[0] = 0x49; // 'I'
    out[1] = 0x78; // 'x'
    out[2] = 0x46; // 'F'
    out[3] = 0x49; // 'I'

    // 4..7: int32 d
    dv.setInt32(4, dim, true);

    // 8..15: int64 ntotal
    if (typeof dv.setBigInt64 === "function") {
      dv.setBigInt64(8, BigInt(ntotal), true);
      dv.setBigInt64(16, BigInt(0x100000), true);
      dv.setBigInt64(24, BigInt(0x100000), true);
    } else {
      dv.setInt32(8, ntotal, true);
      dv.setInt32(12, 0, true);
      dv.setInt32(16, 0x100000, true);
      dv.setInt32(20, 0, true);
      dv.setInt32(24, 0x100000, true);
      dv.setInt32(28, 0, true);
    }

    // 32: uint8 is_trained = 1
    dv.setUint8(32, 1);

    // 33..36: int32 metric_type = 0 (METRIC_INNER_PRODUCT)
    dv.setInt32(33, 0, true);

    // 37..44: uint64 array_size (ntotal * dim)
    const totalFloats = ntotal * dim;
    if (typeof dv.setBigUint64 === "function") {
      dv.setBigUint64(37, BigInt(totalFloats), true);
    } else {
      dv.setUint32(37, totalFloats >>> 0, true);
      dv.setUint32(41, Math.floor(totalFloats / 0x100000000), true);
    }

    // 45..end: raw float32 bytes
    const floatBytes = new Uint8Array(flatFloat32.buffer, flatFloat32.byteOffset, flatFloat32.byteLength);
    out.set(floatBytes, headerSize);
    return out;
  },

  /**
   * Deserializes a binary FAISS IndexFlatIP ("IxFI") file into { dim, ntotal, vectors: Float32Array }.
   */
  deserializeFaissIndexFlatIP(uint8Array) {
    if (!uint8Array || uint8Array.byteLength < 45) {
      throw new Error("Invalid FAISS binary file (too short)");
    }
    const dv = new DataView(uint8Array.buffer, uint8Array.byteOffset, uint8Array.byteLength);
    const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
    if (magic !== "IxFI" && magic !== "IxF2") {
      throw new Error(`Unsupported FAISS index magic: ${magic}`);
    }
    const dim = dv.getInt32(4, true);
    const ntotal = (typeof dv.getBigInt64 === "function")
      ? Number(dv.getBigInt64(8, true))
      : dv.getInt32(8, true);

    const expectedFloatBytes = ntotal * dim * 4;
    const rawVecBytes = uint8Array.subarray(45, 45 + expectedFloatBytes);
    const aligned = new Uint8Array(rawVecBytes.byteLength);
    aligned.set(rawVecBytes);
    const vectors = new Float32Array(aligned.buffer);
    return { dim, ntotal, vectors };
  },

  deriveIndexName(docs = [], preferredName = null) {
    if (preferredName && String(preferredName).trim()) {
      return this.sanitizeIndexName(preferredName);
    }
    const list = Array.isArray(docs) ? docs : [];
    if (list.length === 0) return "faiss_index";
    const first = list[0];
    const author = String(first.firstAuthor || "Library").replace(/[^a-zA-Z0-9]+/g, "");
    const year = String(first.year || "").replace(/[^0-9]+/g, "");
    if (list.length === 1) {
      return this.sanitizeIndexName([author, year].filter(Boolean).join("_") || "paper_index");
    }
    const base = [author || "Library", year, `${list.length}papers`].filter(Boolean).join("_");
    return this.sanitizeIndexName(base);
  },

  setIndexProgress(percent, label = "", state = "running") {
    if (this._indexProgressTimer) {
      try { clearTimeout(this._indexProgressTimer); } catch (_) {}
      this._indexProgressTimer = null;
    }
    const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));

    const wins = [];
    if (this.windows) {
      for (const [w] of this.windows) {
        if (w && !w.closed && w.document) wins.push(w);
      }
    }
    try {
      const mw = (typeof Zotero !== "undefined" && Zotero.getMainWindow) ? Zotero.getMainWindow() : null;
      if (mw && !mw.closed && mw.document && !wins.includes(mw)) wins.push(mw);
    } catch (_) {}

    wins.forEach(w => {
      w.document.querySelectorAll("#al-index-progress-wrap").forEach(wrap => {
        wrap.style.display = "flex";
        wrap.setAttribute("aria-valuenow", String(pct));
        wrap.classList.remove("complete", "error");
        if (state === "complete") wrap.classList.add("complete");
        if (state === "error") wrap.classList.add("error");

        const labelEl = wrap.querySelector("#al-index-progress-label");
        const pctEl   = wrap.querySelector("#al-index-progress-pct");
        const fillEl  = wrap.querySelector("#al-index-progress-fill");
        if (labelEl && label) labelEl.textContent = label;
        if (pctEl) pctEl.textContent = `${pct}%`;
        if (fillEl) fillEl.style.width = `${pct}%`;
      });
    });
  },

  hideIndexProgress(delayMs = 0) {
    if (this._indexProgressTimer) {
      try { clearTimeout(this._indexProgressTimer); } catch (_) {}
      this._indexProgressTimer = null;
    }
    const doHide = () => {
      const wins = [];
      if (this.windows) {
        for (const [w] of this.windows) {
          if (w && !w.closed && w.document) wins.push(w);
        }
      }
      try {
        const mw = (typeof Zotero !== "undefined" && Zotero.getMainWindow) ? Zotero.getMainWindow() : null;
        if (mw && !mw.closed && mw.document && !wins.includes(mw)) wins.push(mw);
      } catch (_) {}

      wins.forEach(w => {
        w.document.querySelectorAll("#al-index-progress-wrap").forEach(wrap => {
          wrap.style.display = "none";
          wrap.classList.remove("complete", "error");
          const fillEl = wrap.querySelector("#al-index-progress-fill");
          if (fillEl) fillEl.style.width = "0%";
        });
      });
    };

    if (delayMs > 0) {
      this._indexProgressTimer = setTimeout(() => {
        this._indexProgressTimer = null;
        doHide();
      }, delayMs);
    } else {
      doHide();
    }
  },

  setIndexStatus(root, msg, type = "info") {
    const colorMap = {
      success: "#7bc09d",
      warn:    "#d4b068",
      error:   "#d48787",
      info:    "#d4d4dc"
    };
    const applyToEl = (statusEl) => {
      if (!statusEl) return;
      if (!msg) {
        statusEl.textContent = "";
        statusEl.style.display = "none";
        statusEl.className = "al-index-status";
        return;
      }
      statusEl.textContent = msg;
      statusEl.className = `al-index-status ${type || "info"}`;
      statusEl.style.color = colorMap[type] || colorMap.info;
      statusEl.style.display = "block";
    };

    if (root) {
      root.querySelectorAll(".al-index-status").forEach(applyToEl);
    } else {
      for (const [win] of this.windows) {
        if (!win || win.closed || !win.document) continue;
        win.document.querySelectorAll(".al-index-status").forEach(applyToEl);
      }
    }
  },

  async activateSavedIndex(indexName, win = null, root = null) {
    const target = String(indexName || "").trim();
    if (!target) {
      this.activeIndexName = "";
      this.saveSettings();
      this.renderIndexDropdowns("", "");
      return null;
    }

    this.activeIndexName = target;
    this.saveSettings();
    this.renderIndexDropdowns(`Loading index "${target}"…`, "info");

    const entry = await this.getOrLoadFaissIndex(target, win);
    if (!entry) {
      this.activeIndexName = "";
      this.saveSettings();
      this.renderIndexDropdowns(`Could not load saved index "${target}".`, "error");
      return null;
    }

    this.renderIndexDropdowns("", "");
    return entry;
  },

  hideIndexContextMenu(root = null) {
    const hideEl = (el) => {
      if (!el) return;
      el.style.display = "none";
      el.innerHTML = "";
    };
    if (root) {
      hideEl(root.querySelector("#al-index-context-menu"));
    } else if (this.windows) {
      for (const [w] of this.windows) {
        if (!w || w.closed || !w.document) continue;
        w.document.querySelectorAll("#al-index-context-menu").forEach(hideEl);
      }
    }
  },

  openIndexContextMenu(indexName, event, win, root) {
    const doc = root?.ownerDocument || win?.document;
    const ctxMenu = root?.querySelector("#al-index-context-menu");
    if (!ctxMenu || !doc) return;

    const targetName = String(indexName || "").trim();
    const hasIndex = Boolean(targetName && this.savedIndexes.has(targetName));

    ctxMenu.innerHTML = "";

    const closeDropdownAndCtx = () => {
      this.hideIndexContextMenu(root);
      const menuEl = root.querySelector("#al-index-dropdown-menu");
      const trigger = root.querySelector("#al-index-dropdown-trigger");
      const caretEl = root.querySelector("#al-index-dropdown-caret");
      if (menuEl) {
        menuEl.classList.remove("open");
        menuEl.style.display = "none";
      }
      trigger?.classList.remove("open");
      trigger?.setAttribute("aria-expanded", "false");
      if (caretEl) caretEl.textContent = "▾";
    };

    const addMenuItem = (label, enabled, onClick, isDanger = false) => {
      const item = doc.createElement("div");
      item.className = "al-index-context-item" + (!enabled ? " disabled" : (isDanger ? " danger" : ""));
      item.setAttribute("role", "menuitem");
      const baseColor = !enabled ? "#7c7c8c" : (isDanger ? "#e09191" : "#ffffff");
      item.style.cssText = `display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 9px;border-radius:4px;font-size:11px;color:${baseColor};cursor:${enabled ? "pointer" : "default"};user-select:none;white-space:nowrap;`;
      item.textContent = label;

      if (enabled && typeof onClick === "function") {
        item.addEventListener("mouseenter", () => {
          item.style.background = isDanger ? "#3d282b" : "#32323a";
          if (isDanger) item.style.color = "#ffffff";
        });
        item.addEventListener("mouseleave", () => {
          item.style.background = "transparent";
          item.style.color = baseColor;
        });
        item.addEventListener("click", async (e) => {
          e.preventDefault();
          e.stopPropagation();
          closeDropdownAndCtx();
          await onClick();
        });
      }
      ctxMenu.appendChild(item);
    };

    addMenuItem(
      hasIndex ? "Expand index contents" : "Expand index contents (no index selected)",
      hasIndex,
      () => this.showIndexContents(targetName, win, root)
    );

    if (hasIndex) {
      addMenuItem(
        "Rename index",
        true,
        () => this.renameSavedIndex(targetName, win, root)
      );
      addMenuItem(
        "Remove index",
        true,
        () => this.removeSavedIndex(targetName, win, root),
        true
      );
    }

    // Position menu at cursor while clamping inside the window viewport
    ctxMenu.style.display = "block";
    const vw = win?.innerWidth || 800;
    const vh = win?.innerHeight || 600;
    const rect = ctxMenu.getBoundingClientRect();
    const menuW = rect.width || 185;
    const menuH = rect.height || 90;
    const left = Math.max(6, Math.min(event.clientX, vw - menuW - 8));
    const top  = Math.max(6, Math.min(event.clientY, vh - menuH - 8));
    ctxMenu.style.left = `${left}px`;
    ctxMenu.style.top  = `${top}px`;
  },

  async renameSavedIndex(oldName, win = null, root = null) {
    try {
      const targetOld = String(oldName || "").trim();
      if (!targetOld) return;

      if (!this.savedIndexes.has(targetOld)) {
        await this.loadSavedIndexesFromDisk();
      }
      const entry = this.savedIndexes.get(targetOld);
      if (!entry) {
        this._alert(win, `Could not find saved index "${targetOld}".`);
        return;
      }

      const rawNew = this._prompt(
        win,
        "Rename Search Index",
        `Enter a new basename for index "${targetOld}":`,
        targetOld
      );
      if (rawNew === null) return; // User cancelled

      const trimmedNew = String(rawNew).trim();
      if (!trimmedNew) {
        this._alert(win, "Index name cannot be empty.");
        return;
      }

      const newName = this.sanitizeIndexName(trimmedNew);
      if (newName === targetOld) return;

      if (this.savedIndexes.has(newName)) {
        this._alert(win, `An index named "${newName}" already exists. Please choose a different name.`);
        return;
      }

      const indexesDir = await this.getIndexesDir();
      const newBinFile    = newName === "faiss_index" ? "faiss_index.bin" : `${newName}.bin`;
      const newChunksFile = newName === "faiss_index" ? "chunks_data.pkl" : `${newName}.pkl`;

      const joinPath = (dir, file) => (typeof PathUtils !== "undefined" && PathUtils.join)
        ? PathUtils.join(dir, file)
        : `${dir}/${file}`;

      const newBinPath    = indexesDir ? joinPath(indexesDir, newBinFile) : newBinFile;
      const newChunksPath = indexesDir ? joinPath(indexesDir, newChunksFile) : newChunksFile;

      // 1. Rename binary vector file (.bin) on disk
      if (entry.binPath && entry.binPath !== newBinPath) {
        try {
          if (typeof IOUtils !== "undefined" && IOUtils.exists && await IOUtils.exists(entry.binPath)) {
            await IOUtils.move(entry.binPath, newBinPath);
          } else if (Zotero.File?.pathToFile) {
            const oldBinFile = Zotero.File.pathToFile(entry.binPath);
            if (oldBinFile && oldBinFile.exists()) {
              oldBinFile.moveTo(oldBinFile.parent, newBinFile);
            }
          }
        } catch (binErr) {
          Zotero.debug("[AcademicLens] Rename binary file warning: " + binErr);
        }
      }

      // 2. Rewrite metadata file (.pkl) with updated "name" at the new path and remove old file
      try {
        let payload = null;
        if (entry.chunksPath) {
          try {
            let rawJson = "";
            if (typeof IOUtils !== "undefined" && IOUtils.readUTF8 && await IOUtils.exists(entry.chunksPath)) {
              rawJson = await IOUtils.readUTF8(entry.chunksPath);
            } else if (Zotero.File?.getContentsAsync) {
              rawJson = await Zotero.File.getContentsAsync(entry.chunksPath);
            }
            if (rawJson) payload = JSON.parse(rawJson);
          } catch (_) {}
        }

        if (!payload || typeof payload !== "object") {
          payload = {
            name: newName,
            createdAt: entry.createdAt || new Date().toISOString(),
            dim: entry.dim || 512,
            ntotal: entry.ntotal || (entry.texts ? entry.texts.length : 0),
            paperCount: entry.paperCount || (entry.docsSummary ? entry.docsSummary.length : 0),
            chunkSize: this.DEFAULT_CHUNK_SIZE || 256,
            chunkOverlap: this.DEFAULT_CHUNK_OVERLAP || 50,
            embedMode: entry.embedMode || "local",
            embedModel: entry.embedModel || "local-512",
            docsSummary: entry.docsSummary || [],
            texts: entry.texts || [],
            metas: entry.metas || []
          };
        } else {
          payload.name = newName;
        }

        if (indexesDir) {
          if (typeof IOUtils !== "undefined" && IOUtils.writeUTF8) {
            await IOUtils.writeUTF8(newChunksPath, JSON.stringify(payload));
          } else if (Zotero.File?.putContentsAsync) {
            await Zotero.File.putContentsAsync(Zotero.File.pathToFile(newChunksPath), JSON.stringify(payload));
          }

          if (entry.chunksPath && entry.chunksPath !== newChunksPath) {
            try {
              if (typeof IOUtils !== "undefined" && IOUtils.remove) {
                await IOUtils.remove(entry.chunksPath, { ignoreAbsent: true });
              } else if (Zotero.File?.pathToFile) {
                const oldChunksFile = Zotero.File.pathToFile(entry.chunksPath);
                if (oldChunksFile && oldChunksFile.exists()) oldChunksFile.remove(false);
              }
            } catch (_) {}
          }
        }
      } catch (metaErr) {
        Zotero.debug("[AcademicLens] Rename metadata file warning: " + metaErr);
      }

      // 3. Update in-memory state & UI
      this.savedIndexes.delete(targetOld);
      entry.name = newName;
      entry.binPath = newBinPath;
      entry.chunksPath = newChunksPath;
      this.savedIndexes.set(newName, entry);

      if (this.activeIndexName === targetOld) {
        this.activeIndexName = newName;
        this.saveSettings();
      }

      this.renderIndexDropdowns(`Renamed index "${targetOld}" to "${newName}".`, "success");
      if (this.expandedIndexName === targetOld) {
        this.expandedIndexName = newName;
        await this.showIndexContents(newName, win, root);
      }

      if (win?.setTimeout) {
        win.setTimeout(() => this.setIndexStatus(root, "", ""), 3500);
      }
      Zotero.debug(`[AcademicLens] Renamed saved index "${targetOld}" -> "${newName}"`);
    } catch (err) {
      Zotero.debug("[AcademicLens] renameSavedIndex error: " + err);
      this._alert(win, "Failed to rename index: " + (err?.message || err));
    }
  },

  async removeSavedIndex(indexName, win = null, root = null) {
    try {
      const targetName = String(indexName || "").trim();
      if (!targetName) return;

      if (!this.savedIndexes.has(targetName)) {
        await this.loadSavedIndexesFromDisk();
      }
      const entry = this.savedIndexes.get(targetName);
      if (!entry) {
        this._alert(win, `Could not find saved index "${targetName}".`);
        return;
      }

      const confirmed = this._confirm(
        win,
        "Remove Search Index",
        `Delete saved index "${targetName}" and remove its files from disk?`
      );
      if (!confirmed) return;

      const deleteFile = async (filePath) => {
        if (!filePath) return;
        try {
          if (typeof IOUtils !== "undefined" && IOUtils.remove) {
            await IOUtils.remove(filePath, { ignoreAbsent: true });
          } else if (Zotero.File?.pathToFile) {
            const f = Zotero.File.pathToFile(filePath);
            if (f && f.exists()) f.remove(false);
          }
        } catch (delErr) {
          Zotero.debug(`[AcademicLens] Delete file warning (${filePath}): ${delErr}`);
        }
      };

      await deleteFile(entry.binPath);
      await deleteFile(entry.chunksPath);

      this.savedIndexes.delete(targetName);

      if (this.activeIndexName === targetName) {
        this.activeIndexName = "";
        this.saveSettings();
      }
      if (this.expandedIndexName === targetName) {
        this.expandedIndexName = "";
        this.hideIndexContents();
      }

      this.renderIndexDropdowns(`Removed index "${targetName}".`, "info");
      if (win?.setTimeout) {
        win.setTimeout(() => this.setIndexStatus(root, "", ""), 3500);
      }
      Zotero.debug(`[AcademicLens] Removed saved index "${targetName}"`);
    } catch (err) {
      Zotero.debug("[AcademicLens] removeSavedIndex error: " + err);
      this._alert(win, "Failed to remove index: " + (err?.message || err));
    }
  },

  hideIndexContents(root = null) {
    this.expandedIndexName = "";
    const hidePanel = (panel) => {
      if (!panel) return;
      panel.style.display = "none";
    };
    if (root) {
      hidePanel(root.querySelector("#al-index-contents-panel"));
    } else if (this.windows) {
      for (const [w] of this.windows) {
        if (!w || w.closed || !w.document) continue;
        w.document.querySelectorAll("#al-index-contents-panel").forEach(hidePanel);
      }
    }
  },

  async showIndexContents(indexName, win = null, root = null) {
    const targetName = String(indexName || "").trim();
    if (!targetName) return;

    if (!this.savedIndexes.has(targetName)) {
      await this.loadSavedIndexesFromDisk();
    }
    const entry = this.savedIndexes.get(targetName);
    if (!entry) {
      this.setIndexStatus(root, `Could not find saved index "${targetName}".`, "error");
      return;
    }

    this.expandedIndexName = entry.name;

    // Count chunks per paper from entry.metas and reconstruct paper list if docsSummary is absent
    const chunkCounts = new Map();
    const metaDocsMap = new Map();
    (Array.isArray(entry.metas) ? entry.metas : []).forEach((m) => {
      if (!m || typeof m !== "object") return;
      const key = String(m.docId || m.title || m.source || "unknown");
      chunkCounts.set(key, (chunkCounts.get(key) || 0) + 1);
      if (!metaDocsMap.has(key)) {
        metaDocsMap.set(key, {
          id: m.docId ?? null,
          title: m.title || m.source || "Untitled",
          authors: m.authors || m.firstAuthor || "Unknown",
          year: m.year || "n.d.",
          display: m.display || `${m.firstAuthor || "Unknown"} (${m.year || "n.d."})`,
          hasPdf: Boolean(m.hasPdf)
        });
      }
    });

    const papers = (Array.isArray(entry.docsSummary) && entry.docsSummary.length > 0)
      ? entry.docsSummary
      : Array.from(metaDocsMap.values());

    const rootsToUpdate = [];
    if (root) {
      rootsToUpdate.push({ root, win: win || root.ownerDocument?.defaultView });
    } else if (this.windows) {
      for (const [w] of this.windows) {
        if (!w || w.closed || !w.document) continue;
        w.document.querySelectorAll(".al-html-root").forEach(r => rootsToUpdate.push({ root: r, win: w }));
      }
    }

    const totalChunks = entry.ntotal || (Array.isArray(entry.texts) ? entry.texts.length : 0);
    const createdStr = entry.createdAt ? new Date(entry.createdAt).toLocaleString() : "";
    const metaParts = [
      `${papers.length} paper${papers.length === 1 ? "" : "s"}`,
      `${totalChunks} chunks`,
      entry.embedModel ? `Embeddings: ${entry.embedModel}` : "",
      createdStr ? `Saved: ${createdStr}` : ""
    ].filter(Boolean);

    rootsToUpdate.forEach(({ root: r, win: w }) => {
      const doc = r.ownerDocument || w?.document;
      const panel   = r.querySelector("#al-index-contents-panel");
      const titleEl = r.querySelector("#al-index-contents-title");
      const metaEl  = r.querySelector("#al-index-contents-meta");
      const listEl  = r.querySelector("#al-index-contents-list");
      if (!panel || !listEl || !doc) return;

      if (titleEl) {
        titleEl.textContent = `Index Contents: ${entry.name}`;
      }
      if (metaEl) {
        metaEl.textContent = metaParts.join(" · ");
      }

      listEl.innerHTML = "";
      if (papers.length === 0) {
        const empty = doc.createElement("div");
        empty.style.cssText = "font-size:11px;color:#8e8e9a;padding:4px 0;";
        empty.textContent = "No paper metadata found in this index.";
        listEl.appendChild(empty);
      } else {
        papers.forEach((p, idx) => {
          const row = doc.createElement("div");
          row.className = "al-index-contents-row";
          row.style.cssText = "display:flex;flex-direction:column;gap:2px;padding:5px 8px;background:#222229;border:1px solid #2e2e38;border-radius:4px;cursor:pointer;";
          row.title = p.id ? `Click to select "${p.title}" in Zotero` : (p.title || "");

          const topLine = doc.createElement("div");
          topLine.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;";

          const leftSpan = doc.createElement("span");
          leftSpan.style.cssText = "font-size:11px;font-weight:600;color:#ffffff;font-variant-numeric:tabular-nums;";
          leftSpan.textContent = `[${idx + 1}] ${p.display || `${p.authors || "Unknown"} (${p.year || "n.d."})`}`;
          topLine.appendChild(leftSpan);

          const key = String(p.id || p.title || "");
          const cCount = chunkCounts.get(key) || 0;
          const badge = doc.createElement("span");
          badge.className = "al-doc-source-badge " + (p.hasPdf ? "pdf-ready" : "no-pdf");
          badge.textContent = (p.hasPdf ? "PDF .txt" : "Abstract") + (cCount > 0 ? ` · ${cCount} chunks` : "");
          topLine.appendChild(badge);

          const titleLine = doc.createElement("div");
          titleLine.style.cssText = "font-size:11px;color:#c6c6d2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
          titleLine.textContent = p.title || "Untitled";

          row.appendChild(topLine);
          row.appendChild(titleLine);

          if (p.id) {
            row.addEventListener("click", () => {
              try {
                if (w && w.ZoteroPane) {
                  w.ZoteroPane.selectItem(p.id);
                }
              } catch (_) {}
            });
          }

          listEl.appendChild(row);
        });
      }

      panel.style.display = "flex";
    });
  },

  renderIndexDropdowns(statusMsg = null, statusType = "info") {
    const winsToUpdate = [];
    if (this.windows) {
      for (const [w] of this.windows) {
        if (w && !w.closed && w.document) winsToUpdate.push(w);
      }
    }
    try {
      const mw = (typeof Zotero !== "undefined" && Zotero.getMainWindow) ? Zotero.getMainWindow() : null;
      if (mw && !mw.closed && mw.document && !winsToUpdate.includes(mw)) {
        winsToUpdate.push(mw);
      }
    } catch (_) {}

    const entries = Array.from(this.savedIndexes.values()).sort((a, b) =>
      String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
    );

    const activeValid = Boolean(this.activeIndexName && this.savedIndexes.has(this.activeIndexName));
    const activeEntry = activeValid ? this.savedIndexes.get(this.activeIndexName) : null;

    winsToUpdate.forEach(w => {
      const roots = w.document.querySelectorAll(".al-html-root");
      roots.forEach(root => {
        const doc = root.ownerDocument || w.document;
        const trigger = root.querySelector("#al-index-dropdown-trigger");
        const textEl  = root.querySelector("#al-index-dropdown-text");
        const caretEl = root.querySelector("#al-index-dropdown-caret");
        const menuEl  = root.querySelector("#al-index-dropdown-menu");

        if (trigger) {
          trigger.classList.toggle("has-active", activeValid);
        }

        if (textEl) {
          if (activeEntry) {
            const pCount = activeEntry.paperCount || (activeEntry.docsSummary ? activeEntry.docsSummary.length : 0);
            textEl.textContent = `Active Index: ${activeEntry.name} (${pCount} paper${pCount === 1 ? "" : "s"}, ${activeEntry.ntotal || 0} chunks)`;
          } else {
            textEl.textContent = "No index selected";
          }
        }

        if (trigger) {
          trigger.title = activeEntry
            ? `Active Index: ${activeEntry.name}. Click to switch index or choose "No index". Right-click to expand, rename, or remove index.`
            : `No index selected (queries will not use an index). Click to choose a previously built index.`;
        }

        if (menuEl && doc) {
          menuEl.innerHTML = "";

          const closeMenu = () => {
            menuEl.classList.remove("open");
            menuEl.style.display = "none";
            trigger?.classList.remove("open");
            trigger?.setAttribute("aria-expanded", "false");
            if (caretEl) caretEl.textContent = "▾";
          };

          const addOption = (value, label, detail, isSelected) => {
            const item = doc.createElement("div");
            item.className = "al-index-dropdown-item" + (isSelected ? " selected" : "");
            item.setAttribute("role", "option");
            item.setAttribute("aria-selected", isSelected ? "true" : "false");
            item.setAttribute("tabindex", "0");
            item.style.cssText = `display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 8px;border-radius:4px;font-size:11px;color:${isSelected ? "#7bc09d" : "#ffffff"};background:${isSelected ? "#2c3832" : "transparent"};font-weight:${isSelected ? "500" : "400"};cursor:pointer;user-select:none;`;
            if (value) {
              item.title = `Click to activate "${label}". Right-click to expand, rename, or remove index.`;
            }

            item.addEventListener("mouseenter", () => {
              if (!isSelected) item.style.background = "#32323a";
            });
            item.addEventListener("mouseleave", () => {
              item.style.background = isSelected ? "#2c3832" : "transparent";
            });

            const labelSpan = doc.createElement("span");
            labelSpan.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:1;";
            labelSpan.textContent = label;
            item.appendChild(labelSpan);

            if (detail) {
              const detailSpan = doc.createElement("span");
              detailSpan.style.cssText = "font-size:10px;color:#9a9aaa;white-space:nowrap;flex-shrink:0;";
              detailSpan.textContent = detail;
              item.appendChild(detailSpan);
            }

            const selectThis = async (e) => {
              if (e) {
                e.preventDefault();
                e.stopPropagation();
              }
              this.hideIndexContextMenu(root);
              closeMenu();
              await this.activateSavedIndex(value, w, root);
            };

            item.addEventListener("click", selectThis);
            item.addEventListener("keydown", (e) => {
              if (e.key === "Enter" || e.key === " ") {
                selectThis(e);
              } else if (e.key === "Escape") {
                e.preventDefault();
                closeMenu();
                trigger?.focus();
              }
            });

            // Right-click any saved index item -> "Expand index contents"
            if (value) {
              item.addEventListener("contextmenu", (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.openIndexContextMenu(value, e, w, root);
              });
            }

            menuEl.appendChild(item);
          };

          // Default first option: No index
          addOption("", "No index", !activeValid ? "Selected" : "Do not use index", !activeValid);

          entries.forEach(entry => {
            const pCount = entry.paperCount || (entry.docsSummary ? entry.docsSummary.length : 0);
            const isSel = activeValid && entry.name === this.activeIndexName;
            addOption(
              entry.name,
              entry.name,
              `${pCount}p, ${entry.ntotal || 0}c`,
              isSel
            );
          });
        }

        if (statusMsg !== null) {
          this.setIndexStatus(root, statusMsg, statusType);
        }
      });
    });
  },

  /**
   * Builds a FAISS IndexFlatIP from the currently selected papers, writes
   * <name>.bin and <name>.pkl (or faiss_index.bin + chunks_data.pkl for default)
   * to disk with live progress bar updates, and activates it in the dropdown.
   */
  async createNewFaissIndex(rawName = null, win = null, root = null) {
    const safeName = this.sanitizeIndexName(rawName || this.deriveIndexName(this.selectedDocuments));
    const createBtn = root?.querySelector("#al-btn-create-index");

    try {
      if (this.selectedDocuments.length === 0) {
        this.setIndexStatus(root, "No papers selected. Add papers to Selected Sources first.", "warn");
        return null;
      }

      if (createBtn) {
        createBtn.style.opacity = "0.65";
        createBtn.style.pointerEvents = "none";
      }

      // 1. Wait for any in-flight PDF → .txt extractions (5% → 35%)
      const pendingExtractions = this.selectedDocuments
        .map(d => d._extractPromise)
        .filter(Boolean);
      this.setIndexProgress(8, `Preparing ${this.selectedDocuments.length} paper(s)…`, "running");
      if (pendingExtractions.length > 0 && !this.abstractOnly) {
        let done = 0;
        const total = pendingExtractions.length;
        await Promise.allSettled(
          pendingExtractions.map(p =>
            Promise.resolve(p).finally(() => {
              done++;
              const pct = 8 + Math.round((done / total) * 27);
              this.setIndexProgress(pct, `Extracting PDFs (${done}/${total})…`, "running");
            })
          )
        );
      } else {
        this.setIndexProgress(35, `Prepared ${this.selectedDocuments.length} paper(s)…`, "running");
      }

      const docsSnapshot = [...this.selectedDocuments];

      // 2. Build chunks per document with smooth progress updates (35% → 45%)
      const chunkDocs = [];
      const chunkSize = this.DEFAULT_CHUNK_SIZE || 256;
      const chunkOverlap = this.DEFAULT_CHUNK_OVERLAP || 50;
      for (let i = 0; i < docsSnapshot.length; i++) {
        const pieceChunks = this.buildChunksFromDocs([docsSnapshot[i]], chunkSize, chunkOverlap);
        for (let k = 0; k < pieceChunks.length; k++) chunkDocs.push(pieceChunks[k]);
        if ((i + 1) % 5 === 0 || i === docsSnapshot.length - 1) {
          const pct = 35 + Math.round(((i + 1) / docsSnapshot.length) * 10);
          this.setIndexProgress(pct, `Chunking papers (${i + 1}/${docsSnapshot.length})…`, "running");
          await new Promise(r => setTimeout(r, 0));
        }
      }

      if (chunkDocs.length === 0) {
        this.setIndexProgress(100, "Could not extract text chunks from the selected papers.", "error");
        this.hideIndexProgress(4500);
        return null;
      }

      const texts = chunkDocs.map(d => d.page_content);
      const metas = chunkDocs.map(d => d.metadata);

      this.setIndexProgress(46, `Embedding ${texts.length} chunks…`, "running");

      // 3. Compute embeddings & L2-normalize (46% → 88%)
      const { vectors: rawVecs, embedMode, embedModel, dim } = await this.callNexaEmbeddings(
        texts,
        win,
        null,
        (done, total) => {
          const pct = 46 + Math.round((done / Math.max(1, total)) * 42);
          this.setIndexProgress(pct, `Embedding chunks (${done}/${total})…`, "running");
        }
      );

      this.setIndexProgress(90, `Building FAISS index (${texts.length} vectors)…`, "running");
      await new Promise(r => setTimeout(r, 0));

      const ntotal = texts.length;
      const flatVectors = this.l2NormalizeMatrix(rawVecs, dim);

      // 4. Serialize FAISS IndexFlatIP binary and chunks metadata (90% → 95%)
      const faissBinBytes = this.serializeFaissIndexFlatIP(flatVectors, ntotal, dim);

      const docsSummary = docsSnapshot.map(d => ({
        id: d.id,
        title: d.title,
        authors: d.authors,
        firstAuthor: d.firstAuthor,
        year: d.year,
        display: d.display,
        url: d.url || "#",
        abstract: d.abstract || "",
        hasPdf: Boolean(d.hasPdf || (d.fullText && d.fullText.length > 0))
      }));

      const createdAt = new Date().toISOString();
      const chunksPayload = {
        name: safeName,
        createdAt,
        dim,
        ntotal,
        paperCount: docsSummary.length,
        chunkSize,
        chunkOverlap,
        embedMode,
        embedModel,
        docsSummary,
        texts,
        metas
      };

      this.setIndexProgress(96, `Saving "${safeName}" to disk…`, "running");

      const binFileName    = safeName === "faiss_index" ? "faiss_index.bin" : `${safeName}.bin`;
      const chunksFileName = safeName === "faiss_index" ? "chunks_data.pkl" : `${safeName}.pkl`;

      const indexesDir = await this.getIndexesDir();
      let binPath = binFileName;
      let chunksPath = chunksFileName;

      if (indexesDir) {
        binPath = (typeof PathUtils !== "undefined" && PathUtils.join)
          ? PathUtils.join(indexesDir, binFileName)
          : `${indexesDir}/${binFileName}`;
        chunksPath = (typeof PathUtils !== "undefined" && PathUtils.join)
          ? PathUtils.join(indexesDir, chunksFileName)
          : `${indexesDir}/${chunksFileName}`;

        try {
          if (typeof IOUtils !== "undefined" && IOUtils.write) {
            await IOUtils.write(binPath, faissBinBytes);
            await IOUtils.writeUTF8(chunksPath, JSON.stringify(chunksPayload));
          } else if (Zotero.File?.putContentsAsync) {
            await Zotero.File.putContentsAsync(Zotero.File.pathToFile(chunksPath), JSON.stringify(chunksPayload));
          }
        } catch (ioErr) {
          Zotero.debug("[AcademicLens] Disk write warning for FAISS index: " + ioErr);
        }
      }

      const indexEntry = {
        name: safeName,
        binPath,
        chunksPath,
        createdAt,
        dim,
        ntotal,
        paperCount: docsSummary.length,
        embedMode,
        embedModel,
        docsSummary,
        texts,
        metas,
        vectors: flatVectors
      };

      this.savedIndexes.set(safeName, indexEntry);
      this.activeIndexName = safeName;
      this.saveSettings();

      // Clear selected papers list once the index is built and saved
      this.selectedDocuments = [];
      this.renderDocumentChips(win);

      const doneMsg = `Saved "${safeName}" (${docsSummary.length} paper${docsSummary.length === 1 ? "" : "s"}, ${ntotal} chunks)`;
      this.setIndexProgress(100, doneMsg, "complete");
      this.hideIndexProgress(3500);

      this.renderIndexDropdowns("", "");

      Zotero.debug(`[AcademicLens] Built FAISS IndexFlatIP "${binFileName}" & "${chunksFileName}": ntotal=${ntotal}, dim=${dim}, mode=${embedMode}`);
      return indexEntry;
    } catch (err) {
      Zotero.debug("[AcademicLens] createNewFaissIndex error: " + err);
      this.setIndexProgress(100, `Failed to build index: ${err.message}`, "error");
      this.hideIndexProgress(5000);
      this.setIndexStatus(root, `Failed to build FAISS index: ${err.message}`, "error");
      return null;
    } finally {
      if (createBtn) {
        createBtn.style.opacity = "1";
        createBtn.style.pointerEvents = "auto";
      }
    }
  },

  /**
   * Scans <ZoteroDataDir>/academic-lens-indexes/ for saved chunks_data.pkl + faiss_index.bin
   * (as well as any custom *.pkl, *.chunks.json, or *.json index files + *.bin).
   */
  async loadSavedIndexesFromDisk() {
    try {
      const indexesDir = await this.getIndexesDir();
      if (!indexesDir) return;

      let childPaths = [];
      let scannedDisk = false;
      try {
        if (typeof IOUtils !== "undefined" && IOUtils.getChildren) {
          childPaths = await IOUtils.getChildren(indexesDir);
          scannedDisk = true;
        }
      } catch (ioListErr) {
        Zotero.debug("[AcademicLens] IOUtils.getChildren warning: " + ioListErr);
      }

      if (!scannedDisk && Zotero.File?.pathToFile) {
        try {
          const nsDir = Zotero.File.pathToFile(indexesDir);
          if (nsDir && nsDir.exists() && nsDir.isDirectory()) {
            const entries = nsDir.directoryEntries;
            while (entries.hasMoreElements()) {
              const f = entries.getNext().QueryInterface(Components.interfaces.nsIFile);
              if (f && f.path) childPaths.push(f.path);
            }
            scannedDisk = true;
          }
        } catch (nsErr) {
          Zotero.debug("[AcademicLens] nsIFile directory listing warning: " + nsErr);
        }
      }

      if (!scannedDisk) return;

      const diskMap = new Map();
      for (const fullPath of childPaths) {
        const pathStr = String(fullPath);
        const isDefaultPkl = /[\\/]chunks_data\.pkl$/i.test(pathStr) || pathStr === "chunks_data.pkl";
        const isCustomPkl  = !isDefaultPkl && /\.pkl$/i.test(pathStr);
        const isLegacyJson = /\.chunks\.json$/i.test(pathStr);
        const isPlainJson  = !isLegacyJson && /\.json$/i.test(pathStr);
        if (!isDefaultPkl && !isCustomPkl && !isLegacyJson && !isPlainJson) continue;
        try {
          let rawJson = "";
          if (typeof IOUtils !== "undefined" && IOUtils.readUTF8) {
            rawJson = await IOUtils.readUTF8(fullPath);
          } else if (Zotero.File?.getContentsAsync) {
            rawJson = await Zotero.File.getContentsAsync(fullPath);
          }
          if (!rawJson) continue;

          const data = JSON.parse(rawJson);
          if (!data || !Array.isArray(data.texts) || !Array.isArray(data.metas)) continue;
          const fileBase = pathStr.split(/[\\/]/).pop() || "";
          const fileStem = fileBase.replace(/(\.chunks\.json|\.pkl|\.json)$/i, "");
          const idxName = isDefaultPkl
            ? (data.name || "faiss_index")
            : (fileStem || data.name || "faiss_index");

          const binPath = isDefaultPkl
            ? ((typeof PathUtils !== "undefined" && PathUtils.join) ? PathUtils.join(indexesDir, "faiss_index.bin") : `${indexesDir}/faiss_index.bin`)
            : (isCustomPkl
                ? pathStr.replace(/\.pkl$/i, ".bin")
                : (isLegacyJson ? pathStr.replace(/\.chunks\.json$/i, ".bin") : pathStr.replace(/\.json$/i, ".bin")));

          const existing = this.savedIndexes.get(idxName);
          let vectors = (existing && existing.createdAt === (data.createdAt || "") && existing.vectors)
            ? existing.vectors
            : null;
          let dim = data.dim || 512;
          let ntotal = data.ntotal || data.texts.length;

          if (!vectors) {
            try {
              if (typeof IOUtils !== "undefined" && IOUtils.read && await IOUtils.exists(binPath)) {
                const binBytes = await IOUtils.read(binPath);
                const parsed = this.deserializeFaissIndexFlatIP(binBytes);
                vectors = parsed.vectors;
                dim = parsed.dim;
                ntotal = parsed.ntotal;
              }
            } catch (binErr) {
              Zotero.debug(`[AcademicLens] Could not read binary ${binPath}, will reconstruct vectors if needed: ${binErr}`);
            }
          }

          diskMap.set(idxName, {
            name: idxName,
            binPath,
            chunksPath: fullPath,
            createdAt: data.createdAt || "",
            dim,
            ntotal,
            paperCount: data.paperCount || (data.docsSummary ? data.docsSummary.length : 0),
            embedMode: data.embedMode || "local",
            embedModel: data.embedModel || "local-512",
            docsSummary: data.docsSummary || [],
            texts: data.texts,
            metas: data.metas,
            vectors,
            _loadedFromDisk: true
          });
        } catch (parseErr) {
          Zotero.debug("[AcademicLens] Error loading index metadata " + fullPath + ": " + parseErr);
        }
      }

      // Merge disk indexes while retaining any in-memory-only indexes that were built this session
      const merged = new Map(diskMap);
      for (const [name, entry] of this.savedIndexes.entries()) {
        if (!merged.has(name) && entry && !entry._loadedFromDisk && Array.isArray(entry.texts) && entry.texts.length > 0) {
          merged.set(name, entry);
        }
      }
      this.savedIndexes = merged;
      if (this.activeIndexName && !this.savedIndexes.has(this.activeIndexName)) {
        this.activeIndexName = "";
      }
      Zotero.debug(`[AcademicLens] Loaded ${this.savedIndexes.size} saved FAISS index(es) from ${indexesDir}`);
    } catch (err) {
      Zotero.debug("[AcademicLens] loadSavedIndexesFromDisk error: " + err);
    }
  },

  async getOrLoadFaissIndex(indexName, win = null) {
    if (!indexName) return null;
    if (!this.savedIndexes.has(indexName)) {
      await this.loadSavedIndexesFromDisk();
    }
    const entry = this.savedIndexes.get(indexName);
    if (!entry) return null;

    // Reload from binary .bin on disk first if vectors were cleared (e.g. after Restart Session)
    if (!entry.vectors && entry.binPath) {
      try {
        if (typeof IOUtils !== "undefined" && IOUtils.read && await IOUtils.exists(entry.binPath)) {
          const binBytes = await IOUtils.read(entry.binPath);
          const parsed = this.deserializeFaissIndexFlatIP(binBytes);
          entry.vectors = parsed.vectors;
          entry.dim = parsed.dim;
          entry.ntotal = parsed.ntotal;
        }
      } catch (binErr) {
        Zotero.debug(`[AcademicLens] Binary reload fallback for "${indexName}": ${binErr}`);
      }
    }

    if (!entry.vectors && Array.isArray(entry.texts) && entry.texts.length > 0) {
      const { vectors: rawVecs, dim } = await this.callNexaEmbeddings(
        entry.texts,
        win,
        entry.embedMode === "local" ? "local" : null
      );
      entry.dim = dim;
      entry.ntotal = entry.texts.length;
      entry.vectors = this.l2NormalizeMatrix(rawVecs, dim);
    }
    return entry;
  },

  assembleFaissContextFromHits(topHits, maxContextChars = null, maxSources = 3) {
    const budget = maxContextChars || this.DEFAULT_MAX_CONTEXT_CHARS || 2000;
    const sourceOrder = [];
    const sourceMap = new Map(); // sourceKey -> { docEntry, chunks: [] }

    for (const hit of (topHits || [])) {
      const m = hit.metadata || {};
      const sourceKey = String(m.docId || m.source || m.title || "unknown");
      if (!sourceMap.has(sourceKey)) {
        if (sourceOrder.length >= maxSources) continue;
        sourceOrder.push(sourceKey);
        sourceMap.set(sourceKey, {
          docEntry: {
            id: m.docId || null,
            title: m.title || "Untitled",
            authors: m.authors || m.firstAuthor || "Unknown",
            firstAuthor: m.firstAuthor || "Unknown",
            year: m.year || "n.d.",
            display: m.display || `${m.firstAuthor || "Unknown"} (${m.year || "n.d."})`,
            url: m.url || "#",
            abstract: m.abstract || "",
            hasPdf: Boolean(m.hasPdf),
            fullText: ""
          },
          chunks: []
        });
      }
      sourceMap.get(sourceKey).chunks.push(hit);
    }

    const queryDocs = sourceOrder.map(k => sourceMap.get(k).docEntry);

    const contextParts = [];
    let usedChars = 0;

    for (let sIdx = 0; sIdx < sourceOrder.length; sIdx++) {
      const key = sourceOrder[sIdx];
      const group = sourceMap.get(key);
      const doc = group.docEntry;
      const citeNum = sIdx + 1;

      const selectedChunkTexts = [];
      const perSourceBudget = Math.max(350, Math.floor(budget / Math.max(1, sourceOrder.length)));
      let sourceChars = 0;

      for (const ch of group.chunks) {
        const cleanChunk = this.stripBracketCitations(ch.page_content || "").trim();
        if (!cleanChunk) continue;
        if (sourceChars + cleanChunk.length > perSourceBudget && selectedChunkTexts.length > 0) {
          break;
        }
        selectedChunkTexts.push(cleanChunk);
        sourceChars += cleanChunk.length;
      }

      const bodyText = selectedChunkTexts.join("\n...\n");
      const block = (
        `--- START SOURCE [${citeNum}] ---\n` +
        `Title: ${doc.title}\n` +
        `Authors: ${doc.authors} (${doc.year})\n` +
        `Retrieved FAISS Chunks:\n${bodyText}\n` +
        `--- END SOURCE [${citeNum}] ---`
      );

      if (usedChars + block.length > budget + 200 && contextParts.length > 0) {
        break;
      }
      contextParts.push(block);
      usedChars += block.length;
    }

    return {
      contextStr: contextParts.join("\n\n"),
      queryDocs,
      retrievedChunks: topHits || []
    };
  },

  /**
   * Port of _ServerEmbeddingRetriever.get_relevant_documents (app.py lines 328-338)
   * and /chat retrieval assembly (app.py lines 586-612).
   */
  async retrieveFromFaissIndex(indexEntry, query, maxContextChars = null, win = null) {
    if (!indexEntry || !Array.isArray(indexEntry.texts) || indexEntry.texts.length === 0) {
      return { contextStr: "", queryDocs: [], retrievedChunks: [] };
    }

    const budget = maxContextChars || this.DEFAULT_MAX_CONTEXT_CHARS || 2000;
    const dim = indexEntry.dim || 512;
    const ntotal = indexEntry.ntotal || indexEntry.texts.length;

    // 1. Embed query in the same embedding space as the index
    let qVecResult = await this.callNexaEmbeddings(
      [query],
      win,
      indexEntry.embedMode === "local" ? "local" : null
    );
    let qArr = qVecResult.vectors[0];
    if (!qArr || qArr.length !== dim) {
      qArr = this.computeLocalEmbeddings([query], dim)[0];
    }

    // L2-normalize query vector q
    const q = new Float32Array(dim);
    let qNormSq = 0;
    for (let j = 0; j < dim; j++) {
      const v = Number(qArr[j]) || 0;
      qNormSq += v * v;
    }
    const qNorm = Math.sqrt(qNormSq) + 1e-8;
    for (let j = 0; j < dim; j++) {
      q[j] = (Number(qArr[j]) || 0) / qNorm;
    }

    // 2. FAISS IndexFlatIP inner-product search: D, I = self.index.search(q, k)
    const scores = new Array(ntotal);
    const vecs = indexEntry.vectors;
    const hasVecs = Boolean(vecs && vecs.length >= ntotal * dim);
    for (let i = 0; i < ntotal; i++) {
      let dot = 0;
      if (hasVecs) {
        const offset = i * dim;
        for (let j = 0; j < dim; j++) {
          dot += vecs[offset + j] * q[j];
        }
      }
      scores[i] = { idx: i, score: dot };
    }

    scores.sort((a, b) => b.score - a.score);

    const kSearch = Math.min(this.DEFAULT_FAISS_K || 6, scores.length);
    const topHits = scores.slice(0, kSearch).map(s => ({
      page_content: indexEntry.texts[s.idx],
      metadata: indexEntry.metas[s.idx] || {},
      score: s.score
    }));

    return this.assembleFaissContextFromHits(topHits, budget, 3);
  },

  async handleSend(win) {
    const panes = win.document.querySelectorAll("#academic-lens-pane-library, #academic-lens-pane-reader");
    let pane = Array.from(panes).find(p => p.style.display !== "none");
    if (!pane) pane = win.document.getElementById("academic-lens-pane-library") || win.document.getElementById("academic-lens-pane-reader");
    if (!pane || this.isGenerating) return;

    const textarea = pane.querySelector("#al-input-query");
    const query    = textarea ? textarea.value.trim() : "";
    if (!query) return;

    textarea.value = "";

    const selectedIndexName = String(this.activeIndexName || "").trim();
    const useFaissIndex = Boolean(selectedIndexName);
    const isAutoSearch  = (!useFaissIndex && this.selectedDocuments.length === 0);

    this.appendMessage(pane, "user", query, win);

    const assistantMsgEl = this.appendMessage(pane, "assistant", "", win);
    const contentEl      = assistantMsgEl?.querySelector(".al-msg-content");
    contentEl?.classList.add("al-streaming-cursor");

    const bookEl = win.document.createElement("div");
    bookEl.className = "book";
    bookEl.innerHTML = '<div class="book__pg"></div><div class="book__pg"></div><div class="book__pg"></div><div class="book__pg"></div><div class="book__pg"></div>';
    assistantMsgEl?.appendChild(bookEl);

    this.isGenerating = true;
    const sendBtn = pane.querySelector("#send-btn") || pane.querySelector("#al-btn-send");
    if (sendBtn) {
      sendBtn.textContent = "Cancel";
      sendBtn.classList.add("cancel");
      sendBtn.title = "Cancel response generation";
    }

    const AbortCtrl = (win && win.AbortController) || (typeof AbortController !== 'undefined' ? AbortController : (typeof window !== 'undefined' ? window.AbortController : null));
    if (AbortCtrl) {
      this.abortController = new AbortCtrl();
    } else {
      this.abortController = { signal: null, abort: () => {} };
    }

    let queryDocs = [];
    let faissIndexEntry = null;
    let initialFaissResult = null;

    try {
      if (useFaissIndex) {
        if (contentEl) {
          contentEl.textContent = `Searching saved index "${selectedIndexName}"…`;
        }
        faissIndexEntry = await this.getOrLoadFaissIndex(selectedIndexName, win);
        if (!faissIndexEntry) {
          assistantMsgEl?.querySelector(".book")?.remove();
          contentEl?.classList.remove("al-streaming-cursor");
          if (contentEl) {
            contentEl.textContent = `Saved index "${selectedIndexName}" could not be loaded. Please select another index or create a new one.`;
          }
          return;
        }
        initialFaissResult = await this.retrieveFromFaissIndex(
          faissIndexEntry,
          query,
          this.DEFAULT_MAX_CONTEXT_CHARS,
          win
        );
        queryDocs = initialFaissResult.queryDocs;
        if (contentEl) {
          contentEl.textContent = "";
        }
      } else if (isAutoSearch) {
        if (contentEl) {
          contentEl.textContent = "Fast-searching library for relevant papers…";
        }
        queryDocs = await this.searchLibraryPapers(query, win, 1, 3);
        if (!queryDocs || queryDocs.length === 0) {
          assistantMsgEl?.querySelector(".book")?.remove();
          contentEl?.classList.remove("al-streaming-cursor");
          if (contentEl) {
            contentEl.textContent = `No matching papers were found in your Zotero library for "${query}". Try different keywords or drag papers into Selected Sources.`;
          }
          return;
        }
        this.renderMatchedPapersCard(assistantMsgEl, queryDocs, win);
        if (contentEl) {
          contentEl.textContent = "";
        }
      } else {
        // Wait for any in-flight PDF → .txt extractions before snapshotting
        const pendingExtractions = this.selectedDocuments
          .map(d => d._extractPromise)
          .filter(Boolean);
        if (pendingExtractions.length > 0 && !this.abstractOnly) {
          await Promise.allSettled(pendingExtractions);
        }

        // Snapshot sources for this question
        queryDocs = [...this.selectedDocuments];

        // Clear sources for each new question
        this.selectedDocuments = [];
        this.renderDocumentChips(win);
      }

      const hasPdfText = useFaissIndex || (!this.abstractOnly && queryDocs.some(d => d.fullText && d.fullText.trim().length > 0));
      const buildMessagesWithBudget = async (charBudget, historyTurns, forceAbstractOnly = false) => {
        let ctxStr = "";
        if (useFaissIndex && initialFaissResult) {
          if (charBudget === this.DEFAULT_MAX_CONTEXT_CHARS) {
            ctxStr = initialFaissResult.contextStr;
          } else {
            const reassembled = this.assembleFaissContextFromHits(initialFaissResult.retrievedChunks, charBudget, 3);
            ctxStr = reassembled.contextStr;
            if (reassembled.queryDocs.length > 0) {
              queryDocs = reassembled.queryDocs;
            }
          }
        } else {
          const prevAbsOnly = this.abstractOnly;
          if (forceAbstractOnly) this.abstractOnly = true;
          ctxStr = this.buildContext(queryDocs, query, charBudget);
          this.abstractOnly = prevAbsOnly;
        }

        const sysPrompt = (
          "You are a research assistant. Use ONLY the provided context to answer in concise bullet points.\n" +
          "At the end of EVERY bullet point, cite the source using single brackets, e.g., [1].\n" +
          "Be extremely brief to ensure rapid delivery.\n\n" +
          `<context>\n${ctxStr}\n</context>`
        );

        const recentHistory = historyTurns > 0
          ? this.chatHistory.slice(-historyTurns).map(h => ({
              role: h.role,
              content: String(h.content || "").slice(0, 250)
            }))
          : [];

        return [
          { role: "system", content: sysPrompt },
          ...recentHistory,
          { role: "user", content: query }
        ];
      };

      let fullText = "";

      const url = this.endpoint.replace(/\/+$/, "") + "/v1/chat/completions";
      const fetchFunc = (win && win.fetch) || (typeof fetch !== 'undefined' ? fetch : (typeof window !== 'undefined' ? window.fetch : null));

      const attemptRequest = async (messagesPayload, maxTok) => {
        return fetchFunc(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": "Bearer ollama"
          },
          body: JSON.stringify({
            model:       this.modelName,
            messages:    messagesPayload,
            stream:      true,
            max_tokens:  maxTok,
            temperature: 0.2
          }),
          signal: this.abortController.signal
        });
      };

      const initialMaxTokens = hasPdfText ? Math.min(this.maxTokens, 384) : Math.min(this.maxTokens, 512);
      const initialHistory   = 2;
      let resp = await attemptRequest(
        await buildMessagesWithBudget(this.DEFAULT_MAX_CONTEXT_CHARS, initialHistory, false),
        initialMaxTokens
      );

      // If llama-server returns HTTP 400 (e.g. exceed_context_size_error on 2048-token ctx),
      // automatically retry with a tighter context budget so the user's question succeeds.
      if (resp.status === 400) {
        Zotero.debug("[AcademicLens] HTTP 400 on initial request; retrying with compact context budget (1200 chars)...");
        resp = await attemptRequest(
          await buildMessagesWithBudget(1200, 0, false),
          320
        );
      }

      if (resp.status === 400 && hasPdfText) {
        Zotero.debug("[AcademicLens] HTTP 400 persisted; falling back to abstract-only context...");
        resp = await attemptRequest(
          await buildMessagesWithBudget(1200, 0, true),
          320
        );
      }

      if (!resp.ok) {
        let errDetail = resp.statusText;
        try {
          const errJson = await resp.json();
          if (errJson?.error?.message) errDetail = errJson.error.message;
        } catch (_) {}
        throw new Error(`HTTP ${resp.status}: ${errDetail}`);
      }

      const reader  = resp.body.getReader();
      const TDecoder = (win && win.TextDecoder) || (typeof TextDecoder !== 'undefined' ? TextDecoder : (typeof window !== 'undefined' ? window.TextDecoder : null));
      const decoder = TDecoder ? new TDecoder("utf-8") : { decode: (v) => String.fromCharCode.apply(null, new Uint8Array(v)) };
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const t = line.trim();
          if (!t.startsWith("data:")) continue;
          const data = t.slice(5).trim();
          if (data === "[DONE]") break;
          try {
            const parsed = JSON.parse(data);
            const delta  = parsed.choices?.[0]?.delta?.content || "";
            if (delta) {
              fullText += this.cleanMojibake(delta);
              this.updateAssistantText(contentEl, fullText);
            }
          } catch (_) { /* incomplete chunk */ }
        }
      }

      assistantMsgEl?.querySelector(".book")?.remove();
      contentEl?.classList.remove("al-streaming-cursor");
      const sessionEntry = this.recordSessionChat(query, fullText, queryDocs);
      this.finalizeAssistantMessage(assistantMsgEl, fullText, win.document, queryDocs, win, sessionEntry.msg_id, null);

      this.chatHistory.push({ role: "user",      content: query });
      this.chatHistory.push({ role: "assistant", content: fullText });

    } catch (err) {
      assistantMsgEl?.querySelector(".book")?.remove();
      contentEl?.classList.remove("al-streaming-cursor");
      if (err.name === "AbortError") {
        if (contentEl) contentEl.textContent += " (cancelled)";
      } else {
        if (contentEl) contentEl.textContent = `⚠ Error connecting to ${this.endpoint}: ${err.message}`;
      }
    } finally {
      assistantMsgEl?.querySelector(".book")?.remove();
      this.isGenerating = false;
      this.abortController = null;
      if (sendBtn) {
        sendBtn.textContent = "Send";
        sendBtn.classList.remove("cancel");
        sendBtn.title = "Send question (Enter)";
      }
    }
  },

  abortGeneration(win) {
    if (this.abortController) {
      try {
        this.abortController.abort();
      } catch (_) {}
    }
    const panes = win?.document?.querySelectorAll?.("#academic-lens-pane-library, #academic-lens-pane-reader");
    panes?.forEach(pane => {
      pane.querySelectorAll(".book").forEach(b => b.remove());
      const cursor = pane.querySelector(".al-streaming-cursor");
      if (cursor) cursor.classList.remove("al-streaming-cursor");
      const sendBtn = pane.querySelector("#send-btn") || pane.querySelector("#al-btn-send");
      if (sendBtn) {
        sendBtn.textContent = "Send";
        sendBtn.classList.remove("cancel");
        sendBtn.title = "Send question (Enter)";
      }
    });
  },

  updateAssistantText(contentEl, rawText) {
    if (!contentEl) return;
    const parentMsg = contentEl.closest?.(".al-message") || contentEl.parentElement;
    const book = parentMsg?.querySelector(".book");
    if (book && rawText && rawText.trim().length > 0) {
      book.remove();
    }
    let text = this.cleanResponseTags(rawText);
    text = this.formatBulletPoints(text);
    text = text.replace(/\[\[(\d+)\]\]/g, "[$1]");
    contentEl.textContent = text;
  },

  createRankingUI(container, msgId, doc = null, initialRating = null) {
    if (!container) return;
    const docToUse = doc || container.ownerDocument;
    if (!docToUse) return;

    container.querySelector(".feedback-container")?.remove();

    const feedbackDiv = docToUse.createElement("div");
    feedbackDiv.className = "feedback-container";
    if (msgId) feedbackDiv.dataset.msgId = String(msgId);
    feedbackDiv.innerHTML = '<span style="font-size:0.7rem; color:#999;">Rate this response:</span>';

    const selectedNum = Number(initialRating);

    [1, 2, 3, 4, 5].forEach(num => {
      const btn = docToUse.createElement("button");
      btn.className = "rank-btn" + (selectedNum === num ? " selected" : "");
      btn.textContent = String(num);
      btn.dataset.rating = String(num);
      btn.title = `Rate response ${num} out of 5`;
      btn.onclick = () => {
        // Update selection in this container and any mirrored pane with the same msgId
        const applySelection = (fbEl) => {
          fbEl.querySelectorAll(".rank-btn").forEach(b => {
            b.classList.toggle("selected", Number(b.dataset.rating) === num);
          });
        };
        applySelection(feedbackDiv);
        if (msgId && docToUse.querySelectorAll) {
          docToUse.querySelectorAll(".feedback-container").forEach(fb => {
            if (fb !== feedbackDiv && fb.dataset?.msgId === String(msgId)) {
              applySelection(fb);
            }
          });
        }
        if (msgId) {
          this.recordSessionFeedback(msgId, num);
        }
      };
      feedbackDiv.appendChild(btn);
    });

    container.appendChild(feedbackDiv);
  },

  finalizeAssistantMessage(msgEl, fullResponse, doc, sourceDocs = [], win = null, msgId = null, initialRating = null) {
    if (!msgEl) return;
    const contentEl = msgEl.querySelector(".al-msg-content");
    if (!contentEl) return;

    let cleaned      = this.cleanResponseTags(fullResponse);
    cleaned          = this.formatBulletPoints(cleaned);
    cleaned          = cleaned.replace(/\[\[(\d+)\]\]/g, "[$1]");

    const docsToUse = (sourceDocs && sourceDocs.length > 0) ? sourceDocs : this.selectedDocuments;

    // Replace [n] (or [[n]]) with inline citation spans
    const docMap = {};
    docsToUse.forEach((d, i) => { docMap[i + 1] = d.display; });

    let html = this.escapeHtml(cleaned);
    html = html.replace(/\[\[?(\d+)\]?\]/g, (_, n) => {
      const label = docMap[n] || `Source ${n}`;
      return `<span class="al-citation-tag" title="Source [${n}]">[${n}] ${label}</span>`;
    });

    contentEl.innerHTML = html;

    const docToUse = doc || msgEl?.ownerDocument;

    // Sources list below assistant message (matching app.py)
    if (docsToUse.length > 0 && docToUse) {
      const srcList = docToUse.createElement("div");
      srcList.className = "al-sources-list";
      const title = docToUse.createElement("div");
      title.className = "al-sources-title";
      title.textContent = "Sources";
      srcList.appendChild(title);

      const tagsWrapper = docToUse.createElement("div");
      tagsWrapper.className = "al-sources-tags";

      docsToUse.forEach((d, i) => {
        const tag = docToUse.createElement("span");
        tag.className = "al-source-tag academic";
        tag.title = `${d.title} (${d.authors})`;
        tag.textContent = `[${i + 1}] ${d.display}`;
        tag.addEventListener("click", () => {
          try {
            if (win && win.ZoteroPane && d.id) {
              win.ZoteroPane.selectItem(d.id);
            }
          } catch (_) {}
        });
        tagsWrapper.appendChild(tag);
      });
      srcList.appendChild(tagsWrapper);
      msgEl.appendChild(srcList);
    }

    // Feedback ranking section at the bottom of the response (matching templates/index.html)
    this.createRankingUI(msgEl, msgId, docToUse, initialRating);
  },

  appendMessage(pane, sender, text, win = null) {
    const area = pane.querySelector("#al-messages-area");
    if (!area) return null;

    const d   = pane.ownerDocument || win?.document;
    const msg = d.createElement("div");
    msg.className = `al-message ${sender}`;

    const hdr = d.createElement("div");
    hdr.className   = "al-msg-header";

    const titleSpan = d.createElement("span");
    titleSpan.textContent = sender === "user" ? "You" : "Academic Lens";
    hdr.appendChild(titleSpan);

    if (sender === "assistant") {
      const copyBtn = d.createElement("button");
      copyBtn.className = "al-btn-copy-msg";
      copyBtn.textContent = "Copy";
      copyBtn.title = "Copy response to clipboard";
      copyBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const content = msg.querySelector(".al-msg-content")?.textContent || "";
        this.copyToClipboard(win || pane.ownerDocument?.defaultView, content);
        copyBtn.textContent = "Copied!";
        setTimeout(() => { copyBtn.textContent = "Copy"; }, 2000);
      });
      hdr.appendChild(copyBtn);
    }

    const cnt = d.createElement("div");
    cnt.className   = "al-msg-content";
    cnt.textContent = text;

    msg.appendChild(hdr);
    msg.appendChild(cnt);
    area.appendChild(msg);
    area.scrollTop = area.scrollHeight;
    return msg;
  },

  copyToClipboard(win, text) {
    if (!text) return false;
    try {
      if (win?.navigator?.clipboard?.writeText) {
        win.navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {}
    try {
      const clipHelper = Components.classes["@mozilla.org/widget/clipboardhelper;1"]
        ?.getService(Components.interfaces.nsIClipboardHelper);
      if (clipHelper) {
        clipHelper.copyString(text);
        return true;
      }
    } catch (_) {}
    try {
      const doc = win?.document || (typeof document !== 'undefined' ? document : null);
      if (doc) {
        const ta = doc.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        doc.body.appendChild(ta);
        ta.select();
        doc.execCommand("copy");
        ta.remove();
        return true;
      }
    } catch (_) {}
    return false;
  },

  /* ============================================================
     Session Export & Import (JSON, ported from app.py & index.html)
  ============================================================ */

  generateSessionId() {
    return (
      Math.random().toString(36).substring(2, 15) +
      Math.random().toString(36).substring(2, 15)
    );
  },

  formatSessionTimestamp(date = new Date()) {
    const pad = (n) => String(n).padStart(2, "0");
    return (
      `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
      `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    );
  },

  recordSessionChat(query, rawResponse, sourceDocs = [], msgId = null) {
    if (!this.sessionId) {
      this.sessionId = this.generateSessionId();
    }
    const finalMsgId = msgId || `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const sources = (Array.isArray(sourceDocs) ? sourceDocs : []).map(d => ({
      file: d.txtPath || d.title || d.display || "",
      url: d.url || "#",
      display: d.display || `${d.firstAuthor || "Unknown"} (${d.year || "n.d."})`,
      id: d.id ?? null,
      title: d.title || d.display || "Untitled",
      authors: d.authors || d.firstAuthor || "Unknown",
      year: d.year || "n.d."
    }));

    let formattedResponse = this.cleanResponseTags(rawResponse || "");
    formattedResponse = this.formatBulletPoints(formattedResponse);
    formattedResponse = formattedResponse.replace(/\[\[(\d+)\]\]/g, "[$1]");

    const entry = {
      type: "chat",
      session_id: this.sessionId,
      msg_id: finalMsgId,
      timestamp: this.formatSessionTimestamp(new Date()),
      query: String(query || ""),
      response: formattedResponse,
      rating: null,
      sources
    };
    this.sessionLogs.push(entry);
    return entry;
  },

  recordSessionFeedback(msgId, rating) {
    const id = String(msgId || "").trim();
    const score = Number(rating);
    if (!id || !Number.isFinite(score) || score < 1 || score > 5) return null;

    if (!this.sessionId) {
      this.sessionId = this.generateSessionId();
    }

    // 1. Attach rating directly to the matching chat entry for convenient inspection
    const chatEntry = this.sessionLogs.find(
      e => e && e.type === "chat" && String(e.msg_id) === id
    );
    if (chatEntry) {
      chatEntry.rating = score;
    }

    // 2. Also maintain a "type": "feedback" log entry matching app.py's /feedback schema
    const ts = this.formatSessionTimestamp(new Date());
    const existingFb = this.sessionLogs.find(
      e => e && e.type === "feedback" && String(e.msg_id) === id
    );
    if (existingFb) {
      existingFb.rating = score;
      existingFb.timestamp = ts;
      return existingFb;
    }

    const fbEntry = {
      type: "feedback",
      session_id: chatEntry?.session_id || this.sessionId,
      msg_id: id,
      rating: score,
      timestamp: ts
    };
    this.sessionLogs.push(fbEntry);
    return fbEntry;
  },

  async pickSessionFile(win, mode, defaultFilename = "") {
    if (typeof Components === "undefined" || !Components.classes || !Components.interfaces?.nsIFilePicker) {
      return null;
    }
    const nsIFilePicker = Components.interfaces.nsIFilePicker;
    const fp = Components.classes["@mozilla.org/filepicker;1"].createInstance(nsIFilePicker);
    const title = mode === nsIFilePicker.modeSave
      ? "Save Academic Lens Session"
      : "Load Academic Lens Session";

    if (win && win.browsingContext) {
      try {
        fp.init(win.browsingContext, title, mode);
      } catch (_) {
        fp.init(win, title, mode);
      }
    } else {
      fp.init(win, title, mode);
    }

    if (mode === nsIFilePicker.modeSave) {
      fp.appendFilter("JSON Files (*.json)", "*.json");
      fp.appendFilters(nsIFilePicker.filterAll);
      fp.defaultString = defaultFilename || `session_${this.sessionId || "export"}.json`;
      fp.defaultExtension = "json";
    } else {
      fp.appendFilter("Session JSON Files (*.json, *.jsonl)", "*.json; *.jsonl");
      fp.appendFilters(nsIFilePicker.filterAll);
    }

    const rv = await new Promise((resolve) => {
      if (typeof fp.open === "function") {
        fp.open((res) => resolve(res));
      } else if (typeof fp.show === "function") {
        resolve(fp.show());
      } else {
        resolve(nsIFilePicker.returnCancel);
      }
    });

    if (rv === nsIFilePicker.returnOK || rv === nsIFilePicker.returnReplace) {
      return fp.file || null;
    }
    return { cancelled: true };
  },

  async saveSession(win, root = null) {
    try {
      if (!this.sessionLogs || this.sessionLogs.length === 0) {
        this._alert(win, "There are no chat messages in the current session to save yet.");
        return;
      }

      if (!this.sessionId) {
        this.sessionId = this.generateSessionId();
      }

      const defaultFilename = `session_${this.sessionId}.json`;
      const jsonText = JSON.stringify(this.sessionLogs, null, 2);

      // Primary path: Zotero native Save File Picker
      const nsIFilePicker = typeof Components !== "undefined" ? Components.interfaces?.nsIFilePicker : null;
      if (nsIFilePicker) {
        const picked = await this.pickSessionFile(win, nsIFilePicker.modeSave, defaultFilename);
        if (picked && picked.cancelled) return;
        if (picked && picked.path) {
          let targetPath = picked.path;
          if (!/\.(json|jsonl)$/i.test(targetPath)) {
            targetPath += ".json";
          }
          if (typeof IOUtils !== "undefined" && IOUtils.writeUTF8) {
            await IOUtils.writeUTF8(targetPath, jsonText);
          } else if (Zotero.File?.putContentsAsync) {
            await Zotero.File.putContentsAsync(Zotero.File.pathToFile(targetPath), jsonText);
          } else {
            throw new Error("File write API unavailable");
          }
          const shortName = targetPath.split(/[\\/]/).pop() || defaultFilename;
          this.setIndexStatus(root, `Saved session (${this.sessionLogs.length} exchange${this.sessionLogs.length === 1 ? "" : "s"}) to ${shortName}.`, "success");
          if (win?.setTimeout) {
            win.setTimeout(() => this.setIndexStatus(root, "", ""), 4000);
          }
          return;
        }
      }

      // Fallback path: browser Blob download (matching templates/index.html)
      const doc = root?.ownerDocument || win?.document;
      if (doc && win?.URL?.createObjectURL) {
        const blob = new win.Blob([jsonText], { type: "application/json" });
        const url = win.URL.createObjectURL(blob);
        const a = doc.createElement("a");
        a.href = url;
        a.download = defaultFilename;
        doc.body.appendChild(a);
        a.click();
        win.URL.revokeObjectURL(url);
        a.remove();
        this.setIndexStatus(root, `Exported session to ${defaultFilename}.`, "success");
        if (win?.setTimeout) {
          win.setTimeout(() => this.setIndexStatus(root, "", ""), 4000);
        }
      }
    } catch (err) {
      Zotero.debug("[AcademicLens] saveSession error: " + err);
      this._alert(win, "Failed to save session: " + (err?.message || err));
    }
  },

  async loadSession(win, root = null) {
    try {
      const nsIFilePicker = typeof Components !== "undefined" ? Components.interfaces?.nsIFilePicker : null;
      let rawText = "";
      let loadedName = "";

      if (nsIFilePicker) {
        const picked = await this.pickSessionFile(win, nsIFilePicker.modeOpen);
        if (picked && picked.cancelled) return;
        if (picked && picked.path) {
          loadedName = picked.leafName || picked.path.split(/[\\/]/).pop() || "session.json";
          if (typeof IOUtils !== "undefined" && IOUtils.readUTF8) {
            rawText = await IOUtils.readUTF8(picked.path);
          } else if (Zotero.File?.getContentsAsync) {
            rawText = await Zotero.File.getContentsAsync(picked.path);
          } else {
            throw new Error("File read API unavailable");
          }
        }
      } else {
        // Fallback path: hidden <input type="file"> (matching templates/index.html)
        const doc = root?.ownerDocument || win?.document;
        if (!doc) return;
        const result = await new Promise((resolve, reject) => {
          const input = doc.createElement("input");
          input.type = "file";
          input.accept = ".json,.jsonl,application/json";
          input.style.display = "none";
          input.addEventListener("change", () => {
            const file = input.files?.[0];
            input.remove();
            if (!file) { resolve(null); return; }
            const reader = new (win.FileReader || FileReader)();
            reader.onload = (ev) => resolve({ name: file.name, text: String(ev.target?.result || "") });
            reader.onerror = () => reject(new Error("Could not read selected file"));
            reader.readAsText(file);
          }, { once: true });
          doc.body.appendChild(input);
          input.click();
        });
        if (!result) return;
        loadedName = result.name;
        rawText = result.text;
      }

      if (!rawText || !rawText.trim()) {
        throw new Error("Selected session file is empty.");
      }

      const logs = this.parseSessionJson(rawText);
      const count = this.applyLoadedSession(logs, win);
      if (count === 0) {
        throw new Error("No chat entries found in the selected session file.");
      }

      this.setIndexStatus(root, `Loaded session "${loadedName}" (${count} exchange${count === 1 ? "" : "s"}).`, "success");
      if (win?.setTimeout) {
        win.setTimeout(() => this.setIndexStatus(root, "", ""), 4000);
      }
    } catch (err) {
      Zotero.debug("[AcademicLens] loadSession error: " + err);
      this._alert(win, "Failed to load session: " + (err?.message || err));
    }
  },

  parseSessionJson(rawText) {
    const trimmed = String(rawText || "").trim();
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.logs)) return parsed.logs;
      if (parsed && Array.isArray(parsed.messages)) return parsed.messages;
      throw new Error("Invalid session format (expected a JSON array of chat entries).");
    } catch (jsonErr) {
      // Fallback: support JSONL (one JSON object per line, matching metrics/chat_logs.jsonl)
      const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const parsedLines = [];
      for (const line of lines) {
        try {
          parsedLines.push(JSON.parse(line));
        } catch (_) {
          throw new Error("Invalid JSON session file.");
        }
      }
      if (parsedLines.length > 0) return parsedLines;
      throw jsonErr;
    }
  },

  normalizeLoadedSource(src, idx = 0) {
    if (!src || typeof src !== "object") {
      return {
        id: null,
        title: `Source ${idx + 1}`,
        authors: "Unknown",
        firstAuthor: "Unknown",
        year: "n.d.",
        display: `Source ${idx + 1}`,
        url: "#",
        txtPath: ""
      };
    }
    const fileLabel = String(src.file || "").replace(/\.[^.]+$/, "").trim();
    const display = String(src.display || src.title || fileLabel || `Source ${idx + 1}`).trim();
    const title = String(src.title || fileLabel || display).trim();
    const authors = String(src.authors || src.firstAuthor || display).trim();
    return {
      id: src.id ?? null,
      title,
      authors,
      firstAuthor: String(src.firstAuthor || authors.split(",")[0] || "Unknown").trim(),
      year: String(src.year || "n.d.").trim(),
      display,
      url: String(src.url || "#").trim() || "#",
      txtPath: String(src.file || "").trim()
    };
  },

  applyLoadedSession(logs, win) {
    const rawLogs = Array.isArray(logs) ? logs : [];
    const chatEntries = rawLogs.filter(
      log => log && typeof log === "object" && (log.type === "chat" || (typeof log.query === "string" && typeof log.response === "string"))
    );
    if (chatEntries.length === 0) return 0;

    // Collect saved feedback ratings keyed by msg_id (from app.py's type:"feedback" entries)
    const feedbackByMsgId = new Map();
    rawLogs.forEach(log => {
      if (log && log.type === "feedback" && log.msg_id && log.rating != null) {
        feedbackByMsgId.set(String(log.msg_id), {
          rating: Number(log.rating),
          timestamp: log.timestamp || this.formatSessionTimestamp(new Date()),
          session_id: log.session_id || ""
        });
      }
    });

    if (this.isGenerating || this.abortController) {
      this.abortGeneration(win);
    }

    this.chatHistory = [];
    this.sessionLogs = [];

    const panes = Array.from(win.document.querySelectorAll("#academic-lens-pane-library, #academic-lens-pane-reader"));
    panes.forEach(pane => {
      const area = pane.querySelector("#al-messages-area");
      if (area) area.innerHTML = "";
    });

    chatEntries.forEach((log, entryIdx) => {
      if (log.session_id) {
        this.sessionId = String(log.session_id);
      }
      const msgId = String(log.msg_id || `msg_loaded_${entryIdx + 1}`);
      const queryText = String(log.query || "");
      const responseText = String(log.response || "");
      const normalizedSources = Array.isArray(log.sources)
        ? log.sources.map((s, i) => this.normalizeLoadedSource(s, i))
        : [];
      const fbRecord = feedbackByMsgId.get(msgId);
      const savedRating = fbRecord ? fbRecord.rating : (log.rating != null ? Number(log.rating) : null);

      panes.forEach(pane => {
        this.appendMessage(pane, "user", queryText, win);
        const assistantMsgEl = this.appendMessage(pane, "assistant", "", win);
        this.finalizeAssistantMessage(assistantMsgEl, responseText, win.document, normalizedSources, win, msgId, savedRating);
      });

      this.chatHistory.push({ role: "user", content: queryText });
      this.chatHistory.push({ role: "assistant", content: responseText });

      const entrySessionId = log.session_id || this.sessionId || this.generateSessionId();
      this.sessionLogs.push({
        type: "chat",
        session_id: entrySessionId,
        msg_id: msgId,
        timestamp: log.timestamp || this.formatSessionTimestamp(new Date()),
        query: queryText,
        response: responseText,
        rating: Number.isFinite(savedRating) ? savedRating : null,
        sources: normalizedSources.map(d => ({
          file: d.txtPath || d.title || d.display,
          url: d.url || "#",
          display: d.display,
          id: d.id,
          title: d.title,
          authors: d.authors,
          year: d.year
        }))
      });

      if (Number.isFinite(savedRating) && savedRating >= 1 && savedRating <= 5) {
        this.sessionLogs.push({
          type: "feedback",
          session_id: fbRecord?.session_id || entrySessionId,
          msg_id: msgId,
          rating: savedRating,
          timestamp: fbRecord?.timestamp || this.formatSessionTimestamp(new Date())
        });
      }
    });

    panes.forEach(pane => {
      const area = pane.querySelector("#al-messages-area");
      if (area) area.scrollTop = area.scrollHeight;
    });

    return chatEntries.length;
  },

  escapeHtml(str) {
    if (!str) return "";
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  },

  /* ============================================================
     Endpoint Testing & Settings Persistence
  ============================================================ */

  setPausedState(root) {
    const statusText = root.querySelector("#al-cfg-status-text");
    const badge = root.querySelector("#al-cfg-conn-badge");
    const warning = root.querySelector("#al-cfg-warning");

    if (statusText) {
      statusText.className = "al-cfg-status-text paused";
      statusText.textContent = "Paused";
    }
    if (badge) {
      badge.className = "al-conn-badge paused";
      badge.textContent = "Disconnected (paused)";
    }
    if (warning) warning.classList.remove("visible");
  },

  startEndpointPolling(win) {
    if (!win || win.closed || typeof win.setInterval !== "function") return;
    this.stopEndpointPolling(win);
    const intervalMs = this.ENDPOINT_POLL_INTERVAL_MS || 5000;
    const timerId = win.setInterval(() => {
      if (!win || win.closed || !win.document) {
        this.stopEndpointPolling(win);
        return;
      }
      this.pollWindowEndpoint(win);
    }, intervalMs);
    this._endpointPollTimers.set(win, timerId);
    Zotero.debug(`[AcademicLens] Started endpoint connection polling every ${intervalMs}ms`);
  },

  stopEndpointPolling(win) {
    if (!this._endpointPollTimers || !this._endpointPollTimers.has(win)) return;
    const timerId = this._endpointPollTimers.get(win);
    try {
      if (win && !win.closed && typeof win.clearInterval === "function") {
        win.clearInterval(timerId);
      }
    } catch (_) {}
    this._endpointPollTimers.delete(win);
  },

  stopAllEndpointPolling() {
    if (!this._endpointPollTimers) return;
    for (const [win, timerId] of Array.from(this._endpointPollTimers.entries())) {
      try {
        if (win && !win.closed && typeof win.clearInterval === "function") {
          win.clearInterval(timerId);
        }
      } catch (_) {}
    }
    this._endpointPollTimers.clear();
  },

  async pollWindowEndpoint(win) {
    if (!win || win.closed || !win.document) return;
    const roots = Array.from(win.document.querySelectorAll(".al-html-root"));
    if (roots.length === 0) return;

    if (!this.connectionEnabled) {
      roots.forEach(r => this.setPausedState(r));
      return;
    }

    // Prefer the currently visible pane's root as the source of endpoint/model inputs
    const visibleRoot = roots.find(r => {
      const shell = r.closest?.(".al-vbox-shell");
      return !shell || shell.style.display !== "none";
    }) || roots[0];

    await this.testEndpoint(visibleRoot, { silent: true, syncAllRoots: true });
  },

  applyEndpointResult(roots, { testUrl, targetModel, availableModels = [], ok = false, errorMessage = "" }) {
    const listKey = availableModels.join("\u0000");

    // Check if the specific model configured is actually hosted
    const hasExactModel = ok && targetModel && availableModels.includes(targetModel);
    // Case-insensitive / prefix matching fallback (e.g. "llama3.2:3b" vs "llama3.2")
    const hasFuzzyModel = ok && targetModel && availableModels.some(
      m => m.toLowerCase().includes(targetModel.toLowerCase()) || targetModel.toLowerCase().includes(m.toLowerCase())
    );

    roots.forEach(r => {
      if (!r || !r.isConnected) return;
      const doc = r.ownerDocument || (typeof document !== "undefined" ? document : null);
      const statusText = r.querySelector("#al-cfg-status-text");
      const badge = r.querySelector("#al-cfg-conn-badge");
      const warning = r.querySelector("#al-cfg-warning");
      const modelSelect = r.querySelector("#al-select-model");

      if (ok) {
        if (modelSelect) {
          const isFocused = Boolean(doc && doc.activeElement === modelSelect);
          const prevKey = modelSelect.dataset?.alModelsKey || "";
          if (availableModels.length > 0 && doc) {
            if (!isFocused && (prevKey !== listKey || modelSelect.options.length <= 1)) {
              modelSelect.innerHTML = '<option value="">Select available model…</option>';
              availableModels.forEach(m => {
                const opt = doc.createElement("option");
                opt.value = m;
                opt.textContent = m;
                if (m === targetModel) opt.selected = true;
                modelSelect.appendChild(opt);
              });
              if (modelSelect.dataset) modelSelect.dataset.alModelsKey = listKey;
            }
            modelSelect.style.display = "inline-block";
          } else if (!isFocused) {
            modelSelect.style.display = "none";
            if (modelSelect.dataset) modelSelect.dataset.alModelsKey = "";
          }
        }

        if (hasExactModel || hasFuzzyModel) {
          if (statusText) {
            statusText.className = "al-cfg-status-text connected";
            statusText.textContent = "Online";
          }
          if (badge) {
            badge.className = "al-conn-badge connected";
            badge.textContent = `✓ Ready (${targetModel})`;
          }
          if (warning) warning.classList.remove("visible");
        } else if (availableModels.length > 0) {
          if (statusText) {
            statusText.className = "al-cfg-status-text model-missing";
            statusText.textContent = "Model Missing";
          }
          if (badge) {
            badge.className = "al-conn-badge model-missing";
            badge.textContent = `⚠ Model "${targetModel}" not found`;
          }
          if (warning) {
            warning.innerHTML = `Endpoint is online, but model <b>${this.escapeHtml(targetModel)}</b> is not hosted.<br/>` +
              `Available: <b>${this.escapeHtml(availableModels.join(", "))}</b>. Select from dropdown or run <code>ollama run ${this.escapeHtml(targetModel)}</code>.`;
            warning.classList.add("visible");
          }
        } else {
          if (statusText) {
            statusText.className = "al-cfg-status-text model-missing";
            statusText.textContent = "No Models";
          }
          if (badge) {
            badge.className = "al-conn-badge model-missing";
            badge.textContent = "⚠ Endpoint online, no models";
          }
          if (warning) {
            warning.textContent = `Endpoint is reachable, but returned 0 models. Check that your LLM server has models pulled and loaded.`;
            warning.classList.add("visible");
          }
        }
      } else {
        if (statusText) {
          statusText.className = "al-cfg-status-text disconnected";
          statusText.textContent = "Offline";
        }
        if (badge) {
          badge.className = "al-conn-badge disconnected";
          badge.textContent = "✗ Endpoint not reachable";
        }
        if (warning) {
          warning.textContent = `⚠ Cannot connect to ${testUrl}: ${errorMessage}`;
          warning.classList.add("visible");
        }
      }
    });
  },

  async testEndpoint(root, options = {}) {
    const { silent = false, syncAllRoots = false } = options || {};
    if (!root) return;

    const ownerDoc = root.ownerDocument || (typeof document !== "undefined" ? document : null);
    const ownerWin = ownerDoc?.defaultView || (typeof Zotero !== "undefined" && Zotero.getMainWindow ? Zotero.getMainWindow() : null);
    const targetRoots = (syncAllRoots && ownerDoc)
      ? Array.from(ownerDoc.querySelectorAll(".al-html-root"))
      : [root];

    if (!this.connectionEnabled) {
      targetRoots.forEach(r => this.setPausedState(r));
      return;
    }

    if (silent && this._endpointCheckInFlight) {
      return;
    }

    const statusText = root.querySelector("#al-cfg-status-text");
    const badge = root.querySelector("#al-cfg-conn-badge");
    const testBtn = root.querySelector("#al-btn-cfg-test");
    const epInput = root.querySelector("#al-input-endpoint");
    const modelInput = root.querySelector("#al-input-model");

    const rawEp = epInput && typeof epInput.value === "string" && epInput.value.trim() ? epInput.value.trim() : (this.endpoint || "");
    const testUrl = (rawEp || this.DEFAULT_ENDPOINT).replace(/\/+$/, "");
    const targetModel = (modelInput && typeof modelInput.value === "string" && modelInput.value.trim() ? modelInput.value.trim() : (this.modelName || ""));

    if (!silent) {
      if (statusText) {
        statusText.className = "al-cfg-status-text checking";
        statusText.textContent = "Checking…";
      }
      if (badge) {
        badge.className = "al-conn-badge checking";
        badge.textContent = "Checking endpoint…";
      }
      if (testBtn) testBtn.textContent = "…";
    }

    this._endpointCheckInFlight = true;
    let timeoutId = null;

    try {
      if (!testUrl || !/^https?:\/\/.+/.test(testUrl)) {
        throw new Error("Invalid endpoint URL (must start with http:// or https://)");
      }

      const fetchFn = (typeof fetch !== "undefined" ? fetch : (ownerWin?.fetch || null));
      if (!fetchFn) {
        throw new Error("Fetch API unavailable");
      }

      const AbortCtrl = ownerWin?.AbortController || (typeof AbortController !== "undefined" ? AbortController : null);
      const ctrl = AbortCtrl ? new AbortCtrl() : null;
      if (ctrl && ownerWin?.setTimeout) {
        timeoutId = ownerWin.setTimeout(() => {
          try { ctrl.abort(); } catch (_) {}
        }, 4000);
      }

      const r = await fetchFn(`${testUrl}/v1/models`, {
        method: "GET",
        headers: { "Authorization": "Bearer ollama" },
        signal: ctrl?.signal
      });

      if (!r.ok) {
        throw new Error(`Endpoint returned HTTP ${r.status}`);
      }

      const json = await r.json();
      const availableModels = ((json && json.data) || []).map(m => m.id).filter(Boolean);

      if (this._lastEndpointOnline === false) {
        this._embedEndpointFailed.clear();
      }
      this._lastEndpointOnline = true;

      this.applyEndpointResult(targetRoots, {
        testUrl,
        targetModel,
        availableModels,
        ok: true
      });
    } catch (e) {
      this._lastEndpointOnline = false;
      const errMsg = e?.name === "AbortError" ? "Connection timed out" : (e?.message || String(e));
      this.applyEndpointResult(targetRoots, {
        testUrl,
        targetModel,
        ok: false,
        errorMessage: errMsg
      });
    } finally {
      if (timeoutId && ownerWin?.clearTimeout) {
        try { ownerWin.clearTimeout(timeoutId); } catch (_) {}
      }
      this._endpointCheckInFlight = false;
      if (!silent && testBtn) testBtn.textContent = "Test";
    }
  },

  async fetchAndSelectModel(root) {
    const epInput = root.querySelector("#al-input-endpoint");
    const fetchBtn = root.querySelector("#al-btn-fetch-models");
    const rawEp = epInput && typeof epInput.value === "string" ? epInput.value.trim() : (this.endpoint || "");
    const testUrl = (rawEp || this.DEFAULT_ENDPOINT).replace(/\/+$/, "");

    if (!testUrl) return;
    if (fetchBtn) fetchBtn.textContent = "Fetching…";

    try {
      await this.testEndpoint(root, { silent: false, syncAllRoots: true });
      if (fetchBtn) fetchBtn.textContent = "✓ Updated";
    } catch (_) {
      if (fetchBtn) fetchBtn.textContent = "Failed";
    } finally {
      const timerWin = (root.ownerDocument?.defaultView || (typeof Zotero !== "undefined" && Zotero.getMainWindow ? Zotero.getMainWindow() : null) || (typeof window !== "undefined" ? window : null));
      if (timerWin) timerWin.setTimeout(() => {
        if (fetchBtn) fetchBtn.textContent = "↻ Fetch Models";
      }, 2500);
    }
  },

  updateAllSidebars(skipRoot = null) {
    this.loadSettings();

    const windowsToUpdate = [];
    if (this.windows) {
      for (const [win] of this.windows) {
        if (win && !win.closed && win.document) {
          windowsToUpdate.push(win);
        }
      }
    }
    try {
      const mainWin = (typeof Zotero !== "undefined" && Zotero.getMainWindow) ? Zotero.getMainWindow() : null;
      if (mainWin && !windowsToUpdate.includes(mainWin) && !mainWin.closed && mainWin.document) {
        windowsToUpdate.push(mainWin);
      }
    } catch (_) {}

    for (const win of windowsToUpdate) {
      try {
        const roots = win.document.querySelectorAll(".al-html-root");
        roots.forEach(root => {
          if (root === skipRoot) return;

          // Sync input fields
          const epInput = root.querySelector("#al-input-endpoint");
          const modelInput = root.querySelector("#al-input-model");
          if (epInput && epInput !== win.document.activeElement) {
            epInput.value = this.endpoint;
          }
          if (modelInput && modelInput !== win.document.activeElement) {
            modelInput.value = this.modelName;
          }

          // Test endpoint and update status
          if (this.connectionEnabled) {
            this.testEndpoint(root);
          } else {
            this.setPausedState(root);
          }
        });
      } catch (err) {
        Zotero.debug("[AcademicLens] Error updating sidebar: " + err);
      }
    }
  },

  registerPrefObservers() {
    try {
      if (typeof Zotero !== "undefined" && Zotero.Prefs && typeof Zotero.Prefs.registerObserver === "function") {
        const prefsToWatch = [
          "extensions.academic-lens.endpoint",
          "extensions.academic-lens.model",
          "extensions.academic-lens.maxTokens"
        ];
        prefsToWatch.forEach(pref => {
          const sym = Zotero.Prefs.registerObserver(pref, () => {
            Zotero.debug("[AcademicLens] Observed preference change: " + pref);
            this.updateAllSidebars();
          }, true);
          if (sym) {
            this._prefObservers.push(sym);
          }
        });
      }
    } catch (e) {
      Zotero.debug("[AcademicLens] Failed to register pref observers: " + e);
    }
  },

  unregisterPrefObservers() {
    try {
      if (typeof Zotero !== "undefined" && Zotero.Prefs && typeof Zotero.Prefs.unregisterObserver === "function") {
        this._prefObservers.forEach(sym => {
          try {
            Zotero.Prefs.unregisterObserver(sym);
          } catch (_) {}
        });
      }
    } catch (_) {}
    this._prefObservers = [];
  },

  loadSettings() {
    try {
      const ep    = Zotero.Prefs.get("extensions.academic-lens.endpoint");
      const model = Zotero.Prefs.get("extensions.academic-lens.model");
      const tok   = Zotero.Prefs.get("extensions.academic-lens.maxTokens");
      const absOnly = Zotero.Prefs.get("extensions.academic-lens.abstractOnly");
      if (ep)    this.endpoint   = ep;
      else if (!this.endpoint) this.endpoint = this.DEFAULT_ENDPOINT;
      if (model) this.modelName  = model;
      else if (!this.modelName) this.modelName = this.DEFAULT_MODEL;
      if (tok)   this.maxTokens  = parseInt(tok, 10) || this.DEFAULT_MAX_TOKENS;
      else if (!this.maxTokens) this.maxTokens = this.DEFAULT_MAX_TOKENS;
      if (typeof absOnly === "boolean") this.abstractOnly = absOnly;
    } catch (_) {}
  },

  saveSettings() {
    try {
      Zotero.Prefs.set("extensions.academic-lens.endpoint",        this.endpoint);
      Zotero.Prefs.set("extensions.academic-lens.model",           this.modelName);
      Zotero.Prefs.set("extensions.academic-lens.maxTokens",       String(this.maxTokens));
      Zotero.Prefs.set("extensions.academic-lens.abstractOnly",    Boolean(this.abstractOnly));
      Zotero.Prefs.set("extensions.academic-lens.activeIndexName", String(this.activeIndexName || ""));
      Zotero.debug("[AcademicLens] Settings saved: " + this.endpoint + " / " + this.modelName);
    } catch (_) {}
  },

  registerPreferencesPane(addonId, rootURI) {
    try {
      Zotero.PreferencePanes.register({
        pluginID: addonId,
        src:      rootURI + "content/preferences.xhtml",
        scripts:  [rootURI + "content/preferences.js"],
        id:       "academic-lens-prefpane",
        label:    "Academic Lens",
        image:    "chrome://academic-lens/content/icons/icon.png",
      });
      Zotero.debug("[AcademicLens] Preferences pane registered.");
    } catch (err) {
      Zotero.debug("[AcademicLens] Could not register prefs pane: " + err);
    }
  },

  /* Helper: cross-platform alert, prompt & confirm */
  _alert(win, msg) {
    try {
      win.alert(msg);
    } catch (_) {
      Zotero.debug("[AcademicLens] Alert: " + msg);
    }
  },

  _prompt(win, title, text, defaultValue = "") {
    try {
      if (typeof Services !== "undefined" && Services.prompt && typeof Services.prompt.prompt === "function") {
        const input = { value: String(defaultValue || "") };
        const ok = Services.prompt.prompt(win, title, text, input, null, {});
        return ok ? input.value : null;
      }
    } catch (_) {}
    try {
      if (win && typeof win.prompt === "function") {
        return win.prompt(text, defaultValue);
      }
    } catch (_) {}
    return null;
  },

  _confirm(win, title, text) {
    try {
      if (typeof Services !== "undefined" && Services.prompt && typeof Services.prompt.confirm === "function") {
        return Services.prompt.confirm(win, title, text);
      }
    } catch (_) {}
    try {
      if (win && typeof win.confirm === "function") {
        return win.confirm(text);
      }
    } catch (_) {}
    return false;
  }
};

/* ================================================================
   AcademicLensPrefs — controller invoked by preferences.xhtml
   Handles the Zotero Preferences window pane.
================================================================ */

Zotero.AcademicLensPrefs = {

  _win: null,
  _saveTimer: null,

  init(win) {
    this._win = win;
    this._populate();
    this._bindEvents();
    Zotero.debug("[AcademicLensPrefs] Prefs pane initialised.");
  },

  // ── Populate fields from live settings ──────────────────────────

  _populate() {
    const al = Zotero.AcademicLens;
    this._set("al-prefs-endpoint",     al.endpoint  || al.DEFAULT_ENDPOINT);
    this._set("al-prefs-model",        al.modelName || al.DEFAULT_MODEL);

    const tok = al.maxTokens || al.DEFAULT_MAX_TOKENS;
    this._set("al-prefs-max-tokens",     String(tok));
    this._set("al-prefs-max-tokens-num", String(tok));
    this._syncTokenDisplay(tok);

    // Validate endpoint field visually on open
    this._validateEndpoint(this._val("al-prefs-endpoint"));
  },

  // ── Event wiring ─────────────────────────────────────────────────

  _bindEvents() {
    // Endpoint live validation
    this._on("al-prefs-endpoint", "input", () => {
      this._validateEndpoint(this._val("al-prefs-endpoint"));
    });

    // Model name live non-empty check
    this._on("al-prefs-model", "input", () => {
      const val = this._val("al-prefs-model").trim();
      const el  = this._el("al-prefs-model");
      if (el) {
        el.classList.toggle("invalid", val.length === 0);
        el.classList.toggle("valid",   val.length > 0);
      }
      const st = this._el("al-prefs-model-status");
      if (st) {
        if (val.length === 0) {
          this._status(st, "error", "Model name cannot be empty.");
        } else {
          st.textContent = "";
          st.className   = "al-prefs-status";
        }
      }
    });

    // Slider ↔ number input sync for max tokens
    this._on("al-prefs-max-tokens", "input", () => {
      const v = parseInt(this._val("al-prefs-max-tokens"), 10);
      if (!isNaN(v)) {
        this._set("al-prefs-max-tokens-num", String(v));
        this._syncTokenDisplay(v);
      }
    });
    this._on("al-prefs-max-tokens-num", "input", () => {
      const raw = parseInt(this._val("al-prefs-max-tokens-num"), 10);
      const v   = Math.min(8000, Math.max(100, raw || 100));
      this._set("al-prefs-max-tokens", String(v));
      this._syncTokenDisplay(v);
      const st = this._el("al-prefs-tokens-status");
      if (st) {
        if (isNaN(raw) || raw < 100) {
          this._status(st, "warn", "Minimum is 100 tokens.");
        } else if (raw > 8000) {
          this._status(st, "warn", "Maximum is 8000 tokens.");
        } else {
          st.textContent = ""; st.className = "al-prefs-status";
        }
      }
    });

    // Buttons
    this._on("al-prefs-test-btn",     "click", () => this._testEndpoint());
    this._on("al-prefs-fetch-models", "click", () => this._fetchModels());
    this._on("al-prefs-save",         "click", () => this._save());
    this._on("al-prefs-reset",        "click", () => this._reset());
  },

  _syncTokenDisplay(v) {
    const disp = this._el("al-prefs-tokens-display");
    if (disp) disp.textContent = String(v);
  },

  // ── Endpoint validation ──────────────────────────────────────────

  _validateEndpoint(val) {
    const trimmed = (val || "").trim();
    const ok      = /^https?:\/\/.+/.test(trimmed);
    const el      = this._el("al-prefs-endpoint");
    const st      = this._el("al-prefs-endpoint-status");
    if (el) {
      el.classList.toggle("valid",   ok);
      el.classList.toggle("invalid", trimmed.length > 0 && !ok);
    }
    if (st && trimmed.length > 0 && !ok) {
      this._status(st, "warn", "URL must start with http:// or https://");
    } else if (st && ok) {
      if (st.className.includes("warn") || st.className.includes("error")) {
        st.textContent = ""; st.className = "al-prefs-status";
      }
    }
    return ok || trimmed.length === 0;
  },

  // ── Test endpoint connectivity ────────────────────────────────────

  async _testEndpoint() {
    const ep      = this._val("al-prefs-endpoint").replace(/\/+$/, "");
    const statusEl = this._el("al-prefs-endpoint-status");
    const testBtn  = this._el("al-prefs-test-btn");

    if (!ep || !/^https?:\/\/.+/.test(ep)) {
      this._status(statusEl, "error", "Please enter a valid URL first.");
      return;
    }

    if (testBtn) { testBtn.textContent = "…"; testBtn.disabled = true; }
    this._status(statusEl, "info", "Connecting…");

    try {
      const fetchFn = (typeof fetch !== "undefined" ? fetch : (root.ownerDocument?.defaultView?.fetch || win?.fetch || Zotero.getMainWindow()?.fetch));
      const r = await fetchFn(ep + "/v1/models", { method: "GET" });
      if (r.ok) {
        const json  = await r.json();
        const count = (json && json.data) ? json.data.length : 0;
        this._status(statusEl, "success",
          `✓ Connected — ${count} model${count !== 1 ? "s" : ""} available`);
      } else {
        throw new Error("HTTP " + r.status);
      }
    } catch (e) {
      this._status(statusEl, "error", "✗ Unreachable: " + e.message);
    } finally {
      if (testBtn) { testBtn.textContent = "Test"; testBtn.disabled = false; }
    }
  },

  // ── Fetch model list from endpoint ────────────────────────────────

  async _fetchModels() {
    const ep     = this._val("al-prefs-endpoint").replace(/\/+$/, "");
    const listEl = this._el("al-prefs-model-list");
    const fetchBtn = this._el("al-prefs-fetch-models");

    if (!ep || !/^https?:\/\/.+/.test(ep)) {
      if (listEl) {
        listEl.innerHTML = "";
        const err = this._win.document.createElement("div");
        err.className = "al-prefs-status error";
        err.textContent = "Please enter and save a valid endpoint URL first.";
        listEl.appendChild(err);
      }
      return;
    }

    if (fetchBtn) { fetchBtn.textContent = "…"; fetchBtn.disabled = true; }
    if (listEl) {
      listEl.innerHTML = "";
      const loading = this._win.document.createElement("div");
      loading.className   = "al-prefs-status info";
      loading.textContent = "Fetching models…";
      listEl.appendChild(loading);
    }

    try {
      const r    = await fetch(ep + "/v1/models", { method: "GET" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const json   = await r.json();
      const models = ((json && json.data) || []).map(m => m.id).filter(Boolean);

      listEl.innerHTML = "";
      if (models.length === 0) {
        const empty = this._win.document.createElement("div");
        empty.className   = "al-prefs-status warn";
        empty.textContent = "⚠ No models returned by the endpoint.";
        listEl.appendChild(empty);
        return;
      }

      const currentModel = this._val("al-prefs-model");
      models.forEach(id => {
        const item = this._win.document.createElement("div");
        item.className = "al-prefs-model-item" + (id === currentModel ? " selected" : "");
        item.innerHTML = `<span class="al-prefs-model-dot"></span><span>${id}</span>`;
        item.addEventListener("click", () => {
          listEl.querySelectorAll(".al-prefs-model-item").forEach(i => {
            i.classList.remove("selected");
          });
          item.classList.add("selected");
          this._set("al-prefs-model", id);
          // Also clear model status
          const mst = this._el("al-prefs-model-status");
          if (mst) { mst.textContent = ""; mst.className = "al-prefs-status"; }
          const mel = this._el("al-prefs-model");
          if (mel) { mel.classList.remove("invalid"); mel.classList.add("valid"); }
        });
        listEl.appendChild(item);
      });
    } catch (e) {
      listEl.innerHTML = "";
      const err = this._win.document.createElement("div");
      err.className   = "al-prefs-status error";
      err.textContent = "✗ Could not fetch models: " + e.message;
      listEl.appendChild(err);
    } finally {
      if (fetchBtn) { fetchBtn.textContent = "↻ Fetch from endpoint"; fetchBtn.disabled = false; }
    }
  },

  // ── Save settings ────────────────────────────────────────────────

  _save() {
    const al         = Zotero.AcademicLens;
    const saveStatus = this._el("al-prefs-save-status");

    const newEp    = this._val("al-prefs-endpoint").trim();
    const newModel = this._val("al-prefs-model").trim();
    const rawTok   = parseInt(this._val("al-prefs-max-tokens-num") || this._val("al-prefs-max-tokens"), 10);
    const newTok   = Math.min(8000, Math.max(100, isNaN(rawTok) ? 800 : rawTok));

    // Validate
    if (!newEp || !/^https?:\/\/.+/.test(newEp)) {
      this._status(saveStatus, "error", "⚠ Endpoint URL is invalid (must start with http:// or https://).");
      return;
    }
    if (!newModel) {
      this._status(saveStatus, "error", "⚠ Model name cannot be empty.");
      return;
    }

    al.endpoint  = newEp;
    al.modelName = newModel;
    al.maxTokens = newTok;
    al.saveSettings();

    // Sync back to any open sidebar inputs
    for (const [win] of al.windows) {
      try {
        const epEl  = win.document.getElementById("al-input-endpoint");
        const mdEl  = win.document.getElementById("al-input-model");
        if (epEl) epEl.value = newEp;
        if (mdEl) mdEl.value = newModel;
      } catch (_) {}
    }

    // Show success, auto-clear after 3 s
    this._status(saveStatus, "success", "✓ Settings saved!");
    if (this._saveTimer) this._win.clearTimeout(this._saveTimer);
    this._saveTimer = this._win.setTimeout(() => {
      const el = this._el("al-prefs-save-status");
      if (el) { el.textContent = ""; el.className = "al-prefs-status"; }
      this._saveTimer = null;
    }, 3000);
  },

  // ── Reset to defaults ────────────────────────────────────────────

  _reset() {
    const al = Zotero.AcademicLens;
    this._set("al-prefs-endpoint",     al.DEFAULT_ENDPOINT);
    this._set("al-prefs-model",        al.DEFAULT_MODEL);
    this._set("al-prefs-max-tokens",   String(al.DEFAULT_MAX_TOKENS));
    this._set("al-prefs-max-tokens-num", String(al.DEFAULT_MAX_TOKENS));
    this._syncTokenDisplay(al.DEFAULT_MAX_TOKENS);

    // Clear validation states
    ["al-prefs-endpoint","al-prefs-model"].forEach(id => {
      const el = this._el(id);
      if (el) { el.classList.remove("valid","invalid"); }
    });
    ["al-prefs-endpoint-status","al-prefs-model-status","al-prefs-tokens-status"].forEach(id => {
      const el = this._el(id);
      if (el) { el.textContent = ""; el.className = "al-prefs-status"; }
    });

    const saveStatus = this._el("al-prefs-save-status");
    this._status(saveStatus, "info", "Fields reset to defaults — click Save to apply.");
  },

  // ── Helpers ──────────────────────────────────────────────────────

  _el(id)     { return this._win && this._win.document.getElementById(id); },
  _val(id)    { const el = this._el(id); return el ? el.value : ""; },
  _set(id, v) { const el = this._el(id); if (el) el.value = v; },
  _on(id, ev, fn) { const el = this._el(id); if (el) el.addEventListener(ev, fn); },

  _status(el, cls, msg) {
    if (!el) return;
    el.className   = "al-prefs-status " + cls;
    el.textContent = msg;
  },
};

