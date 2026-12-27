import { config } from "../../../package.json";
import { getString } from "../../utils/locale";
import { getOcrKey } from "./credentials";
import { preparePdf, type PdfWindow } from "./pdf";
import { getOcrModel, getOcrProvider } from "./models";
import { parsePageRange } from "./page-range";
import { OcrServiceError } from "./qianfan";
import type { FluentMessageId } from "../../../typings/i10n";

type Reader = _ZoteroTypes.ReaderInstance;
type ToolbarEvent = _ZoteroTypes.Reader.EventParams<"renderToolbar">;
const toolbarId = config.addonRef + "-ocr";
const jobs = new Map<number, { controller: AbortController; label: string }>();

function updateButtons(itemID: number, label?: string) {
  for (const reader of Zotero.Reader._readers) {
    if (reader.itemID !== itemID) continue;
    const button = reader._iframeWindow?.document.getElementById(toolbarId);
    if (!button) continue;
    button.textContent = label || "OCR ▾";
    button.setAttribute("title", label ? getString("ocr-cancel") : "OCR");
  }
}

function renderToolbar({ reader, doc, append }: ToolbarEvent) {
  if (reader.type !== "pdf" || !reader.itemID) return;
  const itemID = reader.itemID;
  const container = doc.createElement("div");
  container.style.position = "relative";
  const button = doc.createElement("button");
  button.id = toolbarId;
  button.type = "button";
  button.className = "toolbar-button";
  button.style.width = "auto";
  button.style.padding = "0 6px";
  button.style.whiteSpace = "nowrap";
  button.setAttribute("data-tabstop", "1");
  button.setAttribute("aria-haspopup", "true");
  button.textContent = jobs.get(itemID)?.label || "OCR ▾";
  button.title = jobs.has(itemID) ? getString("ocr-cancel") : "OCR";

  const menu = doc.createElement("div");
  menu.hidden = true;
  menu.style.cssText =
    "position:absolute;top:100%;right:0;z-index:1000;background:Canvas;color:CanvasText;border:1px solid GrayText;border-radius:6px;padding:4px;box-shadow:0 4px 15px #0002;min-width:max-content";
  const toggle = (open: boolean) => {
    menu.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    if (open) menu.querySelector("button")?.focus();
  };
  button.addEventListener("click", () => {
    const job = jobs.get(itemID);
    if (job) {
      job.controller.abort();
      return;
    }
    toggle(Boolean(menu.hidden));
  });
  container.addEventListener("focusout", (event: FocusEvent) => {
    if (!container.contains(event.relatedTarget as Node | null)) toggle(false);
  });
  container.addEventListener("keydown", (event) => {
    if ((event as KeyboardEvent).key === "Escape") {
      event.stopPropagation();
      toggle(false);
      button.focus();
    }
  });
  for (const redo of [false, true]) {
    const option = doc.createElement("button");
    option.type = "button";
    option.textContent = getString(redo ? "ocr-redo" : "ocr-run");
    option.style.cssText =
      "display:block;padding:8px 12px;cursor:pointer;width:100%;text-align:start;color:inherit;background:transparent;border:0";
    option.addEventListener(
      "mouseenter",
      () =>
        (option.style.background =
          "color-mix(in srgb, CanvasText 10%, Canvas)"),
    );
    option.addEventListener(
      "mouseleave",
      () => (option.style.background = "transparent"),
    );
    option.addEventListener("click", () => {
      toggle(false);
      button.focus();
      void runOcr(reader, itemID, redo);
    });
    menu.append(option);
  }
  container.append(button, menu);
  append(container);
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  const local = new Uint8Array(b);
  return a.every((value, index) => value === local[index]);
}

async function runOcr(reader: Reader, itemID: number, redo: boolean) {
  if (jobs.has(itemID)) return;
  const window = reader._window ?? Zotero.getMainWindow();
  const parent = window as unknown as mozIDOMWindowProxy;
  const alert = (message: string) =>
    Services.prompt.alert(parent, "OCR", message);
  const Controller = ztoolkit.getGlobal("AbortController");
  const job = { controller: new Controller(), label: getString("ocr-check") };
  const signal = job.controller.signal;
  jobs.set(itemID, job);
  const progress = (label: string) => {
    job.label = label;
    updateButtons(itemID, label);
  };
  let committed = false;
  let stage: FluentMessageId = "ocr-read";
  try {
    progress(job.label);
    const item = await Zotero.Items.getAsync(itemID);
    const path = await item.getFilePathAsync();
    const view = reader._internalReader._primaryView as unknown as {
      _iframeWindow: PdfWindow;
      initializedPromise: Promise<void>;
    };
    await view.initializedPromise;
    const win = view?._iframeWindow;
    const library = Zotero.Libraries.get(item.libraryID);
    if (
      !path ||
      !win?.pdfjsLib ||
      !item.isEditable() ||
      (!item.isLinkedFileAttachment() && (!library || !library.filesEditable))
    ) {
      return alert(getString("ocr-unavailable"));
    }
    const original = new Uint8Array(await IOUtils.read(path));
    if (
      !sameBytes(original, await win.PDFViewerApplication.pdfDocument.getData())
    ) {
      return alert(getString("ocr-changed"));
    }
    const pageCount = Components.utils.waiveXrays(
      win.PDFViewerApplication.pdfDocument,
    ).numPages;
    const input = { value: "" };
    const prompt = getString("ocr-range", { args: { count: pageCount } });
    let selected;
    do {
      const accepted = Services.prompt.prompt(
        parent,
        getString(redo ? "ocr-redo" : "ocr-run"),
        prompt,
        input,
        "",
        { value: false },
      );
      if (!accepted) return;
      selected = parsePageRange(input.value, pageCount);
      if (selected === null)
        alert(getString("ocr-range-invalid", { args: { count: pageCount } }));
    } while (selected === null);
    const pdf = await preparePdf(win, original, redo, signal, selected);
    const skipped = pdf.plan.skipped.length
      ? "\n" +
        getString("ocr-skipped", {
          args: { pages: pdf.plan.skipped.join(", ") },
        })
      : "";
    const total = pdf.plan.pages.length;
    if (!total) return alert(getString("ocr-none") + skipped);
    stage = "ocr-key-error";
    const provider = getOcrProvider();
    const key = await getOcrKey(provider);
    if (!key) return alert(getString("ocr-no-key"));
    const model = getOcrModel(provider);
    const confirm =
      getString("ocr-confirm", {
        args: {
          count: total,
          service: getString(
            provider === "studio" ? "ocr-studio" : "ocr-qianfan",
          ),
        },
      }) + skipped;
    if (!Services.prompt.confirm(parent, "OCR", confirm)) return;
    const request = Zotero.getMainWindow().fetch.bind(Zotero.getMainWindow());
    stage = "ocr-render";
    const showProgress = (current: number) =>
      progress(getString("ocr-progress", { args: { current, total } }));
    showProgress(0);
    const result = await pdf.recognize(
      (image, scan, pageSignal) =>
        model.recognize(request, key, image, pageSignal, model.id, scan),
      showProgress,
    );
    const blank = result.blank.length
      ? "\n" +
        getString("ocr-blank", { args: { pages: result.blank.join(", ") } })
      : "";
    const invalidCoordinates = result.invalidCoordinates.length
      ? "\n" +
        getString("ocr-skipped-coordinates", {
          args: { pages: result.invalidCoordinates.join(", ") },
        })
      : "";
    const partial = result.partial.length
      ? "\n" +
        getString("ocr-partial", { args: { pages: result.partial.join(", ") } })
      : "";
    const report = skipped + blank + invalidCoordinates + partial;
    if (!result.count) return alert(getString("ocr-no-result") + report);
    stage = "ocr-verify";
    progress(getString("ocr-verify"));
    const output = await pdf.save();
    if (
      path !== (await item.getFilePathAsync()) ||
      !sameBytes(original, await IOUtils.read(path))
    ) {
      return alert(getString("ocr-changed"));
    }
    signal.throwIfAborted();
    stage = "ocr-write";
    const tmpPath = path + "." + Zotero.Utilities.randomString() + ".tmp";
    try {
      await IOUtils.write(path, output, { tmpPath, flush: true });
      committed = true;
    } finally {
      await IOUtils.remove(tmpPath, { ignoreAbsent: true });
    }
    for (const open of Zotero.Reader._readers) {
      if (open.itemID === itemID) await open.reload({ rotatedPageIndexes: [] });
    }
    await Zotero.Fulltext.indexItems([itemID], { complete: true });
    alert(getString("ocr-done", { args: { count: result.count } }) + report);
  } catch (error) {
    if (!addon.data.alive) return;
    if (committed) return alert(getString("ocr-refresh"));
    if (signal.aborted) return alert(getString("ocr-cancelled"));
    const details = [getString("ocr-failed")];
    if (error instanceof OcrServiceError) {
      details.push(getString("ocr-page", { args: { page: error.pageNumber } }));
      details.push(getString(error.stage), getString(error.reason));
      if (error.code) details.push(error.code);
    } else {
      details.push(getString(stage));
      if (error instanceof Error && error.message === "Signed PDF")
        details.push(getString("ocr-signed"));
      if (error instanceof Error && error.name === "EncryptedPDFError")
        details.push(getString("ocr-encrypted"));
    }
    alert(details.join("\n"));
  } finally {
    jobs.delete(itemID);
    updateButtons(itemID);
  }
}

export function installOcr() {
  Zotero.Reader.registerEventListener(
    "renderToolbar",
    renderToolbar,
    config.addonID,
  );
}

export function uninstallOcr() {
  Zotero.Reader.unregisterEventListener("renderToolbar", renderToolbar);
  for (const job of jobs.values()) job.controller.abort();
  for (const reader of Zotero.Reader._readers) {
    reader._iframeWindow?.document
      .getElementById(toolbarId)
      ?.parentElement?.remove();
  }
}
