/* eslint-disable no-console */
// installs the packed tarball into an empty project so only what consumers get from npm
// is available, then type-checks tests/package/isolated.ts under three module
// resolutions, loads tests/package/exports.json via import() and require(), and runs
// `--version` for every package.json "bin".

import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const expected = JSON.parse(
  readFileSync(path.join(root, 'tests', 'package', 'exports.json'), 'utf8'),
);
const tsc = path.join(root, 'node_modules', '.bin', 'tsc');
const dir = mkdtempSync(path.join(tmpdir(), 'tarball-consumer-'));
const run = (cmd, args, cwd = dir) =>
  execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const firstLine = (text) => `${text}`.trim().split('\n')[0];
const errorLine = (text) =>
  `${text}`
    .split('\n')
    .find((l) => /^\w*Error: /.test(l))
    ?.trim() ?? firstLine(text);

const failures = [];
try {
  run('npm', ['pack', '--pack-destination', dir], root);
  const tarball = readdirSync(dir).find((f) => f.endsWith('.tgz'));
  writeFileSync(path.join(dir, 'package.json'), '{"type":"module","private":true}');
  // packages a realistic consumer already has, listed in tests/package/consumer-dev-deps.json
  const extrasFile = path.join(root, 'tests', 'package', 'consumer-dev-deps.json');
  const extras = existsSync(extrasFile)
    ? JSON.parse(readFileSync(extrasFile, 'utf8'))
    : [];
  run('npm', ['install', '--no-audit', '--no-fund', `./${tarball}`, ...extras]);
  cpSync(
    path.join(root, 'tests', 'package', 'isolated.ts'),
    path.join(dir, 'app.ts'),
  );

  for (const [module, resolution] of [
    ['node16', 'node16'],
    ['esnext', 'bundler'],
    ['commonjs', 'node10'],
  ]) {
    try {
      run(tsc, [
        '--noEmit',
        '--strict',
        '--target',
        'es2022',
        '--module',
        module,
        '--moduleResolution',
        resolution,
        'app.ts',
      ]);
    } catch (err) {
      failures.push(
        `tsc (moduleResolution ${resolution}): ${firstLine(err.stdout)}`,
      );
    }
  }

  // values go in through env so nothing from package.json is spliced into the code
  const check = `const missing = JSON.parse(process.env.EXPECTED).filter((n) => typeof m[n] !== 'function');
    if (missing.length) throw new Error('missing exports: ' + missing.join(', '));`;
  const env = { ...process.env, PKG: pkg.name, EXPECTED: JSON.stringify(expected) };
  for (const [label, code] of [
    ['import', `import(process.env.PKG).then((m) => { ${check} })`],
    ['require', `const m = require(process.env.PKG); ${check}`],
  ]) {
    try {
      execFileSync('node', ['--input-type=commonjs', '-e', code], {
        cwd: dir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      failures.push(`${label}(): ${errorLine(err.stderr)}`);
    }
  }

  for (const bin of Object.keys(pkg.bin ?? {})) {
    try {
      const out = run(path.join(dir, 'node_modules', '.bin', bin), [
        '--version',
      ]).trim();
      if (out !== pkg.version) failures.push(`${bin} --version printed "${out}"`);
    } catch (err) {
      failures.push(`${bin} --version: ${firstLine(err.stderr || err.message)}`);
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`✖ tarball verification failed (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('✔ tarball verification passed');
