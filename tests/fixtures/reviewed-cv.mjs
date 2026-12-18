import fs from 'node:fs';import path from 'node:path';
import { reviewReceipt } from '../../lib/cv-publication.mjs';

// A receipt fixture for tracker bookkeeping tests; PDF extraction has separate
// real-Chromium integration coverage. This deliberately does not simulate a parser.
export function reviewedCvFixture(root, reportNum, pdfPath = path.join(root, 'output', `${reportNum}.pdf`), { payload = {}, reportFile: existingReport = null, keepPdf = false } = {}) {
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  const html = `${pdfPath}.html`, payloadFile = `${pdfPath}.payload.json`, reportFile = existingReport ?? path.join(root, 'reports', `${reportNum}-fixture.md`);
  if (!keepPdf || !fs.existsSync(pdfPath)) fs.writeFileSync(pdfPath, '%PDF-1.7\nFixture for tracker bookkeeping');
  fs.writeFileSync(html, '<p>Example work</p>');fs.writeFileSync(payloadFile, JSON.stringify(payload));if (!existingReport) fs.writeFileSync(reportFile, '# Fixture job description\n');
  const receipt = reviewReceipt({ pdf: pdfPath, html, payloadFile, reportFile, dataRoot: root, reportNum, review: { pages: [{ page: 1, words: 100 }], textSha256: 'fixture' }, gaps: [] });
  fs.writeFileSync(`${pdfPath}.review.json`, JSON.stringify(receipt));
  return { pdf: pdfPath, html, payloadFile, reportFile };
}

// Index a reviewed CV for `reportNum` in <root>/data/pdf-index.tsv, the record
// mark-pdf-ready.mjs and merge-tracker.mjs read before marking a row ready.
export function indexedReviewedCv(root, reportNum, rel = `output/cv-${reportNum}.pdf`, { indexDir = path.join(root, 'data') } = {}) {
  const made = reviewedCvFixture(root, reportNum, path.join(root, rel));
  const index = path.join(indexDir, 'pdf-index.tsv');
  fs.mkdirSync(path.dirname(index), { recursive: true });
  fs.appendFileSync(index, `${reportNum}\t${rel}\t\ta4\t2026-01-01\tcv\n`);
  return made;
}
