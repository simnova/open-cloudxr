// Build from a trusted local OpenClinXR checkout. Keep the browser's single
// Three instance, but bundle Three into the worker (no document import map).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SELECTION } from './prepare-actors.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export function prepareStrands(source, check = false) {
  if (!source) throw Error('Supply the OpenClinXR checkout or OPENCLINXR_RUNTIME_CHECKOUT');
  const root = path.resolve(source);
  const assets = path.join(root, 'apps/ui-xr/public/generated-humanoids');
  const src = path.join(root, 'packages/openclinxr/xr-scene/src/strand-hair');
  const index = JSON.parse(readFileSync(path.join(assets, 'strand-hair.json')));
  const output = new Map();
  const roles = {};
  for (const [role, name] of Object.entries(SELECTION)) {
    const spec = index[name];
    if (spec?.file !== name.replace(/\.glb$/, '.cxrhair') ||
        spec?.headLocalToBone?.length !== 16 || !spec.headLocalToBone.every(Number.isFinite)) {
      throw Error('Invalid strand attachment for ' + name);
    }
    const bytes = readFileSync(path.join(assets, spec.file));
    if (bytes.toString('ascii', 0, 4) !== 'CXRH') throw Error('Invalid groom ' + name);
    roles[role] = { ...spec, sha256: createHash('sha256').update(bytes).digest('hex') };
    output.set('actors/' + spec.file, bytes);
  }
  const temp = mkdtempSync(path.join(tmpdir(), 'clinic-strands-'));
  try {
    for (const [entry, file] of [['attach-strand-hair','index'], ['strand-hair-worker','strand-hair-worker']]) {
      const dest = path.join(temp, file + '.js');
      execFileSync(path.join(root, 'node_modules/.bin/esbuild'), [
        path.join(src, entry + '.ts'), '--bundle', '--format=esm', '--target=es2022',
        '--minify', '--legal-comments=inline', '--outfile=' + dest,
        ...(file === 'index' ? ['--external:three'] : []),
      ], { cwd: root, stdio: 'inherit' });
      output.set('vendor/strand-hair/' + file + '.js', readFileSync(dest));
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  output.set('actors/strand-hair.json', Buffer.from(JSON.stringify(roles, null, 2) + '\n'));
  for (const [rel, bytes] of output) {
    const dest = path.join(here, 'public', rel);
    if (check) {
      if (!readFileSync(dest).equals(bytes)) throw Error('Stale strand file ' + rel);
    } else {
      mkdirSync(path.dirname(dest), {recursive:true});
      writeFileSync(dest, bytes);
    }
  }
  console.log('[strands] ' + (check ? 'verified' : 'installed') + ' renderer, worker and both grooms');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareStrands(process.argv.slice(2).find(a => a !== '--check') || process.env.OPENCLINXR_RUNTIME_CHECKOUT,
    process.argv.includes('--check'));
}
