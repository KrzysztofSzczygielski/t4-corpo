/** A stretch of a document's text that is read and shown as one block. */
export interface DocumentBlock {
  readonly kind: "text" | "heading" | "bullet";
  readonly text: string;
}

/** Its text, or why there is none to read: the wrong type, a password, a scan, or damage. */
export type DocumentText =
  | { readonly blocks: ReadonlyArray<DocumentBlock> }
  | { readonly failed: "type" | "password" | "empty" | "unreadable" };

const WORD_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** Whether a file, by its type or name, is one whose text can be read aloud. */
export const isReadableDocument = ({ name, type }: Pick<File, "name" | "type">) =>
  type === "application/pdf" || type === WORD_TYPE || /\.(?:pdf|docx)$/i.test(name);

/** While a file is dragged only its type is known, and Windows may not know Word's. */
export const mayBeReadableDocument = (type: string) =>
  type === "" || type === "application/pdf" || type === WORD_TYPE;

/** The text of a Word or PDF file. All of it happens in this window; nothing is sent anywhere. */
export async function readDocumentText(file: File): Promise<DocumentText> {
  if (!isReadableDocument(file)) return { failed: "type" };
  try {
    const bytes = await file.arrayBuffer();
    const isPdf = new TextDecoder("latin1").decode(bytes.slice(0, 1024)).includes("%PDF-");
    const blocks = isPdf
      ? await (await import("./pdfText")).pdfText(bytes)
      : await (await import("./wordText")).wordText(bytes);
    return blocks.some(({ text }) => /[\p{L}\p{N}]/u.test(text)) ? { blocks } : { failed: "empty" };
  } catch (cause) {
    const isLocked = cause instanceof Error && cause.name === "PasswordException";
    return { failed: isLocked ? "password" : "unreadable" };
  }
}

/** The blocks as markdown that says exactly their text, and where each one is in it. */
export function documentMarkdown(blocks: ReadonlyArray<DocumentBlock>) {
  let markdown = "";
  const ranges = blocks.map(({ text }) => {
    if (markdown) markdown += "\n\n";
    const start = markdown.length;
    markdown += text
      .replace(/[\\`*_~[\]<>|&$]/g, "\\$&")
      .replace(/^(?:[#+=-]|\d+(?=[.)]))/, (mark) => (/\d/.test(mark) ? `${mark}\\` : `\\${mark}`));
    return { start, end: markdown.length };
  });
  return { markdown, ranges };
}
