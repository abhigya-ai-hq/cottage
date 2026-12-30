/**
 * PDF text for the browser build.
 *
 * The desktop and mobile shells hand a PDF to the Rust extractor over IPC. A
 * browser tab has no such shell, so this module is the web adapter: it opens the
 * file with `pdfjs-dist` in the page, reads the text layer of each page, and
 * returns it. Nothing about the file leaves the page — there is no request in
 * this module, and no upload anywhere in the extractor.
 *
 * **Lazy on purpose.** The parser and its worker are about a megabyte, and most
 * sessions never attach a PDF. `attachments.ts` imports this module with a
 * dynamic `import()` only when a PDF is actually staged, so the chat bundle
 * does not carry it.
 *
 * **No OCR.** A scanned page has no text layer, so its text comes back empty and
 * the caller reports the document as having no readable text. The on-device OCR
 * models ship in the native shells; a browser tab has none and cannot run them
 * here.
 *
 * **No JavaScript actions run.** The parser reads the text layer of a
 * document; it does not evaluate a PDF's embedded scripts, and this build's
 * version has no eval path to switch off.
 */

import PdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?worker";

/**
 * One page's text layer, in reading order.
 *
 * pdf.js returns positioned runs. `str` is the run's text and `hasEOL` is the
 * parser's own line break, so concatenating the runs keeps the spacing the PDF
 * encodes between them (each run normally carries its own trailing spaces).
 */
function pageText(items: readonly unknown[]): string {
  let text = "";
  for (const item of items) {
    if (typeof item !== "object" || item === null || !("str" in item)) continue;
    const run = item as { readonly str?: unknown; readonly hasEOL?: unknown };
    if (typeof run.str === "string") text += run.str;
    if (run.hasEOL === true) text += "\n";
  }
  return text;
}

/**
 * Reads a PDF's text layer. Throws on a file the parser cannot open, and on a
 * password-protected one, which the caller reports with its own line.
 */
export async function extractPdfText(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist");

  // The worker comes out of Vite as a normal hashed `.js` chunk rather than
  // the package's `.mjs` file. nginx does not map `.mjs` to JavaScript, and
  // the package filename never changes between releases, so a browser that
  // once cached the worker as `application/octet-stream` keeps refusing the
  // module for a year (`immutable`), even after the server is fixed. A worker
  // chunk is cached like the rest of the bundle: new content, new URL.
  const worker = new PdfWorker();
  pdfjs.GlobalWorkerOptions.workerPort = worker;

  const loading = pdfjs.getDocument({
    data: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  });

  try {
    const document = await loading.promise;
    const pages: string[] = [];
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      pages.push(pageText(content.items));
      page.cleanup();
    }
    return pages.join("\n\n");
  } finally {
    // The loading task owns the document; destroy it even when the parse
    // failed, then stop the worker this call created.
    await loading.destroy().catch(() => undefined);
    worker.terminate();
  }
}
