import type { PDFDocumentProxy } from "pdfjs-dist";
import type { DocumentBlock } from "./documentText";

/** One line of a page, in PDF units from the page's lower left corner. */
export interface PdfLine {
  readonly text: string;
  readonly left: number;
  readonly right: number;
  readonly base: number;
  readonly size: number;
}
export interface PdfPage {
  readonly height: number;
  readonly lines: ReadonlyArray<PdfLine>;
}

const LIST_START = /^(?:[•●▪■◦‣–—-]\s+|(?:\d{1,3}(?:\.\d{1,3})*|[a-z]|[ivx]{1,4})[.)]\s+|§\s*\d)/iu;
const BULLET = /^[•●▪■◦‣\uf0b7\uf0a7]\s*/u;
const SENTENCE_END = /[.!?:;]["'”’»)\]]*$/u;

const quantile = (values: number[], share: number) =>
  values.toSorted((left, right) => left - right)[Math.floor(values.length * share)] ?? 0;

/** Joins the lines of pages to paragraphs, without the headers and page numbers around them. */
export function pdfBlocks(pages: ReadonlyArray<PdfPage>): DocumentBlock[] {
  // Headers and footers: the same words, but for their numbers, at the same height on other pages.
  const keyOf = (line: PdfLine) => `${line.text.replace(/\d+/g, "#")}@${Math.round(line.base / 4)}`;
  const isAtEdge = (line: PdfLine, page: PdfPage) =>
    line.base > page.height * 0.92 || line.base < page.height * 0.08;
  const repeats = new Map<string, number>();
  for (const page of pages)
    for (const key of new Set(page.lines.filter((line) => isAtEdge(line, page)).map(keyOf)))
      repeats.set(key, (repeats.get(key) ?? 0) + 1);
  const isAround = (line: PdfLine, page: PdfPage) =>
    isAtEdge(line, page) &&
    ((repeats.get(keyOf(line)) ?? 0) >= Math.max(2, pages.length * 0.3) ||
      /^\W*(?:(?:strona|str\.|page|seite)\s*)?\d{1,4}(?:\s*(?:\/|z|of|von)\s*\d{1,4})?\W*$/iu.test(
        line.text,
      ));

  const body = pages.flatMap((page) => page.lines);
  // Weighed by length, so many short labels do not outvote the running text.
  const bodySize = quantile(
    body.flatMap(({ size, text }) =>
      Array.from({ length: Math.ceil(text.length / 20) }, () => size),
    ),
    0.5,
  );
  const blocks: DocumentBlock[] = [];
  let current: { text: string; size: number } | null = null;
  const finish = () => {
    if (!current) return;
    const text = current.text.replace(/\s+/g, " ").trim();
    const isHeading = current.size > bodySize * 1.15 && text.length < 200;
    if (text)
      blocks.push({
        kind: isHeading ? "heading" : BULLET.test(text) ? "bullet" : "text",
        text: text.replace(BULLET, ""),
      });
    current = null;
  };
  let last: PdfLine | null = null;
  for (const page of pages) {
    const lines = page.lines.filter((line) => !isAround(line, page));
    const gaps = lines
      .slice(1)
      .map((line, index) => lines[index]!.base - line.base)
      .filter((gap) => gap > bodySize * 0.9);
    // Between short paragraphs most gaps can be wide ones, so the lines' own is among the smallest.
    const pitch = quantile(gaps, 0.2) || bodySize * 1.2;
    let isFirst = true;
    for (const line of lines) {
      const gap = last && !isFirst ? last.base - line.base : null;
      // A new column or page goes on with the paragraph unless that one was over.
      const isMoved = gap === null || gap < -line.size;
      const isEnded = last !== null && SENTENCE_END.test(last.text);
      const isShort =
        last !== null && last.right - last.left < (line.right - line.left) * 0.8 && isEnded;
      const starts =
        !last ||
        Math.abs(last.size - line.size) > bodySize * 0.12 ||
        LIST_START.test(line.text) ||
        BULLET.test(line.text) ||
        (isMoved ? isEnded : gap > Math.max(pitch, line.size * 1.1) * 1.25) ||
        isShort ||
        // An indented first line.
        (!isMoved && isEnded && line.left - last.left > line.size * 0.8);
      if (starts) finish();
      if (!current) current = { text: line.text, size: line.size };
      else if (/\p{L}[-\u00ad]$/u.test(current.text) && /^\p{Ll}/u.test(line.text))
        current.text = current.text.slice(0, -1) + line.text;
      else current.text += ` ${line.text}`;
      last = line;
      isFirst = false;
    }
  }
  finish();
  return blocks;
}

/** The lines of each page; one that is only a picture has none. */
export async function pdfPages(pdf: PDFDocumentProxy) {
  const pages: PdfPage[] = [];
  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number);
    const [left = 0, bottom = 0, , top = 0] = page.view;
    const { items } = await page.getTextContent();
    const lines: PdfLine[] = [];
    let open: { text: string; left: number; right: number; base: number; size: number } | null =
      null;
    const close = () => {
      if (open?.text.trim())
        lines.push({ ...open, text: open.text.replaceAll("\u0000", "").trim() });
      open = null;
    };
    for (const item of items) {
      if (!("str" in item)) continue;
      const [, slant = 0, , , x = 0, y = 0] = item.transform;
      // Text up the margin, such as a stamp, belongs to no line.
      if (Math.abs(slant) > 0.1) continue;
      const size: number = item.height || open?.size || 0;
      const at = { left: x - left, base: y - bottom };
      if (item.str) {
        const isSameLine =
          open !== null &&
          Math.abs(open.base - at.base) < Math.max(open.size, size) * 0.5 &&
          at.left > open.left - 1;
        if (!isSameLine) close();
        if (open) {
          const hole = at.left - open.right;
          if (hole > size * 0.2 && !/\s$/.test(open.text)) open.text += " ";
          open.text += item.str;
          open.right = Math.max(open.right, at.left + item.width);
          open.size = Math.max(open.size, size);
        } else open = { text: item.str, ...at, right: at.left + item.width, size };
      }
      if (item.hasEOL) close();
    }
    close();
    pages.push({ height: top - bottom, lines });
    page.cleanup();
  }
  return pages;
}

/** The running text of a PDF. */
export async function pdfText(bytes: ArrayBuffer): Promise<DocumentBlock[]> {
  const { openPdf } = await import("../components/files/pdfDocument");
  const task = openPdf(bytes);
  try {
    return pdfBlocks(await pdfPages(await task.promise));
  } finally {
    void task.destroy();
  }
}
