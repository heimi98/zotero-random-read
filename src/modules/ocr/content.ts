import {
  decodePDFRawStream,
  PDFArray,
  PDFContext,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFObjectParser,
  PDFPage,
  PDFRawStream,
} from "pdf-lib";

const contentsName = PDFName.of("Contents");
const textOperators = new Set(["Tj", "TJ", "'", '"']);

// Use PDF syntax parsing for operands, including escaped strings and nested arrays.
// A byte search for "3 Tr" can match text, a comment or an inline image.
class ContentParser extends PDFObjectParser {
  inspect() {
    const operands: PDFObject[] = [];
    const modes: number[] = [];
    const ranges: [number, number][] = [];
    let mode = 0;
    let inText = false;
    let visible = false;
    let start = 0;
    this.skipWhitespaceAndComments();
    while (!this.bytes.done()) {
      if (!operands.length) start = this.bytes.offset();
      const first = String.fromCharCode(this.bytes.peek());
      if (/[\d+\-./(<[]/u.test(first)) {
        operands.push(this.parseObject());
      } else {
        let op = "";
        while (
          !this.bytes.done() &&
          !/[\s\0%()[\]<>/{}]/u.test(String.fromCharCode(this.bytes.peek()))
        ) {
          op += String.fromCharCode(this.bytes.next());
        }
        if (
          !op ||
          op === "BI" ||
          op === "ID" ||
          op === "EI" ||
          (op === "Do" && !operands.length)
        ) {
          throw new Error("Unsupported content stream");
        }
        if (op === "q") modes.push(mode);
        if (op === "Q") {
          if (!modes.length) throw new Error("Unbalanced graphics state");
          mode = modes.pop()!;
        }
        if (op === "BT") {
          if (inText) throw new Error("Nested text object");
          inText = true;
        }
        if (op === "ET") {
          if (!inText) throw new Error("Unbalanced text object");
          inText = false;
        }
        if (op === "Tr") {
          if (!(operands[0] instanceof PDFNumber) || operands.length !== 1) {
            throw new Error("Invalid text rendering mode");
          }
          mode = operands[0].asNumber();
        }
        if (
          (op === "BDC" || op === "DP") &&
          operands.some((value) => value.toString().includes("/ActualText"))
        ) {
          throw new Error("Ambiguous replacement text");
        }
        if (textOperators.has(op)) {
          if (!inText || !operands.length)
            throw new Error("Invalid text operation");
          if (mode === 3) ranges.push([start, this.bytes.offset()]);
          else visible = true;
        }
        operands.length = 0;
      }
      this.skipWhitespaceAndComments();
    }
    if (operands.length || inText || modes.length)
      throw new Error("Incomplete content");
    return { visible, ranges };
  }
}

function streams(page: PDFPage) {
  const contents = page.node.Contents();
  if (!contents) return [];
  const objects =
    contents instanceof PDFArray
      ? contents.asArray()
      : [page.node.get(contentsName)!];
  return objects.map((object) => {
    const stream = page.doc.context.lookup(object);
    if (!(stream instanceof PDFRawStream))
      throw new Error("Unsupported stream");
    return decodePDFRawStream(stream).decode();
  });
}

function joinStreams(parts: Uint8Array[]) {
  const bytes = new Uint8Array(
    parts.reduce((sum, part) => sum + part.length + 1, 0),
  );
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
    bytes[offset++] = 10;
  }
  return bytes;
}

function inspect(bytes: Uint8Array, context: PDFContext) {
  const parser = PDFObjectParser.forBytes(bytes, context);
  return new ContentParser(parser["bytes"], context).inspect();
}

export function inspectContent(page: PDFPage) {
  const bytes = joinStreams(streams(page));
  const { visible, ranges } = inspect(bytes, page.doc.context);
  return {
    visible,
    invisible: ranges.length > 0,
    removeInvisible() {
      if (visible || !ranges.length) throw new Error("Ambiguous OCR layer");
      for (const [start, end] of ranges) bytes.fill(32, start, end);
      const context = page.doc.context;
      page.node.set(contentsName, context.register(context.flateStream(bytes)));
    },
  };
}
