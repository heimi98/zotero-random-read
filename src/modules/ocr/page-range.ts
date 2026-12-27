// undefined selects the whole document. Reject invalid input as a unit so a
// typo cannot silently expand the selection or submit only part of a range.
export function parsePageRange(input: string, total: number) {
  const value = input.normalize("NFKC").trim();
  if (!value) return undefined;

  const selected = new Set<number>();
  const tokens = value.replace(/\s*[-–—]\s*/gu, "-").split(/[\s,、]+/u);
  for (const token of tokens) {
    const match = /^(\d+)(?:-(\d+))?$/u.exec(token);
    if (!match) return null;
    const first = Number(match[1]);
    const last = Number(match[2] ?? match[1]);
    if (first < 1 || last < first || last > total) return null;
    for (let number = first; number <= last; number++) selected.add(number);
  }
  return [...selected].sort((a, b) => a - b);
}
