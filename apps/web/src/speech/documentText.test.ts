import { readAloudText } from "@t3tools/shared/read-aloud";
import { expect, it } from "vite-plus/test";
import { documentMarkdown, isReadableDocument } from "./documentText";
import { pdfBlocks, type PdfLine } from "./pdfText";

it("turns text into markdown that is read exactly as it was written", () => {
  const texts = [
    "# to nie nagłówek",
    "1. Pierwszy punkt",
    "12) Dwunasty punkt",
    "- myślnik na początku",
    "Cena to $5 i $10, wzór a_b_c, 2 * 3 * 4 oraz [nawias] <b>nie html</b> &amp; koniec",
    "ścieżka C:\\temp\\plik i `kod` ~~skreślenie~~ a | b",
    "=== wynik",
  ];
  const { markdown, ranges } = documentMarkdown(
    texts.map((text) => ({ kind: "text" as const, text })),
  );
  expect(readAloudText(markdown, true).split("\n")).toEqual(texts.map((text) => `${text}.`));
  expect(ranges.map(({ start }) => markdown.slice(0, start).split("\n\n").length - 1)).toEqual(
    texts.map((_, index) => index),
  );
});

it("knows a document by its type, or by its name where the system has no type for it", () => {
  expect(isReadableDocument({ name: "Umowa.DOCX", type: "" })).toBe(true);
  expect(isReadableDocument({ name: "plik", type: "application/pdf" })).toBe(true);
  expect(isReadableDocument({ name: "stary.doc", type: "application/msword" })).toBe(false);
});

const line = (text: string, base: number, more: Partial<PdfLine> = {}): PdfLine => ({
  text,
  left: 70,
  right: 500,
  base,
  size: 11,
  ...more,
});

it("joins a PDF's lines to paragraphs across pages and leaves out headers and page numbers", () => {
  const page = (number: number, lines: PdfLine[]) => ({
    height: 842,
    lines: [
      line("Firma – wewnętrzne", 810, { right: 200 }),
      ...lines,
      line(`Strona ${number} z 3`, 30, { left: 280, right: 320 }),
    ],
  });
  expect(
    pdfBlocks([
      page(1, [
        line("Zasady pracy", 760, { size: 18, right: 200 }),
        line("Pierwszy akapit zaczyna się tutaj i ma prze-", 730),
        line("niesione słowo oraz ciąg dalszy.", 716, { right: 260 }),
        line("Drugi akapit stoi zaraz pod pierwszym,", 702),
        line("bez odstępu między nimi.", 688, { right: 200 }),
        line("1. Punkt listy.", 660, { right: 160 }),
        line("2. Drugi punkt.", 646, { right: 160 }),
        line("• Kropka bez numeru.", 632, { right: 160 }),
        line("Ten akapit przechodzi na", 600),
      ]),
      page(2, [line("następną stronę.", 760, { right: 160 })]),
      page(3, [line("Koniec.", 760, { right: 110 })]),
    ]),
  ).toEqual([
    { kind: "heading", text: "Zasady pracy" },
    {
      kind: "text",
      text: "Pierwszy akapit zaczyna się tutaj i ma przeniesione słowo oraz ciąg dalszy.",
    },
    { kind: "text", text: "Drugi akapit stoi zaraz pod pierwszym, bez odstępu między nimi." },
    { kind: "text", text: "1. Punkt listy." },
    { kind: "text", text: "2. Drugi punkt." },
    { kind: "bullet", text: "Kropka bez numeru." },
    { kind: "text", text: "Ten akapit przechodzi na następną stronę." },
    { kind: "text", text: "Koniec." },
  ]);
});

it("keeps short paragraphs apart where the space between them is the usual one", () => {
  const lines = Array.from({ length: 8 }, (_, index) => [
    line(`Akapit ${index} ma dwa wiersze i kończy się`, 700 - index * 38),
    line("w drugim wierszu, prawie pełnym.", 684.5 - index * 38, { right: 480 }),
  ]).flat();
  expect(pdfBlocks([{ height: 842, lines }])).toHaveLength(8);
});
