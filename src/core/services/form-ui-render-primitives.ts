import type { BoundingBox } from "./form-ui-geometry.js";

/** Replace one cell without extending a row past the requested width. */
export function setChar(row: string, index: number, ch: string, cellWidth: number): string {
  if (index < 0 || index >= cellWidth) return row;
  if (row.length < cellWidth) row = row.padEnd(cellWidth, " ");
  const before = row.slice(0, index);
  const after = row.slice(index + 1);
  return before + ch + after;
}

/** Scale both axes equally to fit the visible bounds inside the ASCII frame. */
export function computeAsciiFit(
  controls: ReadonlyArray<{ rect: BoundingBox | null }>,
  cellW: number,
  cellH: number,
): { scaleX: number; scaleY: number } {
  if (controls.length === 0) return { scaleX: 1, scaleY: 1 };
  let minLeft = Number.POSITIVE_INFINITY;
  let minTop = Number.POSITIVE_INFINITY;
  let maxRight = 0;
  let maxBottom = 0;
  for (const control of controls) {
    const rect = control.rect;
    if (rect === null) continue;
    if (rect.left < minLeft) minLeft = rect.left;
    if (rect.top < minTop) minTop = rect.top;
    const right = rect.left + rect.width;
    const bottom = rect.top + rect.height;
    if (right > maxRight) maxRight = right;
    if (bottom > maxBottom) maxBottom = bottom;
  }
  const totalW = Math.max(1, maxRight - minLeft);
  const totalH = Math.max(1, maxBottom - minTop);
  const scale = Math.max(1e-6, Math.min(cellW / totalW, cellH / totalH));
  return { scaleX: scale, scaleY: scale };
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
