import { DOC_INTEL_LIMITS, estimatePdfPageCount } from "../../../shared/doc-intel.js";

export interface TrimPdfResult {
  readonly file: File;
  readonly originalPages: number | null;
  readonly keptPages: number | null;
  readonly trimmed: boolean;
}

/**
 * Lazy-loads `pdf-lib` only when needed to verify page count and slice PDFs
 * exceeding `maxPages` (default 20 for Sarvam Document AI Parse) down to their
 * first `maxPages` pages client-side so Worker RAM remains untouched.
 */
export async function trimPdfToMaxPages(
  file: File,
  maxPages: number = DOC_INTEL_LIMITS.maxPagesSarvam,
): Promise<TrimPdfResult> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const estimatedPages = estimatePdfPageCount(bytes);
  if (estimatedPages !== null && estimatedPages <= maxPages) {
    return {
      file,
      originalPages: estimatedPages,
      keptPages: estimatedPages,
      trimmed: false,
    };
  }

  try {
    const { PDFDocument } = await import("pdf-lib");
    const sourceDoc = await PDFDocument.load(bytes, { ignoreEncryption: false });
    const totalPages = sourceDoc.getPageCount();
    if (totalPages <= maxPages) {
      return {
        file,
        originalPages: totalPages,
        keptPages: totalPages,
        trimmed: false,
      };
    }

    const trimmedDoc = await PDFDocument.create();
    const indices = Array.from({ length: maxPages }, (_, idx) => idx);
    const copiedPages = await trimmedDoc.copyPages(sourceDoc, indices);
    for (const page of copiedPages) {
      trimmedDoc.addPage(page);
    }
    const savedBytes = await trimmedDoc.save();
    const outBuffer = new ArrayBuffer(savedBytes.byteLength);
    new Uint8Array(outBuffer).set(savedBytes);
    const trimmedFile = new File([outBuffer], file.name, {
      type: "application/pdf",
      lastModified: file.lastModified,
    });
    return {
      file: trimmedFile,
      originalPages: totalPages,
      keptPages: maxPages,
      trimmed: true,
    };
  } catch {
    return {
      file,
      originalPages: estimatedPages,
      keptPages: null,
      trimmed: false,
    };
  }
}
