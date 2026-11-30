/** Bundle the canonical learning files into each existing entrypoint. No dependency on a CDN. */
import {readFileSync, writeFileSync} from 'node:fs';
import {resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '..');
const config = JSON.parse(readFileSync(resolve(here, 'config.json'), 'utf8'));
const start = '/* MFO_INTERNAL_LEARNING_START */', end = '/* MFO_INTERNAL_LEARNING_END */';
const bundle = `${start}\n${readFileSync(resolve(here, 'core.cjs'), 'utf8')}\n${readFileSync(resolve(here, 'browser.js'), 'utf8')}\nglobalThis.installMFOInternalLearning(${JSON.stringify(config.browser)});\n${end}\n`;
const prepend = source => {
  const strict = source.match(/^(\s*(?:'use strict'|"use strict");(?:\r?\n)?)/);
  return strict ? strict[0] + bundle + source.slice(strict[0].length) : bundle + source;
};
let different = false;
for (const relative of config.entrypoints) {
  const file = resolve(root, relative), original = readFileSync(file, 'utf8');
  let updated;
  if (original.includes(start)) {
    if (original.split(start).length !== 2 || original.split(end).length !== 2) throw Error('Ambiguous bundle markers: ' + relative);
    updated = original.slice(0, original.indexOf(start)) + bundle + original.slice(original.indexOf(end) + end.length).replace(/^\n/, '');
  } else if (relative.endsWith('.html')) {
    if (!original.includes('<script>')) throw Error('Inline entry script not found: ' + relative);
    updated = original.replace(/<script>([\s\S]*?)<\/script>/, (_, source) => '<script>' + prepend(source) + '</script>');
  } else updated = prepend(original);
  if (original !== updated) {
    different = true;
    if (!process.argv.includes('--check')) writeFileSync(file, updated);
    else console.error('Learning bundle needs sync: ' + relative);
  }
}
if (different && process.argv.includes('--check')) process.exitCode = 1;
