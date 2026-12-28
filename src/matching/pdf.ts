/**
 * Local PDF → text.
 *
 * Needed because the old resume parser handed the PDF bytes straight to Claude as a
 * `document` content block and let a multimodal frontier model read the layout. A local
 * Qwen3-8B is text-only, so moving off the API means this project now has to do its own
 * text extraction — this is the one capability the refactor genuinely lost and had to
 * rebuild rather than re-point.
 *
 * `pdfjs-dist` rather than a Python sidecar (`pypdf`/`pdfplumber` via the machine's
 * Anaconda install): it keeps the whole pipeline in one runtime and one process, and
 * these resumes carry clean text layers, which is the case pdf.js handles well. A scanned
 * or image-only resume would need OCR and is explicitly not supported — see below, where
 * it fails loudly rather than returning a confident empty string.
 */

import { readFile } from 'node:fs/promises';

/**
 * Reconstructs line breaks from glyph positions. pdf.js hands back positioned text runs
 * with no notion of a line, and naively joining them with spaces turns a resume into one
 * long paragraph — which destroys exactly the structure the extractor relies on to tell
 * a job title from a bullet point.
 */
interface TextItem {
  str: string;
  transform: number[];
  hasEOL?: boolean;
}

function itemsToText(items: TextItem[]): string {
  const lines: string[] = [];
  let current = '';
  let lastY: number | null = null;

  for (const item of items) {
    const y = item.transform[5] ?? 0;
    // A vertical jump of more than a couple of points means a new line. Compared against
    // the previous item's baseline rather than a fixed grid, because resumes mix font
    // sizes freely between headings and body text.
    if (lastY !== null && Math.abs(y - lastY) > 2) {
      if (current.trim()) lines.push(current.trim());
      current = '';
    }
    current += item.str;
    if (item.hasEOL) {
      if (current.trim()) lines.push(current.trim());
      current = '';
    }
    lastY = y;
  }
  if (current.trim()) lines.push(current.trim());
  return lines.join('\n');
}

export async function extractPdfText(filePath: string): Promise<string> {
  // Imported lazily and from the legacy build: the default entry point expects browser
  // globals that do not exist in Node, and the top-level import would cost every script
  // that merely touches this module a multi-megabyte parse it does not need.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

  const data = new Uint8Array(await readFile(filePath));
  // The worker is torn down through the loading task, not the document — `doc.destroy`
  // does not exist in pdfjs-dist v6 and leaving the task open keeps a worker alive for
  // the life of the process.
  const loadingTask = pdfjs.getDocument({ data, useSystemFonts: true });
  const doc = await loadingTask.promise;

  const pages: string[] = [];
  try {
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      const content = await page.getTextContent();
      pages.push(itemsToText(content.items as TextItem[]));
    }
  } finally {
    await loadingTask.destroy();
  }

  const text = pages.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();

  // A PDF with no text layer is a scan. Returning "" would let an empty profile sail
  // through extraction and produce a plausible-looking match profile built on nothing,
  // which is the single worst failure this pipeline could have.
  if (text.length < 100) {
    throw new Error(
      `Extracted almost no text from ${filePath} (${text.length} chars). ` +
        `If this is a scanned or image-only PDF it needs OCR, which this project does not do — ` +
        `export a text-based PDF from the original document instead.`,
    );
  }
  return text;
}
