import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { MeilisearchService } from '../../src/services/MeilisearchService.ts';

const execute = promisify(execFile);
export const bundlesMeiliEnabled = process.env.BUNDLES_TEST_MEILI === 'disposable';

export async function bundlesMeili(t) {
  const suffix = randomBytes(8).toString('hex');
  const name = `splice-bundles-test-meili-${suffix}`;
  const apiKey = 'disposable-bundle-search-test';
  await execute('docker', [
    'run',
    '--rm',
    '-d',
    '--pull=never',
    '--name',
    name,
    '--tmpfs',
    '/meili_data',
    '-e',
    `MEILI_MASTER_KEY=${apiKey}`,
    '-p',
    '127.0.0.1::7700',
    'getmeili/meilisearch:v1.35.0',
  ]);
  t.after(() => execute('docker', ['stop', '-t', '5', name]));
  const { stdout } = await execute('docker', ['port', name, '7700/tcp']);
  const host = `http://${stdout.trim()}`;
  for (let attempt = 0; attempt < 60; attempt++) {
    const response = await fetch(`${host}/health`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    if (response?.ok) return { service: new MeilisearchService({ host, apiKey }), uid: `bundles_${suffix}` };
    await delay(250);
  }
  throw new Error('Disposable Bundle Meilisearch did not start.');
}
