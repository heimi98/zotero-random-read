import type { TextLine } from "./qianfan";

export interface PageSize {
  width: number;
  height: number;
}

// Detectors can round an edge beyond the input image. Limit clipping to
// antialiasing and rounding errors, never move a box from outside the page.
export function fitLine(
  text: string,
  box: number[],
  { width, height }: PageSize,
): TextLine | undefined {
  const [left, top, right, bottom] = box;
  const tolerance = Math.min(8, Math.max(2, Math.min(width, height) * 0.003));
  if (
    box.length !== 4 ||
    !box.every(Number.isFinite) ||
    left < -tolerance ||
    top < -tolerance ||
    right > width + tolerance ||
    bottom > height + tolerance ||
    right <= left ||
    bottom <= top ||
    right <= 0 ||
    bottom <= 0 ||
    left >= width ||
    top >= height
  )
    return;
  return {
    text,
    left: Math.max(0, left),
    top: Math.max(0, top),
    right: Math.min(width, right),
    bottom: Math.min(height, bottom),
  };
}

export interface Scan extends PageSize {
  pixels: Uint8ClampedArray;
}

// Search within the supplied region, in the coordinate system of the scaled
// scan. Only assign lines when the number of ink bands agrees with the text.
export function locateRows(
  rows: string[],
  region: TextLine,
  page: PageSize,
  scan?: Scan,
): TextLine[] {
  if (!scan || !rows.length) return [];
  const sx = scan.width / page.width;
  const sy = scan.height / page.height;
  const x0 = Math.floor(region.left * sx);
  const x1 = Math.ceil(region.right * sx);
  const y0 = Math.floor(region.top * sy);
  const y1 = Math.ceil(region.bottom * sy);
  const bands: number[][] = [];
  let start = -1;
  let left = x1;
  let right = x0;
  for (let y = y0; y <= y1; y++) {
    let ink = 0;
    let first = x1;
    let last = x0;
    for (let x = x0; y < y1 && x < x1; x++) {
      const offset = (y * scan.width + x) * 4;
      if (scan.pixels[offset] < 150) {
        ink++;
        first = Math.min(first, x);
        last = x + 1;
      }
    }
    if (ink >= 2) {
      if (start < 0) start = y;
      left = Math.min(left, first);
      right = Math.max(right, last);
    } else if (start >= 0) {
      if (y - start >= 3 && right - left >= 4)
        bands.push([left / sx, start / sy, right / sx, y / sy]);
      start = -1;
      left = x1;
      right = x0;
    }
  }
  if (bands.length !== rows.length) return [];
  return bands.map(([left, top, right, bottom], i) => ({
    text: rows[i],
    left,
    top,
    right,
    bottom,
  }));
}
