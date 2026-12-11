import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import { assets } from '../gulpfile.mjs';

test('production assets task preserves the homepage JPEG and CSS byte for byte', async () => {
  const root = resolve('.');
  const fixture = await mkdtemp('/tmp/splice-homepage-assets-');
  const paths = ['images/splice1.jpg', 'css/style.css'];
  try {
    for (const path of paths) {
      const directory = path.split('/')[0];
      await mkdir(join(fixture, 'src/public', directory), { recursive: true });
      await copyFile(join(root, 'src/public', path), join(fixture, 'src/public', path));
    }
    // Exercise the actual production task in an isolated directory. No application
    // startup, database access, or writes to the existing build are needed.
    process.chdir(fixture);
    const stream = assets();
    stream.resume();
    await finished(stream);
    for (const path of paths) {
      assert.deepEqual(
        await readFile(join(fixture, 'dist/public', path)),
        await readFile(join(root, 'src/public', path)),
        path,
      );
    }
  } finally {
    process.chdir(root);
    await rm(fixture, { recursive: true, force: true });
  }
});
