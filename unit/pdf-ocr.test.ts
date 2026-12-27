import assert from "node:assert/strict";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { inspectContent } from "../src/modules/ocr/content";
import { addLayer, type Matrix } from "../src/modules/ocr/layer";
import { parsePageRange } from "../src/modules/ocr/page-range";
import {
  OcrServiceError,
  parseResult,
  recognizePage,
} from "../src/modules/ocr/qianfan";

test("OCR ranges select physical pages once in document order", () => {
  assert.equal(parsePageRange("  ", 8), undefined);
  assert.deepEqual(parsePageRange("1 3-6 8", 8), [1, 3, 4, 5, 6, 8]);
  assert.deepEqual(parsePageRange("８，3 – 5、4 1", 8), [1, 3, 4, 5, 8]);
  assert.deepEqual(parsePageRange("2", 8), [2]);
});

test("invalid OCR ranges never silently select pages", () => {
  for (const input of [
    "0",
    "9",
    "1 3-9",
    "5-3",
    "1-",
    "-3",
    "1.5",
    "abc",
    "1-999999999999999999999",
  ]) {
    assert.equal(parsePageRange(input, 8), null, input);
  }
});

const result = {
  pages: [
    {
      page_angle: 0,
      meta: { page_width: 600, page_height: 800 },
      layouts: [
        {
          type: "text",
          span_boxes: [
            { text: "左栏第一行", location: [40, 80, 270, 96] },
            { text: "Left column", location: [40, 105, 270, 121] },
          ],
        },
        {
          type: "text",
          span_boxes: [
            {
              text: "右栏",
              location: [
                [310, 80],
                [550, 80],
                [550, 96],
                [310, 96],
              ],
            },
          ],
        },
      ],
    },
  ],
};

test("Qianfan keeps the reading order and downloads the result without the API key", async () => {
  const calls: Request[] = [];
  const mock: typeof fetch = async (url, options) => {
    calls.push(new Request(url, options));
    if (calls.length === 1)
      return Response.json({ error_code: 0, result: { task_id: "test" } });
    if (calls.length === 2)
      return Response.json({
        error_code: 0,
        result: {
          status: "success",
          parse_result_url: "https://example.bcebos.com/data.json",
        },
      });
    return Response.json(result);
  };
  const page = await recognizePage(
    mock,
    "  Bearer test-\u200bkey\n",
    "a+b=",
    new AbortController().signal,
  );
  assert.deepEqual(
    page.lines.map((line) => line.text),
    ["左栏第一行", "Left column", "右栏"],
  );
  assert.equal(page.lines[2].right, 550);
  const submit = new URLSearchParams(await calls[0].text());
  assert.equal(submit.get("file_data"), "a+b=");
  assert.equal(submit.get("return_span_boxes"), "true");
  assert.equal(calls[0].headers.get("Authorization"), "Bearer test-key");
  assert.equal(calls[2].headers.has("Authorization"), false);
});

test("single-line page numbers can use the layout box when span_boxes is null", () => {
  const page = parseResult({
    pages: [
      {
        ...result.pages[0],
        layouts: [
          {
            type: "number",
            text: "12",
            position: [290, 760, 20, 14],
            span_boxes: null,
          },
        ],
      },
    ],
  });
  assert.deepEqual(page.lines, [
    { text: "12", left: 290, top: 760, right: 310, bottom: 774 },
  ]);
});

test("Qianfan errors report the stage and numeric codes without leaking request data", async () => {
  const request = async () =>
    Response.json({ error_code: 100, log_id: "1234", error_msg: "test-key" });
  await assert.rejects(
    recognizePage(request, "test-key", "data", new AbortController().signal),
    (error: unknown) =>
      error instanceof OcrServiceError &&
      error.stage === "ocr-submit" &&
      error.code === "error_code 100 · log_id 1234" &&
      !error.message.includes("test-key"),
  );
});

test("Qianfan IAM error 23 is reported as an API key failure", async () => {
  const request = async () =>
    Response.json({
      error_code: 23,
      error_msg: "IAM API-KEY authentication failed",
    });
  await assert.rejects(
    recognizePage(request, "test-key", "data", new AbortController().signal),
    (error: unknown) =>
      error instanceof OcrServiceError &&
      error.reason === "ocr-api-key-rejected" &&
      error.code === "error_code 23",
  );
});

test("missing or out-of-page line coordinates cannot overwrite an old layer", () => {
  const invalid = structuredClone(result);
  invalid.pages[0].layouts[0].span_boxes[0].location = [0, 0, 620, 20];
  const page = parseResult(invalid);
  assert.equal(page.incomplete, true);
  assert.deepEqual(
    page.lines.map((line) => line.text),
    ["Left column", "右栏"],
  );
});

test("missing line boxes are recovered from ink bands within the scaled column", () => {
  const pixels = new Uint8ClampedArray(300 * 400 * 4).fill(255);
  for (const top of [42, 54]) {
    for (let y = top; y < top + 7; y++) {
      pixels.fill(0, (y * 300 + 24) * 4, (y * 300 + 100) * 4);
    }
  }
  const page = parseResult(
    {
      pages: [
        {
          ...result.pages[0],
          layouts: [
            {
              type: "text",
              position: [40, 80, 200, 60],
              text: "First line\nSecond line",
            },
          ],
        },
      ],
    },
    { width: 300, height: 400, pixels },
  );
  assert.equal(page.incomplete, false);
  assert.deepEqual(page.lines, [
    { text: "First line", left: 48, top: 84, right: 200, bottom: 98 },
    { text: "Second line", left: 48, top: 108, right: 200, bottom: 122 },
  ]);
});

test("slightly overflowing coordinates are clipped to the scanned page", () => {
  const sample = structuredClone(result);
  sample.pages[0].layouts[0].span_boxes[0].location = [-1, 80, 601, 96];
  const line = parseResult(sample).lines[0];
  assert.equal(line.left, 0);
  assert.equal(line.right, 600);
});

test("a single line with missing coordinates can use a valid layout box", () => {
  const page = parseResult({
    pages: [
      {
        ...result.pages[0],
        layouts: [
          {
            type: "text",
            position: [20, 50, 200, 20],
            span_boxes: [{ text: "Caption" }],
          },
        ],
      },
    ],
  });
  assert.deepEqual(page.lines[0], {
    text: "Caption",
    left: 20,
    top: 50,
    right: 220,
    bottom: 70,
  });
});

test("redo removes invisible text without changing image operators or touching visible text", async () => {
  const document = await PDFDocument.create();
  const page = document.addPage([600, 800]);
  const context = document.context;
  const stream = context.flateStream(
    "q 600 0 0 800 0 0 cm /Im0 Do Q\nBT 3 Tr [(old) 0 (text)] TJ ET",
  );
  page.node.addContentStream(context.register(stream));
  const loaded = await PDFDocument.load(await document.save());
  const scanned = loaded.getPage(0);
  const before = inspectContent(scanned);
  assert.equal(before.invisible, true);
  before.removeInvisible();
  assert.equal(inspectContent(scanned).invisible, false);
  const transform: Matrix = [1, 0, 0, -1, 0, 800];
  addLayer(scanned, parseResult(result), {
    width: 600,
    height: 800,
    transform,
  });
  const updated = await PDFDocument.load(await loaded.save());
  const after = inspectContent(updated.getPage(0));
  assert.equal(after.invisible, true);
  assert.equal(after.visible, false);

  const mixed = document.addPage();
  mixed.node.addContentStream(
    context.register(context.flateStream("BT 0 Tr (3 Tr) Tj 3 Tr (old) Tj ET")),
  );
  const mixedContent = inspectContent(
    (await PDFDocument.load(await document.save())).getPage(1),
  );
  assert.equal(mixedContent.visible, true);
  assert.throws(() => mixedContent.removeInvisible(), /Ambiguous/);
});

const structureResult = {
  result: {
    layoutParsingResults: [
      {
        prunedResult: {
          width: 600,
          height: 800,
          parsing_res_list: [
            { block_bbox: [40, 80, 270, 180], block_label: "text" },
            { block_bbox: [300, 80, 560, 180], block_label: "text" },
          ],
          overall_ocr_res: {
            rec_texts: ["右栏", "左栏第二行", "左栏第一行"],
            rec_boxes: [
              [310, 80, 550, 96],
              [40, 105, 270, 121],
              [40, 80, 270, 96],
            ],
          },
        },
      },
    ],
  },
};

test("Qianfan PP-StructureV3 uses one JSON request and preserves column order", async () => {
  const { recognizeQianfanStructure } =
    await import("../src/modules/ocr/studio");
  const calls: Request[] = [];
  const page = await recognizeQianfanStructure(
    async (url, options) => {
      calls.push(new Request(url, options));
      const { parsing_res_list, overall_ocr_res } =
        structureResult.result.layoutParsingResults[0].prunedResult;
      return Response.json({
        result: {
          datainfo: { type: "image", width: 600, height: 800 },
          layoutParsingResults: [
            { prunedResult: { parsing_res_list, overall_ocr_res } },
          ],
        },
      });
    },
    "Bearer test-key",
    "YWJj",
    new AbortController().signal,
    "pp-structurev3",
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://qianfan.baidubce.com/v2/ocr/paddleocr");
  assert.equal(calls[0].headers.get("Authorization"), "Bearer test-key");
  const body = await calls[0].json();
  assert.equal(body.model, "pp-structurev3");
  assert.equal(body.file, "YWJj");
  assert.equal(body.fileType, 1);
  assert.equal(body.visualize, false);
  assert.deepEqual(
    page.lines.map((line) => line.text),
    ["左栏第一行", "左栏第二行", "右栏"],
  );
});

test("AI Studio submits a JPEG, preserves column order and omits the token from result downloads", async () => {
  const { recognizeStudioPage } = await import("../src/modules/ocr/studio");
  const calls: Request[] = [];
  const request: typeof fetch = async (url, options) => {
    calls.push(new Request(url, options));
    if (calls.length === 1)
      return Response.json({ code: 0, data: { jobId: "ocrjob-test" } });
    if (calls.length === 2)
      return Response.json({
        code: 0,
        data: {
          state: "done",
          resultUrl: { jsonUrl: "https://example.bcebos.com/page.jsonl" },
        },
      });
    return Response.json(structureResult);
  };
  const page = await recognizeStudioPage(
    request,
    "studio-test",
    "YWJj",
    new AbortController().signal,
    "PP-StructureV3",
  );
  assert.deepEqual(
    page.lines.map((line) => line.text),
    ["左栏第一行", "左栏第二行", "右栏"],
  );
  const form = await calls[0].formData();
  assert.equal(form.get("model"), "PP-StructureV3");
  assert.equal(await (form.get("file") as File).text(), "abc");
  assert.equal(calls[0].headers.get("Authorization"), "Bearer studio-test");
  assert.equal(calls[1].method, "GET");
  assert.equal(calls[2].headers.has("Authorization"), false);
});
