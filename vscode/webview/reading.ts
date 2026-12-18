export interface ReadingPosition {
  top: number;
  id?: string;
  offset?: number;
}

export function savedPosition(value: unknown): ReadingPosition | undefined {
  if (!value || typeof value !== "object" || !("top" in value) ||
      typeof value.top !== "number" || !Number.isFinite(value.top) || value.top < 0) return;
  if ("id" in value && typeof value.id === "string" && "offset" in value &&
      typeof value.offset === "number" && Number.isFinite(value.offset)) {
    return { top: value.top, id: value.id, offset: value.offset };
  }
  return { top: value.top };
}

// Rows above the reader can change height while the webview is gone. Find
// the first visible row without measuring the whole history on every scroll.
export function readingPosition(viewport: HTMLElement): ReadingPosition & { page?: number } {
  const top = viewport.scrollTop;
  const rows = viewport.querySelector(".messages")?.children;
  if (!rows) return { top };
  const edge = viewport.getBoundingClientRect().top;
  let start = 0;
  let end = rows.length;
  while (start < end) {
    const mid = Math.floor((start + end) / 2);
    if (rows[mid].getBoundingClientRect().bottom <= edge) start = mid + 1;
    else end = mid;
  }
  const row = rows[start];
  const page = row?.getAttribute("data-page");
  if (page != null) {
    // At a page boundary keep the real row below the estimate stationary.
    const next = row.nextElementSibling;
    const id = next?.getAttribute("data-message-id");
    if (next && id && next.getBoundingClientRect().top < edge + viewport.clientHeight) {
      return { top, page: Number(page), id, offset: edge - next.getBoundingClientRect().top };
    }
    return { top, page: Number(page), offset: edge - row.getBoundingClientRect().top };
  }
  const id = row?.getAttribute("data-message-id");
  return id ? { top, id, offset: edge - row.getBoundingClientRect().top } : { top };
}

export function restoreReading(viewport: HTMLElement, position: ReadingPosition) {
  const row = position.id && viewport.querySelector(`[data-message-id="${CSS.escape(position.id)}"]`);
  viewport.scrollTop = row && position.offset !== undefined
    ? viewport.scrollTop + row.getBoundingClientRect().top - viewport.getBoundingClientRect().top + position.offset
    : position.top;
}
