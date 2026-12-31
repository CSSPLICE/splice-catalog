import type { Response } from 'express';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CatalogScopeError } from './catalogSearch.js';

const maxBytes = 32 * 1024 * 1024;

/** Finish and validate the attachment before sending headers. */
export async function sendCatalogExport(
  res: Response,
  filename: string,
  writeRecords: (write: (record: object) => Promise<void>) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'splice-catalog-export-'));
  const path = join(directory, 'records.json');
  try {
    const file = await open(path, 'wx', 0o600);
    let count = 0;
    let bytes = 4; // Opening bracket, closing bracket and surrounding newlines.
    try {
      await file.writeFile('[');
      await writeRecords(async (record) => {
        if (res.destroyed) throw new Error('Catalog download disconnected.');
        const entry = (count ? ',\n' : '\n') + JSON.stringify(record);
        bytes += Buffer.byteLength(entry);
        if (bytes > maxBytes) throw new CatalogScopeError('Narrow the selection to export at most 32 MiB of JSON.', 422);
        await file.writeFile(entry);
        count++;
      });
      await file.writeFile(count ? '\n]\n' : ']\n');
    } finally {
      await file.close();
    }
    if (res.destroyed) return;
    await new Promise<void>((resolve, reject) => {
      res.download(path, filename, { acceptRanges: false, headers: { 'X-Export-Count': String(count) } }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
