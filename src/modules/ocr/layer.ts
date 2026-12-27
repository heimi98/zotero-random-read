import { PDFDict, PDFName, PDFPage, PDFRef, PDFString } from "pdf-lib";
import type { ParsedPage } from "./qianfan";

export type Matrix = [number, number, number, number, number, number];

function hex(value: number) {
  return value.toString(16).padStart(4, "0");
}

function unicodeHex(character: string) {
  return character.length === 1
    ? hex(character.charCodeAt(0))
    : hex(character.charCodeAt(0)) + hex(character.charCodeAt(1));
}

function glyphWidth(character: string) {
  if (/\p{Mark}/u.test(character)) return 0;
  if (/\s/u.test(character)) return 250;
  if (/[ilI.,:;!|'"]/u.test(character)) return 280;
  if (/[mwMW]/u.test(character)) return 820;
  return character.codePointAt(0)! <= 0x024f ? 530 : 1000;
}

// Invisible CID text uses explicit advances and a ToUnicode map, so the PDF
// remains searchable without depending on a system font for each language.
function makeFont(page: PDFPage, characters: string[]): PDFRef {
  const context = page.doc.context;
  const name = "ReadingToolboxOCR";
  const mapping = characters.map(
    (char, i) => `<${hex(i + 1)}> <${unicodeHex(char)}>`,
  );
  const sections: string[] = [];
  for (let i = 0; i < mapping.length; i += 100) {
    const batch = mapping.slice(i, i + 100);
    sections.push(
      `${batch.length} beginbfchar\n${batch.join("\n")}\nendbfchar`,
    );
  }
  const cmap = context.register(
    context.flateStream(`/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /ReadingToolboxOCR def
/CMapType 2 def
1 begincodespacerange
<0000> <ffff>
endcodespacerange
${sections.join("\n")}
endcmap
CMapName currentdict /CMap defineresource pop
end
end`),
  );
  const descriptor = context.register(
    context.obj({
      Type: "FontDescriptor",
      FontName: name,
      Flags: 4,
      FontBBox: [0, -200, 1000, 800],
      ItalicAngle: 0,
      Ascent: 800,
      Descent: -200,
      CapHeight: 750,
      StemV: 80,
    }),
  );
  const cidFont = context.register(
    context.obj({
      Type: "Font",
      Subtype: "CIDFontType2",
      BaseFont: name,
      FontDescriptor: descriptor,
      CIDSystemInfo: {
        Registry: PDFString.of("Adobe"),
        Ordering: PDFString.of("Identity"),
        Supplement: 0,
      },
      CIDToGIDMap: "Identity",
      DW: 1000,
      W: [1, characters.map(glyphWidth)],
    }),
  );
  return context.register(
    context.obj({
      Type: "Font",
      Subtype: "Type0",
      BaseFont: name,
      Encoding: "Identity-H",
      DescendantFonts: [cidFont],
      ToUnicode: cmap,
    }),
  );
}

function format(value: number) {
  if (!Number.isFinite(value)) throw new Error("Invalid text transform");
  return value.toFixed(6);
}

export function addLayer(
  page: PDFPage,
  result: ParsedPage,
  viewport: {
    width: number;
    height: number;
    transform: Matrix;
  },
) {
  const {
    width,
    height,
    transform: [a, b, c, d, e, f],
  } = viewport;
  const det = a * d - b * c;
  const scaleX = width / result.width;
  const scaleY = height / result.height;
  if (!det || Math.abs(scaleX / scaleY - 1) > 0.02)
    throw new Error("OCR page aspect ratio changed");
  const characters = [
    ...new Set(result.lines.flatMap((line) => Array.from(line.text))),
  ];
  if (!characters.length || characters.length > 65535)
    throw new Error("Invalid OCR glyph count");
  const ids = new Map(characters.map((char, i) => [char, hex(i + 1)]));
  const context = page.doc.context;
  // Inherited resources can belong to several pages. Only change this page's font dictionary.
  const resources = page.node.Resources()?.clone(context) ?? context.obj({});
  const fonts =
    resources.lookupMaybe(PDFName.of("Font"), PDFDict)?.clone(context) ??
    context.obj({});
  resources.set(PDFName.of("Font"), fonts);
  page.node.set(PDFName.of("Resources"), resources);
  const key = fonts.uniqueKey("ReadingToolboxOCR");
  fonts.set(key, makeFont(page, characters));
  const operations = ["q", "BT", "3 Tr", `${key} 1 Tf`];
  for (const line of result.lines) {
    const chars = Array.from(line.text);
    const advance =
      chars.reduce((sum, char) => sum + glyphWidth(char), 0) / 1000;
    if (!advance) throw new Error("Zero-width text");
    const sx = ((line.right - line.left) * scaleX) / advance;
    const sy = (line.bottom - line.top) * scaleY;
    // The inverse PDF.js viewport includes crop-box offsets, rotation and UserUnit.
    const x = line.left * scaleX - e;
    const y = line.bottom * scaleY - sy * 0.2 - f;
    const matrix = [
      d * sx,
      -b * sx,
      c * sy,
      -a * sy,
      d * x - c * y,
      a * y - b * x,
    ].map((number) => format(number / det));
    operations.push(
      matrix.join(" ") + " Tm",
      "<" + chars.map((char) => ids.get(char)).join("") + "> Tj",
    );
  }
  operations.push("ET", "Q");
  page.node.addContentStream(
    context.register(context.flateStream(operations.join("\n"))),
  );
}
