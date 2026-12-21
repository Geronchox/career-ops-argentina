import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, relative, sep } from 'node:path';

import { withPipelineLock } from '../pipeline-lock.mjs';
import { writeFileAtomic } from '../tracker-utils.mjs';

const HEADER = '# report\tpdf\thtml\tformat\tdate — written by generate-pdf.mjs, do not edit';

function normKey(value) {
  return String(value ?? '').trim().replace(/^0+(?=\d)/, '');
}

/** Locked, atomic read-modify-write for the shared PDF index. */
export async function upsertPdfIndex(options, dependencies = {}) {
  const {
    manifestPath, workspaceRoot, reportNumber = '', pdfPath, htmlPath,
    format = 'a4', date = new Date().toISOString().slice(0, 10),
  } = options;
  const exists = dependencies.existsSync ?? existsSync;
  const read = dependencies.readFileSync ?? readFileSync;
  const writeAtomic = dependencies.writeFileAtomic ?? writeFileAtomic;
  const withLock = dependencies.withPipelineLock ?? withPipelineLock;
  const toRel = path => relative(workspaceRoot, path).split(sep).join('/');
  const pdf = options.pdfRelative ?? toRel(pdfPath);
  const html = options.htmlRelative ?? toRel(htmlPath);

  await withLock(manifestPath, async () => {
    const lines = exists(manifestPath)
      ? read(manifestPath, 'utf-8').split(/\r?\n/).filter(line => line.trim() && !line.startsWith('#'))
      : [];
    const kept = lines.filter(line => {
      const fields = line.split('\t');
      if (fields[1] === pdf) return false;
      return !(reportNumber && normKey(fields[0]) === normKey(reportNumber));
    });
    kept.push([reportNumber, pdf, html, format, date].join('\t'));
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeAtomic(manifestPath, `${HEADER}\n${kept.join('\n')}\n`);
  }, dependencies.lockOptions);
  return { report: String(reportNumber), pdf, html, format, date };
}
