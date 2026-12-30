// Runs internal/urlbridge/webxr_shim.js under its own file name, so stack traces
// and the coverage report name its lines.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const shimURL = new URL('../../urlbridge/webxr_shim.js', import.meta.url);
export const shimSrc = fs.readFileSync(fileURLToPath(shimURL), 'utf8');
export const runShim = () => vm.compileFunction(shimSrc, [], { filename: shimURL.href })();
