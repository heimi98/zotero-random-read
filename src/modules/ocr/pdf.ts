import { PDFDocument, PDFName } from "pdf-lib";
import { inspectContent } from "./content";
import { addLayer, type Matrix } from "./layer";
import { OcrServiceError, type ParsedPage } from "./qianfan";
import type { Scan } from "./coordinates";

interface Viewport {
  width: number;
  height: number;
  transform: Matrix;
}

interface Page {
  getTextContent(): Promise<{ items: { str?: string }[] }>;
  getViewport(options: { scale: number }): Viewport;
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>;
  render(options: {
    viewport: Viewport;
    canvasContext: CanvasRenderingContext2D;
    annotationMode: number;
  }): { promise: Promise<void>; cancel(): void };
  cleanup(): void;
}

interface Pdf {
  numPages: number;
  getPage(index: number): Promise<Page>;
}

interface PdfJs {
  getDocument(options: { data: Uint8Array; isEvalSupported: boolean }): {
    promise: Promise<Pdf>;
    destroy(): Promise<void>;
  };
  OPS: Record<string, number>;
}

export interface PdfWindow extends Window {
  pdfjsLib: PdfJs;
  PDFViewerApplicationOptions: { get(name: string): string };
  PDFViewerApplication: {
    pdfDocument: { numPages: number; getData(): Promise<Uint8Array> };
  };
}

async function withPdf<T>(
  win: PdfWindow,
  data: Uint8Array,
  run: (pdf: Pdf) => Promise<T>,
) {
  // PDF.js transfers the input buffer to its worker. Keep the original for writing.
  // A separate PDF.js document does not inherit the viewer's decoder paths.
  // CCITT and JBIG2 scans need the bundled jbig2.wasm even for monochrome pages.
  const options = win.PDFViewerApplicationOptions;
  const loading = win.pdfjsLib.getDocument(
    Components.utils.cloneInto(
      {
        data,
        isEvalSupported: false,
        wasmUrl: options.get("wasmUrl"),
        cMapUrl: options.get("cMapUrl"),
        standardFontDataUrl: options.get("standardFontDataUrl"),
        stopAtErrors: true,
      },
      win,
    ),
  );
  try {
    // PDF.js exposes page counts and viewport geometry through prototype getters.
    // Gecko's Xray wrappers hide those getters outside the built-in reader frame.
    return await run(Components.utils.waiveXrays(await loading.promise));
  } finally {
    await loading.destroy();
  }
}

function multiply(
  [a, b, c, d, e, f]: Matrix,
  [g, h, i, j, k, l]: Matrix,
): Matrix {
  return [
    a * g + c * h,
    b * g + d * h,
    a * i + c * j,
    b * i + d * j,
    a * k + c * l + e,
    b * k + d * l + f,
  ];
}

function getViewport(page: Page, win: PdfWindow, scale = 1) {
  return page.getViewport(Components.utils.cloneInto({ scale }, win));
}

// A small illustration in a born-digital article is insufficient evidence
// that its text can be discarded. Also check text inside nested form objects.
async function inspectImages(page: Page, win: PdfWindow) {
  const ops = win.pdfjsLib.OPS;
  const { fnArray, argsArray } = await page.getOperatorList();
  const viewport = getViewport(page, win);
  let matrix = viewport.transform;
  const stack: Matrix[] = [];
  let coverage = 0;
  let formDepth = 0;
  let formText = false;
  let hasTextOps = false;
  for (let i = 0; i < fnArray.length; i++) {
    const op = fnArray[i];
    const args = argsArray[i];
    if (op === ops.save || op === ops.paintFormXObjectBegin) stack.push(matrix);
    if (op === ops.paintFormXObjectBegin) {
      formDepth++;
      if (args[0]) matrix = multiply(matrix, args[0] as Matrix);
    }
    if (op === ops.transform) matrix = multiply(matrix, args as Matrix);
    if (op === ops.restore || op === ops.paintFormXObjectEnd)
      matrix = stack.pop() ?? viewport.transform;
    if (op === ops.paintFormXObjectEnd) formDepth--;
    if (op === ops.showText || op === ops.showSpacedText) {
      hasTextOps = true;
      if (formDepth) formText = true;
    }
    if (op === ops.paintImageXObject || op === ops.paintInlineImageXObject) {
      const [a, b, c, d] = matrix;
      coverage += Math.abs(a * d - b * c) / (viewport.width * viewport.height);
    }
  }
  return { coverage, formText, hasTextOps };
}

export interface OcrPlan {
  pages: number[];
  skipped: number[];
}

export async function preparePdf(
  win: PdfWindow,
  bytes: Uint8Array,
  redo: boolean,
  signal: AbortSignal,
  selected?: number[],
) {
  const document = await PDFDocument.load(bytes, {
    updateMetadata: false,
    throwOnInvalidObject: true,
  });
  if (document.catalog.has(PDFName.of("Perms"))) throw new Error("Signed PDF");
  const pages = document.getPages();
  const plan: OcrPlan = { pages: [], skipped: [] };
  const oldLayers = new Map<number, ReturnType<typeof inspectContent>>();
  const viewports = new Map<number, Viewport>();
  const results = new Map<number, ParsedPage>();
  await withPdf(win, bytes, async (pdf) => {
    if (pdf.numPages !== pages.length)
      throw new Error(
        `PDF page count mismatch: ${pdf.numPages} / ${pages.length}`,
      );
    for (const number of selected ?? pages.map((_, index) => index + 1)) {
      signal.throwIfAborted();
      const index = number - 1;
      const page: Page = Components.utils.waiveXrays(await pdf.getPage(number));
      const text = await page.getTextContent();
      const hasText = text.items.some((item) => item.str?.trim());
      if (!redo && hasText) continue;
      try {
        const { coverage, formText, hasTextOps } = await inspectImages(
          page,
          win,
        );
        if (coverage === 0 || (hasText && coverage < 0.65)) continue;
        const content =
          hasText || hasTextOps ? inspectContent(pages[index]) : undefined;
        if (formText || content?.visible || (hasText && !content?.invisible)) {
          plan.skipped.push(number);
          continue;
        }
        if (content?.invisible) {
          if (!redo) continue;
          if (coverage < 0.65) {
            plan.skipped.push(number);
            continue;
          }
          oldLayers.set(number, content);
        }
        plan.pages.push(number);
        viewports.set(number, getViewport(page, win));
      } catch {
        plan.skipped.push(number);
      } finally {
        page.cleanup();
      }
    }
  });

  return {
    plan,
    async recognize(
      recognizer: (
        image: string,
        scan: Scan,
        signal: AbortSignal,
      ) => Promise<ParsedPage>,
      progress: (completed: number) => void,
    ) {
      const blank: number[] = [];
      const invalidCoordinates: number[] = [];
      const partial: number[] = [];
      const recognized = new Map<number, ParsedPage | null>();
      await withPdf(win, bytes, async (pdf) => {
        const Controller = ztoolkit.getGlobal("AbortController");
        const pending = new Controller();
        const cancel = () => pending.abort();
        signal.throwIfAborted();
        signal.addEventListener("abort", cancel);
        let next = 0;
        let completed = 0;
        const worker = async () => {
          while (next < plan.pages.length) {
            pending.signal.throwIfAborted();
            const number = plan.pages[next++];
            try {
              const page: Page = Components.utils.waiveXrays(
                await pdf.getPage(number),
              );
              pending.signal.throwIfAborted();
              const image = await renderPage(win, page, pending.signal);
              if (image) {
                const result = await recognizer(
                  image.data,
                  image.scan,
                  pending.signal,
                );
                recognized.set(number, result);
              }
            } catch (error) {
              if (!(error instanceof OcrServiceError)) throw error;
              if (error.reason !== "ocr-coordinates") {
                error.pageNumber = number;
                throw error;
              }
              recognized.set(number, null);
            }
            progress(++completed);
          }
        };
        // Bound concurrent image buffers and cloud jobs. Drain both workers
        // before destroying the shared PDF.js document on cancellation or error.
        const workers = [worker(), worker()];
        try {
          await Promise.all(workers);
        } catch (error) {
          cancel();
          await Promise.allSettled(workers);
          throw error;
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      });
      signal.throwIfAborted();
      // Apply text layers in document order, independently of response order.
      for (const number of plan.pages) {
        const result = recognized.get(number);
        if (result === null) {
          invalidCoordinates.push(number);
          continue;
        }
        if (!result?.lines.length) {
          blank.push(number);
          continue;
        }
        if (result.incomplete) {
          if (oldLayers.has(number)) {
            invalidCoordinates.push(number);
            continue;
          }
          partial.push(number);
        }
        oldLayers.get(number)?.removeInvisible();
        addLayer(pages[number - 1], result, viewports.get(number)!);
        results.set(number, result);
      }
      return { blank, invalidCoordinates, partial, count: results.size };
    },
    async save() {
      const output = await document.save({ updateFieldAppearances: false });
      await withPdf(win, output, async (pdf) => {
        if (pdf.numPages !== pages.length)
          throw new Error("PDF page count changed");
        for (const [number, expected] of results) {
          signal.throwIfAborted();
          const page: Page = Components.utils.waiveXrays(
            await pdf.getPage(number),
          );
          const before = viewports.get(number)!;
          const after = getViewport(page, win);
          if (
            before.width !== after.width ||
            before.height !== after.height ||
            before.transform.some((value, i) => value !== after.transform[i])
          ) {
            throw new Error("PDF geometry changed");
          }
          const text = await page.getTextContent();
          const normalize = (value: string) =>
            value.normalize("NFKC").replace(/\s/gu, "");
          const actual = normalize(
            text.items.map((item) => item.str ?? "").join(""),
          );
          const target = normalize(
            expected.lines.map((line) => line.text).join(""),
          );
          if (!target || actual !== target)
            throw new Error("PDF text verification failed");
        }
      });
      return output;
    },
  };
}

async function renderPage(win: PdfWindow, page: Page, signal: AbortSignal) {
  const original = getViewport(page, win);
  const scale = Math.min(
    300 / 72,
    4096 / Math.max(original.width, original.height),
  );
  const viewport = getViewport(page, win, scale);
  const canvas = win.document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const context = canvas.getContext("2d", {
    alpha: false,
  }) as CanvasRenderingContext2D;
  // Zotero's PDF.js normally applies the reader theme to every canvas.
  // Render the source colors for OCR, as Zotero does for its own image exports.
  Components.utils.waiveXrays(context).skipBlender = true;
  const rendering = page.render(
    Components.utils.cloneInto(
      { viewport, canvasContext: context, annotationMode: 0 },
      win,
      { wrapReflectors: true },
    ),
  );
  const cancel = () => rendering.cancel();
  signal.addEventListener("abort", cancel);
  try {
    await rendering.promise;
    // A missing image decoder can leave a uniform canvas even after render()
    // resolves. Check a reduced copy before uploading a blank image.
    const preview = win.document.createElement("canvas");
    const previewScale = Math.min(
      1,
      1600 / Math.max(canvas.width, canvas.height),
    );
    preview.width = Math.ceil(canvas.width * previewScale);
    preview.height = Math.ceil(canvas.height * previewScale);
    const previewContext = preview.getContext("2d") as CanvasRenderingContext2D;
    previewContext.drawImage(canvas, 0, 0, preview.width, preview.height);
    const pixels = previewContext.getImageData(
      0,
      0,
      preview.width,
      preview.height,
    ).data;
    if (
      !pixels.some(
        (value, index) => index % 4 !== 3 && value !== pixels[index % 4],
      )
    ) {
      return null;
    }
    const data = canvas.toDataURL("image/jpeg", 0.92).split(",")[1];
    if (!data || data.length > 10_000_000)
      throw new Error("Page image too large");
    return {
      data,
      scan: {
        width: preview.width,
        height: preview.height,
        pixels: new Uint8ClampedArray(pixels),
      },
    };
  } finally {
    signal.removeEventListener("abort", cancel);
    canvas.width = canvas.height = 0;
    page.cleanup();
  }
}
