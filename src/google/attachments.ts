// ─── Reading an attachment ──────────────────────────────────────────────────
// Bytes in, something a model can read out: text from PDFs, Word, Excel and
// plain text files, or the image itself. Pure, so the tests need no Google.
//
// Everything here is untrusted. A supplier's PDF is as much an attacker's
// text as a mail body, so the caller datamarks and scans what comes back.
// An image cannot be marked; the model reads whatever is drawn in it, which
// is why nothing a model reads can send mail without the human's yes.
//
// .docx and .xlsx are zip files of XML: unzipped with fflate and read with a
// few regexes, the approach other Google MCP servers take, rather than a
// full Office parser. A zip can be a bomb (a few KB that inflate to
// gigabytes), so only the needed entries are inflated, each with a cap.

import { unzipSync } from "fflate";

export const MAX_TEXT_CHARS = 12_000;
const MAX_ENTRY_BYTES = 20 * 1024 * 1024;

export type Readable =
  | { kind: "image"; mimeType: string; base64: string }
  | { kind: "text"; format: string; text: string; truncated: boolean; pages?: number; note?: string };

const IMAGE = /^image\/(png|jpeg|gif|webp)$/i;

const ext = (filename: string) => (/\.([a-z0-9]+)$/i.exec(filename)?.[1] ?? "").toLowerCase();

function text(format: string, raw: string, extra: { pages?: number; note?: string } = {}): Readable {
  const t = raw.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { kind: "text", format, text: t.slice(0, MAX_TEXT_CHARS), truncated: t.length > MAX_TEXT_CHARS, ...extra };
}

/**
 * The type is decided from the name and the declared type together, and
 * checked against the bytes where that is cheap (a PDF starts with %PDF, a
 * zip with PK): a sender controls both labels.
 */
export async function readAttachment(bytes: Uint8Array, mimeType: string, filename: string): Promise<Readable> {
  const e = ext(filename);
  const head = Buffer.from(bytes.subarray(0, 4)).toString("latin1");

  if (IMAGE.test(mimeType)) {
    return { kind: "image", mimeType: mimeType.toLowerCase(), base64: Buffer.from(bytes).toString("base64") };
  }
  if (e === "pdf" || /pdf/i.test(mimeType)) {
    if (head !== "%PDF") throw new Error("it is labelled a PDF but is not one");
    const { extractText } = await import("unpdf");
    const { text: t, totalPages } = await extractText(new Uint8Array(bytes), { mergePages: true });
    const body = String(t ?? "");
    if (!body.trim()) {
      return text("pdf", "", { pages: totalPages, note: "No extractable text: probably a scanned PDF, so the words are pixels. Say so rather than guess its contents." });
    }
    return text("pdf", body, { pages: totalPages });
  }
  if (e === "docx" || e === "xlsx") {
    if (head.slice(0, 2) !== "PK") throw new Error(`it is labelled .${e} but is not a zip file`);
    return e === "docx" ? text("docx", docxText(bytes)) : text("xlsx", xlsxText(bytes));
  }
  if (e === "csv" || e === "txt" || e === "md" || /^text\/(plain|csv|markdown)$/i.test(mimeType)) {
    return text(e || "text", new TextDecoder("utf-8", { fatal: false }).decode(bytes));
  }
  throw new Error(`${mimeType || "this type"} (.${e || "?"}) cannot be read here. PDFs, images, .docx, .xlsx, .csv and plain text can.`);
}

/** Only the entries asked for are inflated, each capped. */
function entries(bytes: Uint8Array, want: (name: string) => boolean): Record<string, string> {
  let total = 0;
  const files = unzipSync(bytes, {
    filter: (f) => {
      if (!want(f.name)) return false;
      total += f.originalSize;
      if (f.originalSize > MAX_ENTRY_BYTES || total > MAX_ENTRY_BYTES * 2) {
        throw new Error("the document inflates to more than it reasonably should, so it was not opened");
      }
      return true;
    },
  });
  const dec = new TextDecoder();
  return Object.fromEntries(Object.entries(files).map(([k, v]) => [k, dec.decode(v)]));
}

const unxml = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");

/** Paragraphs as lines, tabs as tabs, text runs joined. */
export function docxText(bytes: Uint8Array): string {
  const xml = entries(bytes, (n) => n === "word/document.xml")["word/document.xml"];
  if (xml === undefined) throw new Error("no word/document.xml: not a Word document");
  return unxml(
    xml.replace(/<w:tab\/>/g, "\t").replace(/<w:br\/>/g, "\n").replace(/<\/w:p>/g, "\n")
      .replace(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g, "\u0001$1\u0002")
      .replace(/<[^>]+>/g, "")
      .replace(/\u0001([^\u0002]*)\u0002/g, "$1"),
  );
}

/** Each sheet under its name, rows as tab-separated cells. */
export function xlsxText(bytes: Uint8Array): string {
  const files = entries(bytes, (n) => n === "xl/sharedStrings.xml" || n === "xl/workbook.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const shared = [...(files["xl/sharedStrings.xml"] ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map((m) => unxml([...m[1]!.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((t) => t[1]).join("")));
  const names = [...(files["xl/workbook.xml"] ?? "").matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map((m) => unxml(m[1]!));
  const sheets = Object.keys(files).filter((k) => k.startsWith("xl/worksheets/"))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)![1]) - Number(/(\d+)\.xml$/.exec(b)![1]));
  if (!sheets.length) throw new Error("no worksheets: not an Excel workbook");

  return sheets.map((k, i) => {
    const rows = [...files[k]!.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((row) => {
      // Empty cells are left out of the file, so each cell is placed by its
      // reference (C5 is the third column); in order, columns would shift.
      const cells: string[] = [];
      for (const c of row[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1] ?? "";
        const inner = c[2] ?? "";
        const type = /\bt="([^"]*)"/.exec(attrs)?.[1];
        const ref = /\br="([A-Z]+)\d+"/.exec(attrs)?.[1];
        const col = ref ? [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : cells.length;
        if (col > 16_384) continue; // past Excel's last column: not a real cell
        let value: string;
        if (type === "inlineStr") value = unxml([...inner.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((t) => t[1]).join(""));
        else {
          const v = /<v>([^<]*)<\/v>/.exec(inner)?.[1] ?? "";
          value = type === "s" ? (shared[Number(v)] ?? "") : unxml(v);
        }
        while (cells.length < col) cells.push("");
        cells[col] = value;
      }
      return cells.join("\t");
    });
    return `# ${names[i] ?? `Sheet ${i + 1}`}\n${rows.join("\n")}`;
  }).join("\n\n");
}
