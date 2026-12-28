import 'reflect-metadata';
import { parseArgs } from 'node:util';
import { AppDataSource } from '../db/data-source.js';
import { BundleSearch } from '../services/BundleSearch.js';
import { numericCatalogId } from '../utils/catalogSearch.js';

async function main() {
  const { values } = parseArgs({ options: { configure: { type: 'boolean' }, id: { type: 'string', multiple: true } } });
  if (values.configure && values.id) throw new Error('Use either --configure or --id.');
  const ids = values.id?.map((value) => {
    const id = numericCatalogId(value);
    if (id === null) throw new Error(`Invalid Bundle ID: ${value}`);
    return id;
  });
  await AppDataSource.initialize();
  try {
    const search = new BundleSearch(AppDataSource);
    if (ids) await search.sync(ids);
    else if (values.configure) await search.configure();
    else await search.rebuild();
    console.log('Bundle search synchronization complete.');
  } finally {
    await AppDataSource.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
