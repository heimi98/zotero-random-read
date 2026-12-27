import { decodeFromBase64 } from "pdf-lib";
import { fitLine, locateRows, type Scan } from "./coordinates";
import {
  normalizeApiKey,
  OcrServiceError,
  waitForPoll,
  type ParsedPage,
  type TextLine,
} from "./qianfan";

const jobs = "https://paddleocr.aistudio-app.com/api/v2/ocr/jobs";

interface StudioPage {
  width: number;
  height: number;
  parsing_res_list: {
    block_bbox: number[];
    block_label: string;
    block_content: string;
  }[];
  overall_ocr_res?: {
    rec_texts: string[];
    rec_polys: number[][][];
    rec_boxes?: number[][];
  };
}

function getLineBox(points: number[][]) {
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

// PP-StructureV3 returns line coordinates separately from the ordered layout
// blocks. Assign each line to its block before sorting within the two columns.
function orderedLines(page: StudioPage) {
  const ocr = page.overall_ocr_res!;
  const boxes = ocr.rec_boxes?.length
    ? ocr.rec_boxes
    : (ocr.rec_polys?.map(getLineBox) ?? []);
  let incomplete = false;
  const groups = page.parsing_res_list.map(() => [] as TextLine[]);
  const remaining: TextLine[] = [];
  for (const [index, value] of ocr.rec_texts.entries()) {
    const text = value.trim();
    if (!text) continue;
    const item =
      fitLine(text, boxes[index] ?? [], page) ??
      fitLine(text, getLineBox(ocr.rec_polys?.[index] ?? []), page);
    if (!item) {
      incomplete = true;
      continue;
    }
    const x = (item.left + item.right) / 2;
    const y = (item.top + item.bottom) / 2;
    const block = page.parsing_res_list.findIndex(
      ({ block_bbox: [l, t, r, b] }) => x >= l && x <= r && y >= t && y <= b,
    );
    (groups[block] ?? remaining).push(item);
  }
  const lines = [...groups, remaining].flatMap((group) =>
    group.sort((a, b) => a.top - b.top || a.left - b.left),
  );
  return { lines, incomplete };
}

// VL returns ordered regions. Preserve the model's explicit line breaks and
// use the region bounds for text where individual line coordinates are absent.
function regionLines(page: StudioPage, scan?: Scan) {
  let incomplete = false;
  const lines = page.parsing_res_list.flatMap(
    ({ block_bbox, block_label, block_content }) => {
      if (["image", "chart", "table", "seal"].includes(block_label)) return [];
      const rows = block_content
        .trim()
        .split(/\r?\n/u)
        .map((row) => row.trim())
        .filter(Boolean);
      if (!rows.length) return [];
      const region = fitLine("", block_bbox, page);
      if (!region) {
        incomplete = true;
        return [];
      }
      const recovered = locateRows(rows, region, page, scan);
      if (recovered.length) return recovered;
      const height = (region.bottom - region.top) / rows.length;
      return rows.map((text, i) => ({
        ...region,
        text,
        top: region.top + i * height,
        bottom: region.top + (i + 1) * height,
      }));
    },
  );
  return { lines, incomplete };
}

export function parseStudioResult(jsonl: string, scan?: Scan): ParsedPage {
  const records = jsonl.trim().split(/\r?\n/u);
  if (records.length !== 1)
    throw new OcrServiceError("ocr-result", "ocr-response");
  return parseLayoutResult(JSON.parse(records[0]), scan);
}

// Both providers return the same PaddleOCR layout for a single image.
function parseLayoutResult(response: unknown, scan?: Scan): ParsedPage {
  const data = (
    response as {
      result?: {
        layoutParsingResults?: { prunedResult: StudioPage }[];
        dataInfo?: { width: number; height: number };
        datainfo?: { width: number; height: number };
      };
    }
  )?.result;
  const pages = data?.layoutParsingResults;
  const layout = pages?.[0]?.prunedResult;
  const info = data?.dataInfo ?? data?.datainfo;
  const width = layout?.width ?? info?.width;
  const height = layout?.height ?? info?.height;
  if (
    pages?.length !== 1 ||
    !layout ||
    !Array.isArray(layout.parsing_res_list) ||
    !width ||
    !height ||
    !(width > 0 && height > 0)
  ) {
    throw new OcrServiceError("ocr-result", "ocr-response");
  }
  const page = { ...layout, width, height };
  const result = page.overall_ocr_res
    ? orderedLines(page)
    : regionLines(page, scan);
  if (!result.lines.length && result.incomplete)
    throw new OcrServiceError("ocr-result", "ocr-coordinates");
  return { width: page.width, height: page.height, ...result };
}

export async function recognizeQianfanStructure(
  request: typeof fetch,
  key: string,
  image: string,
  signal: AbortSignal,
  model: string,
  scan?: Scan,
) {
  let response: Response;
  try {
    response = await request("https://qianfan.baidubce.com/v2/ocr/paddleocr", {
      method: "POST",
      signal,
      credentials: "omit",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + normalizeApiKey(key),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        file: image,
        fileType: 1,
        useRegionDetection: true,
        useDocOrientationClassify: false,
        useDocUnwarping: false,
        useTextlineOrientation: false,
        useChartRecognition: false,
        useFormulaRecognition: false,
        useTableRecognition: false,
        visualize: false,
      }),
    });
  } catch {
    throw new OcrServiceError("ocr-submit", "ocr-network");
  }
  if (!response.ok)
    throw new OcrServiceError(
      "ocr-submit",
      [401, 403].includes(response.status) ? "ocr-auth" : "ocr-service",
      "HTTP " + response.status,
    );
  try {
    return parseLayoutResult(await response.json(), scan);
  } catch (error) {
    if (error instanceof OcrServiceError) throw error;
    throw new OcrServiceError("ocr-result", "ocr-response");
  }
}

interface Job {
  code: number;
  data?: { jobId: string; state: string; resultUrl?: { jsonUrl: string } };
}

export async function recognizeStudioPage(
  request: typeof fetch,
  key: string,
  image: string,
  signal: AbortSignal,
  model: string,
  scan?: Scan,
) {
  const fetchResult = async (
    stage: "ocr-submit" | "ocr-query" | "ocr-download",
    url: string,
    options: RequestInit,
  ) => {
    let response: Response;
    try {
      response = await request(url, {
        ...options,
        signal,
        credentials: "omit",
        redirect: "error",
      });
    } catch {
      throw new OcrServiceError(stage, "ocr-network");
    }
    if (!response.ok) {
      const auth =
        stage !== "ocr-download" && [401, 403].includes(response.status);
      throw new OcrServiceError(
        stage,
        auth ? "ocr-studio-token" : "ocr-service",
        "HTTP " + response.status,
      );
    }
    return response;
  };
  const headers = { Authorization: "Bearer " + key };
  const job = async (
    stage: "ocr-submit" | "ocr-query",
    url: string,
    body?: FormData,
  ) => {
    const response = await fetchResult(stage, url, {
      method: body ? "POST" : "GET",
      headers,
      body,
    });
    const result = (await response.json()) as unknown as Job;
    if (!result.data || result.code !== 0) {
      throw new OcrServiceError(
        stage,
        result.code === 401 ? "ocr-studio-token" : "ocr-service",
        Number.isSafeInteger(result.code) ? "code " + result.code : undefined,
      );
    }
    return result.data;
  };
  const Form = globalThis.FormData ?? ztoolkit.getGlobal("FormData");
  const FileBlob = globalThis.Blob ?? ztoolkit.getGlobal("Blob");
  const form = new Form();
  form.append("model", model);
  form.append(
    "optionalPayload",
    JSON.stringify({
      useDocOrientationClassify: false,
      useDocUnwarping: false,
      useLayoutDetection: true,
      useChartRecognition: false,
      returnMarkdownImages: false,
      visualize: false,
    }),
  );
  form.append(
    "file",
    new FileBlob([decodeFromBase64(image)], { type: "image/jpeg" }),
    "page.jpg",
  );
  const { jobId } = await job("ocr-submit", jobs, form);
  if (!jobId) throw new OcrServiceError("ocr-submit", "ocr-response");
  const deadline = Date.now() + 300_000;
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    signal.throwIfAborted();
    const task = await job("ocr-query", jobs + "/" + encodeURIComponent(jobId));
    if (task.state === "done" && task.resultUrl?.jsonUrl) {
      const url = new URL(task.resultUrl.jsonUrl);
      if (
        url.protocol !== "https:" ||
        !/(^|\.)(bcebos\.com|baidubce\.com|baidu\.com|aistudio-app\.com)$/u.test(
          url.hostname,
        )
      )
        throw new OcrServiceError("ocr-download", "ocr-response");
      const response = await fetchResult("ocr-download", url.href, {});
      try {
        return parseStudioResult(await response.text(), scan);
      } catch (error) {
        if (error instanceof OcrServiceError) throw error;
        throw new OcrServiceError("ocr-result", "ocr-response");
      }
    }
    if (task.state === "failed")
      throw new OcrServiceError("ocr-query", "ocr-service");
    if (task.state !== "pending" && task.state !== "running")
      throw new OcrServiceError("ocr-query", "ocr-response");
    await waitForPoll(signal, attempt);
  }
  throw new OcrServiceError("ocr-query", "ocr-timeout");
}
