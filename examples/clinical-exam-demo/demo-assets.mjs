// Verify the entire distribution before staging it. Generated public files
// are replaceable, while assets/ is always read-only at runtime.
import { readFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { SELECTION } from './prepare-actors.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const hashes = JSON.parse(readFileSync(join(root,'assets/sha256.json')));
const check = process.argv.includes('--check');
const outputs = Object.fromEntries(Object.entries(SELECTION).map(([role,file])=>['actors/'+file,'actors/'+role+'.glb']));
const files = Object.entries(hashes).map(([rel,hash])=>{
  const from = join(root,'assets',rel);
  const to = join(root,'public',outputs[rel] || rel.replace(/^equipment\//,'xr-assets/medical-equipment/').replace(/^strands\//,'vendor/strand-hair/'));
  for (const path of check ? [from, to] : [from]) {
    if (createHash('sha256').update(readFileSync(path)).digest('hex') !== hash)
      throw Error('Asset does not match the pinned revision: '+path+'. Restore assets/ and run make demo-setup.');
  }
  return {from,to,actor:!!outputs[rel]};
});
if (!check) {
  for (const {from,to,actor} of files) {
    if (actor) continue;
    mkdirSync(dirname(to),{recursive:true});
    copyFileSync(from,to);
  }
  execFileSync(process.execPath,['prepare-actors.mjs','--src',join(root,'assets/actors')],{cwd:root,stdio:'inherit'});
}
console.log('[assets] '+files.length+' pinned demo files '+(check?'verified':'staged'));
