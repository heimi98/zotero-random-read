import { config } from "../../package.json";
import {
  createCollectionReferenceKey,
  type AllowedCollection,
} from "./allowed-collections";
import { openCollectionPickerDialog } from "./collection-picker-dialog";
import { clearHistoryStore } from "./history-store";
import { getString } from "../utils/locale";
import { getOcrKey, saveOcrKey } from "./ocr/credentials";
import { getOcrModel, getOcrModels, getOcrProvider } from "./ocr/models";
import { attachButtonClickListener } from "./preference-events";
import {
  normalizeDefaultPdfZoomMode,
  normalizeDefaultPdfZoomPercent,
} from "./preferences-data";
import { filterMissingAllowedCollections } from "./selectable-collections";
import {
  getAllowedCollections,
  getDefaultPdfZoomMode,
  getDefaultPdfZoomPercent,
  setAllowedCollections,
  setDefaultPdfZoomMode,
  setDefaultPdfZoomPercent,
  setPref,
} from "../utils/prefs";

export async function registerPrefsScripts(window: Window) {
  addon.data.prefs = {
    window,
  };
  bindPrefEvents(window);
  await renderPrefsUI(window);
}

export function formatSelectedCollectionLabel(collection: AllowedCollection) {
  return collection.nameSnapshot;
}

async function renderPrefsUI(window: Window) {
  const doc = window.document;
  syncDefaultPdfZoomControls(doc);

  const list = getCollectionsList(doc);
  if (!list) {
    return;
  }

  const { validCollections, missingCollections } =
    filterMissingAllowedCollections(getAllowedCollections());

  list.replaceChildren();
  const rows = [
    ...validCollections.map((collection) => ({
      collection,
      missing: false,
      status: getString("prefs-collection-active"),
    })),
    ...missingCollections.map((collection) => ({
      collection,
      missing: true,
      status: getString("prefs-collection-missing"),
    })),
  ];

  for (const row of rows) {
    list.appendChild(
      createCollectionRow(doc, row.collection, row.status, row.missing),
    );
  }
}

function bindPrefEvents(window: Window) {
  const doc = window.document;
  bindToolboxTabs(doc);

  const addButton = doc.querySelector(
    `#zotero-prefpane-${config.addonRef}-add-collection`,
  ) as HTMLButtonElement | null;
  if (addButton) {
    attachButtonClickListener(
      addButton,
      () => void handleAddCollection(window),
    );
  }

  const clearHistoryButton = doc.querySelector(
    `#zotero-prefpane-${config.addonRef}-clear-history`,
  ) as HTMLButtonElement | null;
  if (clearHistoryButton) {
    attachButtonClickListener(
      clearHistoryButton,
      () => void handleClearHistory(window),
    );
  }

  for (const radio of getDefaultPdfZoomModeInputs(doc)) {
    radio.addEventListener("change", () => {
      if (!radio.checked) {
        return;
      }
      setDefaultPdfZoomMode(normalizeDefaultPdfZoomMode(radio.value));
      syncDefaultPdfZoomControls(doc);
    });
  }

  const percentInput = getDefaultPdfZoomPercentInput(doc);
  if (percentInput) {
    const commitPercent = (raw: string, fallbackToStored: boolean) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        if (fallbackToStored) {
          syncDefaultPdfZoomControls(doc);
        }
        return;
      }

      const percent = normalizeDefaultPdfZoomPercent(trimmed);
      setDefaultPdfZoomPercent(percent);
      percentInput.value = String(percent);
    };

    percentInput.addEventListener("input", () => {
      commitPercent(percentInput.value, false);
    });
    percentInput.addEventListener("change", () => {
      commitPercent(percentInput.value, true);
    });
    percentInput.addEventListener("blur", () => {
      commitPercent(percentInput.value, true);
    });
  }
}

function bindToolboxTabs(doc: Document) {
  const prefix = `zotero-prefpane-${config.addonRef}-`;
  const root = doc.getElementById(prefix + "preferences-root");
  if (!root) return;
  const tabs = Array.from(
    root.querySelectorAll('[role="tab"]'),
  ) as HTMLButtonElement[];
  const modelSelect = doc.getElementById(
    prefix + "ocr-model",
  ) as HTMLSelectElement;
  const serviceSelect = doc.getElementById(
    prefix + "ocr-provider",
  ) as HTMLSelectElement;
  const initializeKey = bindOcrKey(doc, prefix);
  function refreshModels() {
    const provider = getOcrProvider();
    serviceSelect.value = provider;
    modelSelect.replaceChildren();
    for (const model of getOcrModels(provider)) {
      const option = doc.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "option",
      ) as HTMLOptionElement;
      option.value = model.id;
      option.textContent = model.name + " " + getString(model.description);
      modelSelect.append(option);
    }
    modelSelect.value = getOcrModel(provider).id;
  }
  refreshModels();
  serviceSelect.addEventListener("change", () => {
    setPref("ocrProvider", serviceSelect.value);
    refreshModels();
    void initializeKey();
  });
  modelSelect.addEventListener("change", () => {
    setPref(
      getOcrProvider() === "studio" ? "ocrStudioModel" : "ocrModel",
      modelSelect.value,
    );
  });
  const activate = (selected: HTMLButtonElement) => {
    for (const tab of tabs) {
      const active = tab === selected;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      const panel = doc.getElementById(tab.getAttribute("aria-controls")!);
      panel?.toggleAttribute("hidden", !active);
    }
    if (selected.getAttribute("aria-controls") === prefix + "ocr-card")
      void initializeKey();
  };
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => activate(tab));
    tab.addEventListener("keydown", (event) => {
      const keys: Record<string, number> = {
        ArrowLeft: index - 1,
        ArrowRight: index + 1,
        Home: 0,
        End: tabs.length - 1,
      };
      const next = keys[(event as KeyboardEvent).key];
      if (next === undefined) return;
      event.preventDefault();
      const target = tabs[(next + tabs.length) % tabs.length];
      activate(target);
      target.focus();
    });
  });
}

function bindOcrKey(doc: Document, prefix: string) {
  const input = doc.getElementById(prefix + "ocr-key") as HTMLInputElement;
  const status = doc.getElementById(prefix + "ocr-status")!;
  const mask = "••••••••••••";
  let draft = "";
  let provider = getOcrProvider();
  let initialized = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = Promise.resolve();
  let revision = 0;

  function showStored(stored: boolean, editing = false) {
    if (!editing) {
      input.value = stored ? mask : "";
      draft = "";
    }
    status.textContent = getString(stored ? "ocr-key-stored" : "ocr-key-empty");
  }

  function commit() {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    const value = draft.trim();
    const target = provider;
    const current = revision;
    pending = pending.then(async () => {
      try {
        await saveOcrKey(target, value);
        if (revision === current)
          showStored(Boolean(value), doc.activeElement === input);
      } catch {
        if (revision === current)
          status.textContent = getString("ocr-key-error");
      }
    });
  }

  input.addEventListener("focus", () => {
    if (!draft && input.value === mask) input.select();
  });
  input.addEventListener("beforeinput", () => {
    if (!draft && input.value === mask) input.select();
  });
  input.addEventListener("input", () => {
    // The native reveal control can only expose bullets. Restore the unchanged
    // parts from the draft, including edits in the middle of a pasted key.
    const cursor = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, cursor);
    const after = input.value.slice(cursor);
    const prefixLength = before.match(/^•*/u)![0].length;
    const suffixLength = after.match(/•*$/u)![0].length;
    draft =
      draft.slice(0, prefixLength) +
      before.slice(prefixLength) +
      after.slice(0, after.length - suffixLength) +
      draft.slice(draft.length - suffixLength);
    input.value = "•".repeat(draft.length);
    input.setSelectionRange(cursor, cursor);
    revision++;
    clearTimeout(timer);
    status.textContent = getString("ocr-key-saving");
    timer = setTimeout(commit, 600);
  });
  input.addEventListener("blur", () => {
    commit();
    const current = revision;
    void pending.then(() => {
      if (
        current === revision &&
        status.textContent === getString("ocr-key-stored")
      )
        showStored(true);
    });
  });
  doc.defaultView?.addEventListener("pagehide", commit);
  return async () => {
    const next = getOcrProvider();
    if (initialized && provider === next) return;
    commit();
    provider = next;
    initialized = true;
    const current = ++revision;
    draft = "";
    input.value = "";
    status.textContent = "";
    doc.getElementById(prefix + "ocr-key-label")!.textContent = getString(
      provider === "studio" ? "ocr-studio-label" : "ocr-qianfan-label",
    );
    try {
      await pending;
      const stored = await getOcrKey(next);
      if (revision === current) showStored(Boolean(stored));
    } catch {
      if (revision !== current) return;
      initialized = false;
      status.textContent = getString("ocr-key-error");
    }
  };
}

async function handleAddCollection(window: Window) {
  try {
    const current = getAllowedCollections();
    const { sections } = filterMissingAllowedCollections(current);
    if (!sections.some((section) => section.roots.length > 0)) {
      Services.prompt.alert(
        window as unknown as mozIDOMWindowProxy,
        getString("picker-title"),
        getString("picker-no-collections"),
      );
      return;
    }

    const selectedCollections = await openCollectionPickerDialog(
      window,
      sections,
      current,
    );
    if (!selectedCollections) {
      return;
    }
    setAllowedCollections(selectedCollections);
    await renderPrefsUI(window);
  } catch (error) {
    Zotero.logError(error instanceof Error ? error : new Error(String(error)));
    Services.prompt.alert(
      window as unknown as mozIDOMWindowProxy,
      getString("picker-title"),
      getString("message-open-failed"),
    );
  }
}

async function handleClearHistory(window: Window) {
  const confirmed = Services.prompt.confirm(
    window as unknown as mozIDOMWindowProxy,
    getString("history-clear-title"),
    getString("history-clear-confirm"),
  );
  if (!confirmed) {
    return;
  }

  await clearHistoryStore();
  new ztoolkit.ProgressWindow(getString("prefs-title"), {
    closeOnClick: true,
    closeTime: 5000,
  })
    .createLine({
      text: getString("history-clear-done"),
      type: "default",
      progress: 100,
    })
    .show();
}

function createCollectionRow(
  doc: Document,
  collection: AllowedCollection,
  status: string,
  missing: boolean,
) {
  const row = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
  row.className = `random-read-collection-row${missing ? " is-missing" : ""}`;

  const label = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
  label.className = "random-read-collection-label";
  label.textContent = formatSelectedCollectionLabel(collection);

  const statusNode = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
  statusNode.className = "random-read-collection-status";
  statusNode.textContent = status;

  const removeButton = doc.createElementNS(
    "http://www.w3.org/1999/xhtml",
    "button",
  ) as HTMLButtonElement;
  removeButton.type = "button";
  removeButton.className = "random-read-pref-action";
  removeButton.textContent = getString("prefs-remove-button");
  removeButton.addEventListener("click", () => {
    const remaining = getAllowedCollections().filter((current) => {
      return (
        createCollectionReferenceKey(current) !==
        createCollectionReferenceKey(collection)
      );
    });
    setAllowedCollections(remaining);
    if (doc.defaultView) {
      void renderPrefsUI(doc.defaultView);
    }
  });

  row.append(label, statusNode, removeButton);
  return row;
}

function getCollectionsList(doc: Document) {
  return doc.querySelector(
    `#zotero-prefpane-${config.addonRef}-collections-list`,
  ) as HTMLDivElement | null;
}

function syncDefaultPdfZoomControls(doc: Document) {
  const mode = getDefaultPdfZoomMode();
  const percent = getDefaultPdfZoomPercent();

  for (const radio of getDefaultPdfZoomModeInputs(doc)) {
    radio.checked = radio.value === mode;
  }

  const percentInput = getDefaultPdfZoomPercentInput(doc);
  if (percentInput) {
    percentInput.value = String(percent);
    percentInput.disabled = mode !== "custom";
  }
}

function getDefaultPdfZoomModeInputs(doc: Document) {
  return doc.querySelectorAll(
    `input[name="zotero-prefpane-${config.addonRef}-default-pdf-zoom-mode"]`,
  ) as NodeListOf<HTMLInputElement>;
}

function getDefaultPdfZoomPercentInput(doc: Document) {
  return doc.querySelector(
    `#zotero-prefpane-${config.addonRef}-default-pdf-zoom-percent`,
  ) as HTMLInputElement | null;
}
