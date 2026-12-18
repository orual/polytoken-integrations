import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installCli } from './dist/installCli.js';

const target = process.argv[2];
if (!target || process.argv.length !== 3) {
  throw Error('Usage: npm run test:compat -- latest|stable|/path/to/polytoken');
}
if (process.platform !== 'linux') throw Error('The daemon integration suite requires Linux.');

const dir = await mkdtemp(join(tmpdir(), 'polytoken-compat-'));
try {
  const cli = join(dir, 'polytoken');
  if (target === 'latest' || target === 'stable') {
    const version = await installCli(cli, AbortSignal.timeout(300_000), target);
    console.log(`Testing ${target}: ${version}`);
  } else {
    await symlink(await realpath(target), cli);
    console.log(`Testing local build: ${target}`);
  }
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  execFileSync(cli, ['--version'], { env, stdio: 'inherit' });
  execFileSync(process.execPath, ['--test', 'test/crash.mjs'], { env, stdio: 'inherit' });
} finally {
  await rm(dir, { recursive: true, force: true });
}
