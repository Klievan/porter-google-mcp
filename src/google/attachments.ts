// ─── Reading an attachment ──────────────────────────────────────────────────
// Bytes in, something a model can read out: text from PDFs, Word, Excel and
// plain text files, or the image itself. Pure, so the tests need no Google.
//
// Everything here is untrusted. A supplier's PDF is as much an attacker's
// text as a mail body, so the caller datamarks and scans what comes back.
// An image cannot be marked; the model reads whatever is drawn in it, which
// is why nothing a model reads can send mail without the human's yes.
//
// Parsing runs in a worker thread with a memory cap and a time limit, and
// the worker is killed when either runs out. Found in review: one crafted
// file could otherwise freeze the whole stdio server (a regex gone
// quadratic, a zip whose header understates its size, a PDF that inflates
// its own streams without end) or crash it out of memory. The local limits
// below still matter, so that ordinary large files finish, but the worker is
// what makes any parser bug cost one failed call instead of the server.
//
// .docx and .xlsx are zip files of XML: unzipped with fflate and read with
// linear scans (indexOf and split, regexes only with bounded classes),
// rather than a full Office parser.

import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { unzipSync } from "fflate";

export const MAX_TEXT_CHARS = 12_000;
const MAX_ENTRY_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // the Anthropic API refuses larger images
const MAX_PDF_PAGES = 50;
const WORKER_TIMEOUT = 20_000;
const WORKER_MEMORY_MB = 256; // the JS heap only; byte buffers (inflated streams) are bounded by the time limit

export type Readable =
  | { kind: "image"; mimeType: string; base64: string }
  | { kind: "text"; format: string; text: string; truncated: boolean; pages?: number; note?: string };

const ext = (filename: string) => (/\.([a-z0-9]+)$/i.exec(filename)?.[1] ?? "").toLowerCase();

function text(format: string, raw: string, extra: { pages?: number; note?: string } = {}): Readable {
  const t = raw.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { kind: "text", format, text: t.slice(0, MAX_TEXT_CHARS), truncated: t.length > MAX_TEXT_CHARS, ...extra };
}

/**
 * The type the bytes say, not the label. A mismatched media type makes the
 * API refuse the image, and the refused result stays in the conversation.
 */
function imageType(b: Uint8Array): string | undefined {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  const s = Buffer.from(b.subarray(0, 12)).toString("latin1");
  if (s.startsWith("GIF8")) return "image/gif";
  if (s.startsWith("RIFF") && s.slice(8) === "WEBP") return "image/webp";
  return undefined;
}

/**
 * Read an attachment in a worker. Rejects on a parse error, on the time
 * limit, and when the worker dies (out of memory). Never hangs the caller.
 */
export function readAttachment(
  bytes: Uint8Array, mimeType: string, filename: string, opts: { timeoutMs?: number } = {},
): Promise<Readable> {
  // One worker at a time: parallel calls would each take 256 MB or more.
  // ponytail: a single queue; a small pool if reading many at once matters.
  const turn = queue.then(() => inWorker(bytes, mimeType, filename, opts));
  queue = turn.then(() => undefined, () => undefined);
  return turn;
}
let queue: Promise<void> = Promise.resolve();

/**
 * The worker loads this very file by import.meta.url, so dist/ must stay
 * unbundled: in a bundle it would load everything, and anything printed
 * would land on the server's stdio channel.
 */
function inWorker(bytes: Uint8Array, mimeType: string, filename: string, opts: { timeoutMs?: number }): Promise<Readable> {
  return new Promise((resolve, reject) => {
    // The worker runs this same file; see the bottom.
    const w = new Worker(new URL(import.meta.url), {
      workerData: { porterAttachment: true, bytes, mimeType, filename },
      resourceLimits: { maxOldGenerationSizeMb: WORKER_MEMORY_MB, maxYoungGenerationSizeMb: 32 },
      // Not the parent's flags: found by the smoke test, a flag such as
      // --input-type (or a host's own) made the worker fail to load at all.
      execArgv: [],
    });
    let done = false;
    const finish = (f: () => void) => { if (!done) { done = true; clearTimeout(timer); f(); void w.terminate(); } };
    const timer = setTimeout(() => finish(() => reject(new Error("reading the attachment did not finish in time, so it was stopped"))), opts.timeoutMs ?? WORKER_TIMEOUT);
    w.once("message", (m: { ok?: Readable; err?: string }) => finish(() => (m.ok ? resolve(m.ok) : reject(new Error(m.err ?? "the attachment could not be read")))));
    w.once("error", () => finish(() => reject(new Error("the attachment could not be read: the reader ran out of memory or failed"))));
    w.once("exit", () => finish(() => reject(new Error("the attachment reader stopped without an answer"))));
  });
}

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * The type is decided from the name and the declared type together, and
 * checked against the bytes (a PDF starts with %PDF, a zip with PK, an
 * image with its magic number): a sender controls both labels. Errors name
 * only the extension, which is [a-z0-9], never the sender's mime type.
 */
export async function parseAttachment(bytes: Uint8Array, mimeType: string, filename: string): Promise<Readable> {
  const e = ext(filename);
  const head = Buffer.from(bytes.subarray(0, 4)).toString("latin1");
  const declared = mimeType.toLowerCase();

  if (declared.startsWith("image/") || ["png", "jpg", "jpeg", "gif", "webp"].includes(e)) {
    const real = imageType(bytes);
    if (!real) throw new Error("it is labelled an image but is not a PNG, JPEG, GIF or WEBP");
    if (bytes.length > MAX_IMAGE_BYTES) throw new Error("the image is larger than 5 MB, too large to pass to the model");
    return { kind: "image", mimeType: real, base64: Buffer.from(bytes).toString("base64") };
  }
  if (e === "pdf" || declared === "application/pdf") {
    if (head !== "%PDF") throw new Error("it is labelled a PDF but is not one");
    return pdfText(bytes);
  }
  const office = e === "docx" || declared === DOCX ? "docx" : e === "xlsx" || declared === XLSX ? "xlsx" : undefined;
  if (office) {
    if (head.slice(0, 2) !== "PK") throw new Error(`it is labelled .${office} but is not a zip file`);
    return office === "docx" ? text("docx", docxText(bytes)) : text("xlsx", xlsxText(bytes));
  }
  if (e === "csv" || e === "txt" || e === "md" || /^text\/(plain|csv|markdown)$/.test(declared)) {
    return text(e || "text", new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, MAX_TEXT_CHARS * 4)));
  }
  throw new Error(`.${e || "?"} files cannot be read here. PDFs, images, .docx, .xlsx, .csv and plain text can.`);
}

/** Page by page, stopping at the page cap or once there is enough text. */
async function pdfText(bytes: Uint8Array): Promise<Readable> {
  const { getDocumentProxy } = await import("unpdf");
  let doc;
  try {
    // unpdf's serverless pdf.js build has no eval path to switch off (no
    // isEvalSupported in it), and with the data passed in it fetches nothing.
    doc = await getDocumentProxy(new Uint8Array(bytes));
  } catch {
    throw new Error("the PDF could not be opened"); // pdf.js messages are not passed on
  }
  let out = "";
  const last = Math.min(doc.numPages, MAX_PDF_PAGES);
  for (let n = 1; n <= last && out.length <= MAX_TEXT_CHARS; n++) {
    const content = await doc.getPage(n).then((page) => page.getTextContent())
      .catch(() => { throw new Error(`page ${n} of the PDF could not be read`); });
    for (const item of content.items) {
      if ("str" in item) out += item.str + (item.hasEOL ? "\n" : "");
    }
    out += "\n\n";
  }
  if (!out.trim()) {
    return text("pdf", "", { pages: doc.numPages, note: "No extractable text: probably a scanned PDF, so the words are pixels. Say so rather than guess its contents." });
  }
  const note = doc.numPages > last && out.length <= MAX_TEXT_CHARS ? `Only the first ${last} of ${doc.numPages} pages were read.` : undefined;
  return text("pdf", out, { pages: doc.numPages, ...(note ? { note } : {}) });
}

/**
 * Only the entries asked for are inflated, each capped by its declared size.
 * A header that understates the size bounds memory (fflate allocates what
 * the header says and drops the rest) but not time; the worker's time limit
 * covers that.
 */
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

const NAMED: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

/** One pass, so "&amp;lt;" stays "&lt;" and "&#38;amp;" stays "&amp;". */
export const unxml = (s: string) =>
  s.replace(/&(lt|gt|quot|apos|amp|#\d{1,7}|#x[0-9a-f]{1,6});/gi, (m, k: string) => {
    if (k[0] !== "#") return NAMED[k.toLowerCase()] ?? m;
    const cp = k[1] === "x" || k[1] === "X" ? parseInt(k.slice(2), 16) : Number(k.slice(1));
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : "�";
  });

const TAG_END = new Set([" ", ">", "/", "\t", "\n", "\r"]);

/**
 * The next real <tag at or after from. A plain indexOf also stops at tags
 * that merely start the same way (<w:pPr, <w:proofErr for w:p); found in
 * review, ending paragraphs there made every real Word document blank.
 * Each skip moves forward, so the scan stays linear.
 */
function nextOpen(xml: string, open: string, from: number): number {
  let i = xml.indexOf(open, from);
  while (i !== -1 && !TAG_END.has(xml[i + open.length] ?? "")) i = xml.indexOf(open, i + 1);
  return i;
}

/** The pieces between each <tag ...> and the next </tag>, scanned linearly. */
function elements(xml: string, tag: string): Array<{ attrs: string; inner: string }> {
  const out: Array<{ attrs: string; inner: string }> = [];
  const open = `<${tag}`;
  const close = `</${tag}>`;
  // Every search starts past the last one, and a close tag found ahead is
  // kept for the next element, so the scan stays linear even when closes
  // are missing (a quadratic rescan was the review's hang).
  let end = -2; // -2: not searched yet; -1: none left
  let i = nextOpen(xml, open, 0);
  while (i !== -1) {
    const gt = xml.indexOf(">", i);
    if (gt === -1) break;
    const attrs = xml.slice(i + open.length, gt);
    const next = nextOpen(xml, open, gt);
    if (attrs.endsWith("/")) {
      out.push({ attrs: attrs.slice(0, -1), inner: "" });
    } else {
      if (end !== -1 && end < gt) end = xml.indexOf(close, gt);
      // An element missing its close ends where the next one starts.
      const stop = end === -1 ? (next === -1 ? xml.length : next) : next !== -1 && next < end ? next : end;
      out.push({ attrs, inner: xml.slice(gt + 1, stop) });
    }
    i = next;
  }
  return out;
}

/** The text of every <t> (or <w:t>) run inside, joined. */
const runs = (xml: string, tag: string) => elements(xml, tag).map((e) => unxml(e.inner.replace(/<[^<>]*>/g, ""))).join("");

/**
 * Paragraphs as lines, tabs as tabs, text runs joined. Deleted revisions
 * are dropped; text formatted as hidden still comes through, datamarked
 * like the rest, since telling it apart means parsing run properties.
 */
export function docxText(bytes: Uint8Array): string {
  const xml = entries(bytes, (n) => n === "word/document.xml")["word/document.xml"];
  if (xml === undefined) throw new Error("no word/document.xml: not a Word document");
  let out = "";
  for (const p of elements(xml, "w:p")) {
    if (out.length > MAX_TEXT_CHARS) break;
    out += unxml(
      p.inner.replace(/<w:delText\b[^<>]*>[^<]*<\/w:delText>/g, "")
        .replace(/<w:tab\/>/g, "\t").replace(/<w:br\/>/g, "\n")
        .replace(/<[^<>]*>/g, ""),
    ) + "\n";
  }
  return out;
}

const EXCEL_LAST_COLUMN = 16_383; // XFD, counting from zero

/**
 * Each sheet under its name, rows as tab-separated cells. Built up to the
 * text cap and no further: a tiny row can name column XFD and ask for
 * sixteen thousand cells of padding.
 */
export function xlsxText(bytes: Uint8Array): string {
  const files = entries(bytes, (n) => n === "xl/sharedStrings.xml" || n === "xl/workbook.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const shared = elements(files["xl/sharedStrings.xml"] ?? "", "si").map((si) => runs(si.inner, "t"));
  // ponytail: names matched by position; reordered sheets need workbook.xml.rels.
  const names = elements(files["xl/workbook.xml"] ?? "", "sheet").map((s) => unxml(/\bname="([^"]*)"/.exec(s.attrs)?.[1] ?? ""));
  const sheets = Object.keys(files).filter((k) => k.startsWith("xl/worksheets/"))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)![1]) - Number(/(\d+)\.xml$/.exec(b)![1]));
  if (!sheets.length) throw new Error("no worksheets: not an Excel workbook");

  let out = "";
  for (const [i, k] of sheets.entries()) {
    if (out.length > MAX_TEXT_CHARS) break;
    out += `${i ? "\n\n" : ""}# ${names[i] || `Sheet ${i + 1}`}`;
    for (const row of elements(files[k]!, "row")) {
      if (out.length > MAX_TEXT_CHARS) break;
      // Empty cells are left out of the file, so each cell is placed by its
      // reference (C5 is the third column); in order, columns would shift.
      const cells: string[] = [];
      for (const c of elements(row.inner, "c")) {
        const type = /\bt="([^"]*)"/.exec(c.attrs)?.[1];
        const ref = /\br="([A-Z]{1,3})\d+"/.exec(c.attrs)?.[1];
        const col = ref ? [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : cells.length;
        if (col > EXCEL_LAST_COLUMN) continue; // not a real cell
        const value = type === "inlineStr" ? runs(c.inner, "t")
          : type === "s" ? (shared[Number(/<v>([^<]*)<\/v>/.exec(c.inner)?.[1])] ?? "")
          : unxml(/<v>([^<]*)<\/v>/.exec(c.inner)?.[1] ?? "");
        while (cells.length < col) cells.push("");
        cells[col] = value;
      }
      out += "\n" + cells.join("\t");
    }
  }
  return out;
}

// ─── In the worker ──────────────────────────────────────────────────────────
if (!isMainThread && (workerData as { porterAttachment?: boolean } | null)?.porterAttachment) {
  const d = workerData as { bytes: Uint8Array; mimeType: string; filename: string };
  parseAttachment(d.bytes, d.mimeType, d.filename).then(
    (ok) => parentPort!.postMessage({ ok }),
    (e) => parentPort!.postMessage({ err: e instanceof Error ? e.message : "the attachment could not be read" }),
  );
}
