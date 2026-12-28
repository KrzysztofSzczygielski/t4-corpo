import JSZip from "jszip";
import type { DocumentBlock } from "./documentText";

const childrenOf = (node: Element | undefined | null, name: string) =>
  [...(node?.children ?? [])].filter((child) => child.localName === name);
const childOf = (node: Element | undefined | null, name: string) => childrenOf(node, name)[0];
/** Attributes keep their document's prefix, which can be any. */
const attribute = (node: Element | undefined | null, name: string) =>
  [...(node?.attributes ?? [])].find((entry) => entry.localName === name)?.value;
const valueOf = (node: Element | undefined | null, name: string) =>
  attribute(childOf(node, name), "val");
const isOn = (node: Element | undefined | null, name: string) =>
  childOf(node, name) !== undefined && !/^(?:0|false|off)$/.test(valueOf(node, name) ?? "");

interface Style {
  readonly basedOn: string | undefined;
  readonly properties: Element | undefined;
  readonly isTitle: boolean;
}
interface Level {
  readonly format: string;
  readonly text: string;
  readonly start: number;
}

/** What Word never shows on the page, or shows a second time in an older form. */
const SKIPPED = new Set(["del", "moveFrom", "instrText", "delText", "Fallback", "pPr", "rPr"]);

const roman = (value: number) => {
  let rest = value;
  let result = "";
  for (const [letters, worth] of [
    ["m", 1000],
    ["cm", 900],
    ["d", 500],
    ["cd", 400],
    ["c", 100],
    ["xc", 90],
    ["l", 50],
    ["xl", 40],
    ["x", 10],
    ["ix", 9],
    ["v", 5],
    ["iv", 4],
    ["i", 1],
  ] as const)
    for (; rest >= worth; rest -= worth) result += letters;
  return result;
};

function counted(value: number, format: string) {
  const letter = () =>
    String.fromCharCode(97 + ((value - 1) % 26)).repeat(Math.floor((value - 1) / 26) + 1);
  if (value < 1) return String(value);
  if (format === "lowerLetter") return letter();
  if (format === "upperLetter") return letter().toUpperCase();
  if (format === "lowerRoman") return roman(value);
  if (format === "upperRoman") return roman(value).toUpperCase();
  return format === "decimalZero" ? String(value).padStart(2, "0") : String(value);
}

/** Paragraphs, headings, list items and table rows of a .docx, with the numbers Word gives them. */
export async function wordText(bytes: ArrayBuffer): Promise<DocumentBlock[]> {
  const archive = await JSZip.loadAsync(bytes);
  const part = async (name: string) => {
    const source = await archive.file(name)?.async("string");
    if (source === undefined) return undefined;
    const xml = new DOMParser().parseFromString(source, "application/xml");
    if (xml.querySelector("parsererror")) throw new Error(`${name} is not valid XML.`);
    return xml.documentElement;
  };
  const [content, styleSheet, numbering] = await Promise.all([
    part("word/document.xml"),
    part("word/styles.xml"),
    part("word/numbering.xml"),
  ]);
  const body = childOf(content, "body");
  if (!body) throw new Error("The file is no Word document.");

  const styles = new Map<string, Style>();
  let defaultStyle: string | undefined;
  for (const style of childrenOf(styleSheet, "style")) {
    const id = attribute(style, "styleId");
    if (!id || attribute(style, "type") !== "paragraph") continue;
    if (/^(?:1|true|on)$/.test(attribute(style, "default") ?? "")) defaultStyle = id;
    styles.set(id, {
      basedOn: valueOf(style, "basedOn"),
      properties: childOf(style, "pPr"),
      isTitle: /^(?:title|heading \d)$/i.test(valueOf(style, "name") ?? ""),
    });
  }
  const abstracts = new Map(
    childrenOf(numbering, "abstractNum").map((entry) => [attribute(entry, "abstractNumId"), entry]),
  );
  const lists = new Map(
    childrenOf(numbering, "num").map((entry) => [attribute(entry, "numId"), entry]),
  );
  const levelOf = (list: string, index: number): Level | undefined => {
    const entry = lists.get(list);
    const abstract = abstracts.get(valueOf(entry, "abstractNumId"));
    const at = (node: Element | undefined, name: string) =>
      childrenOf(node, name).find((level) => attribute(level, "ilvl") === String(index));
    const override = at(entry, "lvlOverride");
    const level = childOf(override, "lvl") ?? at(abstract, "lvl");
    if (!level) return undefined;
    return {
      format: valueOf(level, "numFmt") ?? "decimal",
      text: valueOf(level, "lvlText") ?? "",
      start: Number(valueOf(override, "startOverride") ?? valueOf(level, "start") ?? 1),
    };
  };
  // Lists made from one definition go on counting together.
  const counters = new Map<string, number[]>();
  const seenLists = new Set<string>();
  const labelOf = (list: string, index: number) => {
    const level = levelOf(list, index);
    if (!level || level.format === "none") return "";
    if (level.format === "bullet") return null;
    const key = valueOf(lists.get(list), "abstractNumId") ?? list;
    const counts = counters.get(key) ?? [];
    counters.set(key, counts);
    const restarts =
      !seenLists.has(list) &&
      childrenOf(lists.get(list), "lvlOverride").some((entry) => childOf(entry, "startOverride"));
    seenLists.add(list);
    if (restarts) counts.length = 0;
    counts[index] = counts[index] === undefined ? level.start : counts[index] + 1;
    counts.length = index + 1;
    return level.text.replace(/%(\d)/g, (_, digit: string) => {
      const other = Number(digit) - 1;
      const shown = levelOf(list, other);
      return counted(counts[other] ?? shown?.start ?? 1, shown?.format ?? "decimal");
    });
  };

  const blocks: DocumentBlock[] = [];
  /** The text of a run or paragraph; text boxes in it go to `boxes`, to follow it. */
  const inline = (node: Element, boxes: Element[]): string => {
    let text = "";
    for (const child of node.children) {
      const name = child.localName;
      if (SKIPPED.has(name)) continue;
      if (name === "t") text += child.textContent;
      else if (name === "tab" || name === "br" || name === "cr") text += " ";
      else if (name === "noBreakHyphen") text += "-";
      else if (name === "txbxContent") boxes.push(child);
      else if (name === "r" && isOn(childOf(child, "rPr"), "vanish")) continue;
      else text += inline(child, boxes);
    }
    return text;
  };
  const paragraph = (node: Element, boxes: Element[]): DocumentBlock | null => {
    const own = childOf(node, "pPr");
    const chain = [own];
    let isTitle = false;
    const visited = new Set<string>();
    for (let id = valueOf(own, "pStyle") ?? defaultStyle; id && !visited.has(id);) {
      visited.add(id);
      const style = styles.get(id);
      chain.push(style?.properties);
      isTitle ||= style?.isTitle ?? false;
      id = style?.basedOn;
    }
    const outline = chain.map((entry) => valueOf(entry, "outlineLvl")).find(Boolean);
    const numbers = chain.map((entry) => childOf(entry, "numPr"));
    const list = numbers.map((entry) => valueOf(entry, "numId")).find(Boolean);
    const index = Number(numbers.map((entry) => valueOf(entry, "ilvl")).find(Boolean) ?? 0);
    const text = inline(node, boxes).replace(/\s+/g, " ").trim();
    if (!text) return null;
    const label = list && list !== "0" ? labelOf(list, index) : "";
    return {
      kind:
        isTitle || (outline !== undefined && Number(outline) < 9)
          ? "heading"
          : label === null
            ? "bullet"
            : "text",
      text: label ? `${label.trim()} ${text}` : text,
    };
  };
  const collect = (node: Element, into: DocumentBlock[]) => {
    for (const child of node.children) {
      const name = child.localName;
      if (SKIPPED.has(name) || name === "sectPr") continue;
      if (name === "p") {
        const boxes: Element[] = [];
        const block = paragraph(child, boxes);
        if (block) into.push(block);
        for (const box of boxes) collect(box, into);
      } else if (name === "tr") {
        const cells: string[] = [];
        for (const cell of child.getElementsByTagNameNS("*", "tc")) {
          // A table in a cell has rows of its own; they are part of that cell's text.
          if (cell.parentElement?.closest("*|tc") !== child.closest("*|tc")) continue;
          const inside: DocumentBlock[] = [];
          collect(cell, inside);
          if (inside.length) cells.push(inside.map(({ text }) => text).join(" "));
        }
        if (cells.length) into.push({ kind: "text", text: cells.join("; ") });
      } else collect(child, into);
    }
  };
  collect(body, blocks);
  return blocks;
}
