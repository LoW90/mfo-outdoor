'use strict';
// Runs the shared Python model worker (worker/mfo_worker) as a child process: one JSON request on
// stdin, one JSON result on stdout, a hard timeout and an output cap. The worker is optional. When
// Python or its pinned packages are missing, calls fail with 503 and everything else keeps working.
const {spawn} = require('node:child_process');
const {resolve} = require('node:path');
const {existsSync} = require('node:fs');
// Vendored storefronts carry the worker next to this file; this repository keeps it at the root.
const DEFAULT_DIR = existsSync(resolve(__dirname, 'worker')) ? resolve(__dirname, 'worker') : resolve(__dirname, '../../../worker');
const fail = (status, message) => Object.assign(Error(message), {status});

function createWorker({python = process.env.MFO_WORKER_PYTHON || 'python3', workerDir = process.env.MFO_WORKER_DIR || DEFAULT_DIR,
  command = null, timeoutMs = 120000, maxOutputBytes = 8 * 1048576} = {}) {
  // -E ignores PYTHON* variables and -s skips user site-packages, so only the pinned environment loads.
  const [file, ...args] = command || [python, '-E', '-s', '-m', 'mfo_worker'];
  function run(request) {
    return new Promise((done, reject) => {
      let child;
      try {
        child = spawn(file, args, {cwd: workerDir, stdio: ['pipe', 'pipe', 'pipe'], env: {PATH: process.env.PATH || '', PYTHONDONTWRITEBYTECODE: '1', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1'}});
      } catch { return reject(fail(503, 'The model worker is not installed')); }
      const out = []; let bytes = 0, settled = false, stderr = '';
      const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : done(value); };
      const timer = setTimeout(() => { child.kill('SIGKILL'); finish(fail(504, 'The model worker did not finish within ' + Math.round(timeoutMs / 1000) + ' s')); }, timeoutMs);
      child.on('error', () => finish(fail(503, 'The model worker is not installed')));
      child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > maxOutputBytes) { child.kill('SIGKILL'); finish(fail(502, 'The model worker returned too much output')); } else out.push(chunk); });
      child.stderr.on('data', chunk => { if (stderr.length < 2000) stderr += chunk; });
      child.on('close', code => {
        let value;
        try { value = JSON.parse(Buffer.concat(out).toString()); } catch {
          // A missing module (scikit-learn not installed) is unavailability, not a bad answer.
          return finish(/ModuleNotFoundError|No module named/.test(stderr) ? fail(503, 'The model worker runtime is not installed') : fail(502, 'The model worker returned no result'));
        }
        if (code === 2 && value && value.ok === false) return finish(fail(400, String(value.error)));
        if (code !== 0 || !value || value.ok !== true) return finish(fail(502, 'The model worker failed'));
        finish(null, value);
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(request));
    });
  }
  let cached = null;
  // Runtime check for gate G1: the pinned runtime answers and lists its families.
  async function version() {
    if (cached) return cached;
    try { const v = await run({op: 'version'}); cached = {available: true, runtime: v.runtime, families: v.families}; }
    catch (e) { return {available: false, reason: e.message}; }
    return cached;
  }
  return {run, version};
}
module.exports = {createWorker};
