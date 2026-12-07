/** Every document here is built in the test; nothing is a real file. */
import { describe, expect, test } from "bun:test";
import { strToU8, zipSync } from "fflate";
import { MAX_TEXT_CHARS, readAttachment } from "./attachments.ts";

const docx = (bodyXml: string) => zipSync({
  "[Content_Types].xml": strToU8("<Types/>"),
  "word/document.xml": strToU8(`<w:document><w:body>${bodyXml}</w:body></w:document>`),
});

/** A one-page PDF with "Invoice 42 total 99.50" on it, written by hand. */
function pdf(): Uint8Array {
  const stream = "BT /F1 12 Tf 72 720 Td (Invoice 42 total 99.50) Tj ET";
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return strToU8(out);
}

describe("readAttachment", () => {
  test("a PDF's text", async () => {
    const r = await readAttachment(pdf(), "application/pdf", "invoice.pdf");
    expect(r.kind).toBe("text");
    if (r.kind === "text") {
      expect(r.text).toContain("Invoice 42 total 99.50");
      expect(r.pages).toBe(1);
    }
  });

  test("a Word document as lines, with entities decoded", async () => {
    const r = await readAttachment(docx(
      '<w:p><w:r><w:t>Dear Ann,</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Fish &amp; chips</w:t><w:tab/><w:t>12</w:t></w:r></w:p>',
    ), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "letter.docx");
    expect(r.kind === "text" && r.text).toBe("Dear Ann,\nFish & chips\t12");
  });

  /** Empty cells are left out of the file; placing by position would shift columns. */
  test("a workbook by sheet name, with shared strings and empty cells kept in place", async () => {
    const bytes = zipSync({
      "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="Costs" sheetId="1"/></sheets></workbook>'),
      "xl/sharedStrings.xml": strToU8("<sst><si><t>Item</t></si><si><t>Price</t></si><si><r><t>Ta</t></r><r><t>xi</t></r></si></sst>"),
      "xl/worksheets/sheet1.xml": strToU8(
        '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>23.5</v></c></row></sheetData></worksheet>',
      ),
    });
    const r = await readAttachment(bytes, "application/octet-stream", "costs.xlsx");
    expect(r.kind === "text" && r.text).toBe("# Costs\nItem\t\tPrice\nTaxi\t\t23.5");
  });

  test("a CSV as text, cut at the limit and saying so", async () => {
    const r = await readAttachment(strToU8("a,b\n" + "x".repeat(MAX_TEXT_CHARS + 10)), "text/csv", "data.csv");
    expect(r.kind === "text" && r.truncated).toBe(true);
    expect(r.kind === "text" && r.text.length).toBe(MAX_TEXT_CHARS);
  });

  test("an image comes back as an image", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const r = await readAttachment(png, "image/png", "scan.png");
    expect(r).toEqual({ kind: "image", mimeType: "image/png", base64: Buffer.from(png).toString("base64") });
  });

  /** A sender controls both the name and the declared type. */
  test("a file whose bytes do not match its label is refused", async () => {
    await expect(readAttachment(strToU8("not a pdf"), "application/pdf", "x.pdf")).rejects.toThrow(/not one/);
    await expect(readAttachment(strToU8("not a zip"), "application/octet-stream", "x.docx")).rejects.toThrow(/not a zip/);
  });

  /** A few KB that inflate to gigabytes. */
  test("a document that inflates past the cap is not opened", async () => {
    const huge = zipSync({ "word/document.xml": new Uint8Array(21 * 1024 * 1024) }, { level: 9 });
    expect(huge.length).toBeLessThan(200_000);
    await expect(readAttachment(huge, "", "bomb.docx")).rejects.toThrow(/inflates/);
  });

  test("an unknown type says what can be read", async () => {
    await expect(readAttachment(new Uint8Array([1, 2]), "application/zip", "a.zip")).rejects.toThrow(/PDFs, images/);
  });
});
