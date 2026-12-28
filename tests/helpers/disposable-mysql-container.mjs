import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const execute = promisify(execFile);

/** Start a loopback-only disposable MySQL container owned by the current process. */
export async function startDisposableMysqlContainer({
  namePrefix = 'splice-test-mysql',
  password = 'local-test-only',
  image = 'mysql:8',
  publishPort,
} = {}) {
  const name = `${namePrefix}-${randomBytes(4).toString('hex')}`;
  const portBinding = publishPort ? `127.0.0.1:${publishPort}:3306` : '127.0.0.1::3306';
  await execute('docker', [
    'run',
    '--rm',
    '-d',
    '--name',
    name,
    '-e',
    `MYSQL_ROOT_PASSWORD=${password}`,
    '-e',
    'MYSQL_ROOT_HOST=%',
    '--tmpfs',
    '/var/lib/mysql',
    '-p',
    portBinding,
    image,
  ]);
  let port = publishPort;
  if (!port) {
    const { stdout } = await execute('docker', ['port', name, '3306/tcp']);
    port = Number(stdout.trim().split(':').at(-1));
    if (!Number.isInteger(port) || port <= 0) throw new Error(`Could not resolve published port for ${name}`);
  }
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      await execute('docker', [
        'exec',
        name,
        'mysqladmin',
        'ping',
        '-h',
        '127.0.0.1',
        `-p${password}`,
        '--silent',
      ]);
      return { name, port, password, stop: () => stopDisposableMysqlContainer(name) };
    } catch {
      await delay(500);
    }
  }
  await stopDisposableMysqlContainer(name);
  throw new Error(`Timed out waiting for MySQL in ${name}`);
}

export async function stopDisposableMysqlContainer(name) {
  try {
    await execute('docker', ['stop', '-t', '5', name]);
  } catch (error) {
    if (!/No such container|is not running/.test(String(error.stderr ?? error.message))) throw error;
  }
}