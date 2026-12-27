import { fitLine, locateRows, type PageSize, type Scan } from "./coordinates";

const endpoint =
  "https://aip.baidubce.com/rest/2.0/brain/online/v2/paddle-vl-parser/task";

export interface TextLine {
  text: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface ParsedPage {
  width: number;
  height: number;
  lines: TextLine[];
  incomplete?: boolean;
}

interface Layout {
  text?: string;
  type: string;
  position?: number[];
  span_boxes?: Array<{ text: string; location?: number[] | number[][] }> | null;
}

interface ResultPage {
  page_angle: number;
  meta: { page_width: number; page_height: number };
  layouts: Layout[];
}

function lineBox(
  location: number[] | number[][] | undefined,
  position?: number[],
) {
  if (!Array.isArray(location)) return [];
  const coords = location.flat();
  if (!coords.every(Number.isFinite)) return [];
  if (coords.length === 4) {
    const [left, top, x, y] = coords;
    // Some results use a width and height instead of a second corner.
    const size =
      x <= left ||
      y <= top ||
      (position && (x < position[0] || y < position[1]));
    return [left, top, size ? left + x : x, size ? top + y : y];
  }
  if (coords.length !== 8) return [];
  const xs = coords.filter((_, i) => i % 2 === 0);
  const ys = coords.filter((_, i) => i % 2 !== 0);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function singleLine(layout: Layout, text: string, page: PageSize) {
  const [left, top, width, height] = layout.position ?? [];
  const singleLineType =
    /^(doc_title|paragraph_title|figure_title|number|header|footer|display_formula)$/u.test(
      layout.type,
    );
  if (/[\r\n]/u.test(text) || (!singleLineType && width < height * 3)) return;
  return fitLine(text, [left, top, left + width, top + height], page);
}

export function parseResult(
  result: { pages: ResultPage[] },
  scan?: Scan,
): ParsedPage {
  const [page] = result.pages;
  if (
    result.pages.length !== 1 ||
    page.page_angle ||
    !Array.isArray(page.layouts)
  ) {
    throw new Error("Unexpected page layout");
  }
  const { page_width: width, page_height: height } = page.meta;
  if (!(width > 0 && height > 0))
    throw new Error("Invalid OCR page dimensions");
  const lines: TextLine[] = [];
  let incomplete = false;
  const size = { width, height };
  // The layout sequence encodes reading order. Sorting by y would interleave columns.
  for (const layout of page.layouts) {
    const spans = (layout.span_boxes ?? []).filter((span) => span.text?.trim());
    const text = layout.text?.trim();
    const rows = spans.length
      ? spans.map((span) => span.text.trim().replace(/\s+/gu, " "))
      : layout.type === "image"
        ? []
        : (text ?? "")
            .split(/\r?\n/u)
            .map((row) => row.trim())
            .filter(Boolean);
    if (!rows.length) continue;
    const positioned = rows.map((row, i) =>
      fitLine(row, lineBox(spans[i]?.location, layout.position), size),
    );
    if (positioned.some((line) => !line)) {
      const [x, y, w, h] = layout.position ?? [];
      const region = fitLine("", [x, y, x + w, y + h], size);
      const recovered = region ? locateRows(rows, region, size, scan) : [];
      if (recovered.length) {
        lines.push(...recovered);
        continue;
      }
      if (rows.length === 1)
        positioned[0] ??= singleLine(layout, rows[0], size);
    }
    for (const line of positioned) {
      if (line) lines.push(line);
      else incomplete = true;
    }
  }
  if (!lines.length && incomplete)
    throw new Error("Missing OCR line coordinates");
  return { width, height, lines, incomplete };
}

interface ApiResult {
  error_code?: number;
  log_id?: number | string;
  detail?: unknown;
  result?: {
    task_id?: string;
    status?: string;
    parse_result_url?: string;
    task_error?: { error_code?: number };
  };
}

export function waitForPoll(signal: AbortSignal, attempt: number) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(
      () => {
        signal.removeEventListener("abort", cancel);
        resolve();
      },
      Math.min(5000, (attempt + 1) * 1000),
    );
    signal.addEventListener("abort", cancel, { once: true });
  });
}

export class OcrServiceError extends Error {
  pageNumber?: number;

  constructor(
    readonly stage: "ocr-submit" | "ocr-query" | "ocr-download" | "ocr-result",
    readonly reason:
      | "ocr-network"
      | "ocr-response"
      | "ocr-timeout"
      | "ocr-coordinates"
      | "ocr-auth"
      | "ocr-api-key-rejected"
      | "ocr-studio-token"
      | "ocr-service",
    readonly code?: string,
  ) {
    super(stage + " " + reason);
  }
}

function serviceError(stage: OcrServiceError["stage"], data: ApiResult) {
  const code = data.error_code || data.result?.task_error?.error_code;
  const id = String(data.log_id ?? "");
  const details = [];
  if (Number.isSafeInteger(code)) details.push("error_code " + code);
  if (/^\d{1,24}$/u.test(id)) details.push("log_id " + id);
  const reason = code === 23 ? "ocr-api-key-rejected" : "ocr-service";
  return new OcrServiceError(stage, reason, details.join(" · "));
}

export function normalizeApiKey(key: string) {
  return key
    .trim()
    .replace(/^Bearer\s+/iu, "")
    .replace(/[\s\u200b\ufeff]/gu, "");
}

export async function recognizePage(
  request: typeof fetch,
  key: string,
  image: string,
  signal: AbortSignal,
  _model?: string,
  scan?: Scan,
) {
  const apiKey = normalizeApiKey(key);
  const readJson = async (
    stage: OcrServiceError["stage"],
    url: string,
    options: RequestInit,
  ) => {
    let response: Response;
    try {
      response = await request(url, {
        ...options,
        credentials: "omit",
        redirect: "error",
        signal,
      });
    } catch {
      throw new OcrServiceError(stage, "ocr-network");
    }
    if (!response.ok) {
      const auth = response.status === 401 || response.status === 403;
      throw new OcrServiceError(
        stage,
        auth && stage !== "ocr-download" ? "ocr-auth" : "ocr-service",
        "HTTP " + response.status,
      );
    }
    try {
      return await response.json();
    } catch {
      throw new OcrServiceError(stage, "ocr-response");
    }
  };
  const post = async (suffix: string, fields: Record<string, string>) => {
    const stage = suffix ? "ocr-query" : "ocr-submit";
    const data = (await readJson(stage, endpoint + suffix, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: Object.entries(fields)
        .map(([name, value]) => name + "=" + encodeURIComponent(value))
        .join("&"),
    })) as ApiResult;
    if (!data || data.error_code || !data.result)
      throw serviceError(stage, data ?? {});
    return data.result;
  };
  const { task_id } = await post("", {
    file_name: "page.jpg",
    file_data: image,
    return_span_boxes: "true",
    angle_adjust: "false",
    merge_tables: "false",
  });
  if (!task_id) throw new OcrServiceError("ocr-submit", "ocr-response");
  const deadline = Date.now() + 300_000;
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    signal.throwIfAborted();
    const task = await post("/query", { task_id });
    if (task.status === "success" && task.parse_result_url) {
      let url: URL;
      try {
        url = new URL(task.parse_result_url);
      } catch {
        throw new OcrServiceError("ocr-download", "ocr-response");
      }
      if (
        url.protocol !== "https:" ||
        !/(^|\.)(bcebos\.com|baidubce\.com|baidu\.com)$/u.test(url.hostname)
      ) {
        throw new OcrServiceError("ocr-download", "ocr-response");
      }
      // The result link is signed. Never send the user's API key to the storage host.
      const data = await readJson("ocr-download", url.href, {});
      try {
        return parseResult(data as unknown as { pages: ResultPage[] }, scan);
      } catch (error) {
        const reason =
          error instanceof Error &&
          /coordinates|polygon|dimensions|outside page/.test(error.message)
            ? "ocr-coordinates"
            : "ocr-response";
        throw new OcrServiceError("ocr-result", reason);
      }
    }
    if (task.status === "failed")
      throw serviceError("ocr-query", { result: task });
    if (task.status !== "pending" && task.status !== "running") {
      throw new OcrServiceError("ocr-query", "ocr-response");
    }
    await waitForPoll(signal, attempt);
  }
  throw new OcrServiceError("ocr-query", "ocr-timeout");
}
