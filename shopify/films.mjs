#!/usr/bin/env node
/* Last build step: every film autoplays on scroll (muted, no press-play) and gets a small Pause/Play button.
 * Writes theme/assets/mf-films.js + .css (sources in shopify/films/), links them once from theme/layout/theme.liquid,
 * and refreshes dist/*-theme.zip so the upload file matches theme/ (needs the zip tool, like the generator).
 * Also links the PostHog page extras (heatmaps, replays, A/B tests; D-040) when shopify/films/posthog.json holds a
 * project key: copies films/mf-posthog.js to theme/assets and adds its config tag. When off, removes both tags and the asset.
 * Tests that compare theme.liquid with the generator's text pass it through withFilms() first.
 * Source: LoW90/mfo-mLintelligence portfolio/page-extras/films.mjs, installed by scripts/page-extras.mjs. */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const TAG = `{{ 'mf-films.css' | asset_url | stylesheet_tag }}\n<script src="{{ 'mf-films.js' | asset_url }}" defer></script>`;

/** This store's PostHog settings, or null when it has none or no valid key. */
export function posthogConfig(file = path.join(here, 'films', 'posthog.json')) {
  if (!fs.existsSync(file)) return null;
  let c;
  try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    console.warn('films.mjs: invalid PostHog configuration; switching off.');
    return null;
  }
  if (!c || typeof c !== 'object') return null;
  if (c.enabled !== true || !/^phc_[A-Za-z0-9]+$/.test(c.key || '') || !/^https:\/\/[a-z0-9.-]+$/.test(c.host || '') || !/^[a-z0-9-]+$/.test(c.site || '')) return null;
  if (typeof c.runtimeUrl !== 'string' || !/^https:\/\/[a-z0-9.-]+\/api\/public\/posthog-runtime$/.test(c.runtimeUrl)) return null;
  return {site: c.site, key: c.key, host: c.host, runtimeUrl: c.runtimeUrl};
}
export const posthogTag = c => `<script type="application/json" id="mf-posthog-config">${JSON.stringify(c)}</script>\n<script src="{{ 'mf-posthog.js' | asset_url }}" defer></script>`;

/** theme.liquid text with the films script (and, when configured, the PostHog extras) linked once, before </body>. */
export function withFilms(html, ph = posthogConfig()) {
  if (!html.includes('</body>')) throw new Error('films.mjs: no </body> in theme/layout/theme.liquid');
  // Reconcile generated tags on every build, not just on first enable.
  // Match only our own config element and Liquid asset link, including old duplicates.
  let out = html
    .replace(/<script\b(?=[^>]*\bid=["']mf-posthog-config["'])[^>]*>[\s\S]*?<\/script>[ \t]*\r?\n?/gi, '')
    .replace(/<script\b(?=[^>]*\bsrc="\{\{\s*'mf-posthog\.js'\s*\|\s*asset_url\s*\}\}")[^>]*>\s*<\/script>[ \t]*\r?\n?/gi, '');
  if (!out.includes("'mf-films.js'")) out = out.replace('</body>', `${TAG}\n</body>`);
  if (ph) out = out.replace('</body>', `${posthogTag(ph)}\n</body>`);
  return out;
}
export const isFilmsLayout = p => p.replace(/\\/g, '/').endsWith('layout/theme.liquid');

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const theme = path.join(here, 'theme');
  for (const f of ['mf-films.js', 'mf-films.css']) fs.copyFileSync(path.join(here, 'films', f), path.join(theme, 'assets', f));
  const ph = posthogConfig();
  const phAsset = path.join(theme, 'assets', 'mf-posthog.js');
  if (ph) fs.copyFileSync(path.join(here, 'films', 'mf-posthog.js'), phAsset);
  else fs.rmSync(phAsset, {force: true});
  const layout = path.join(theme, 'layout', 'theme.liquid');
  const html = fs.readFileSync(layout, 'utf8'), next = withFilms(html, ph);
  if (next !== html) fs.writeFileSync(layout, next);
  const dist = path.join(here, 'dist');
  for (const z of fs.existsSync(dist) ? fs.readdirSync(dist).filter(f => f.endsWith('-theme.zip')) : []) {
    try {
      fs.rmSync(path.join(dist, z), {force: true});
      execFileSync('zip', ['-qrX', path.join(dist, z), '.', '-x', '.*'], {cwd: theme});
    } catch (e) {
      // Never leave a partial archive or report success with an unsafe upload artifact.
      fs.rmSync(path.join(dist, z), {force: true});
      throw new Error(`films.mjs: could not refresh dist/${z} (${e.message}); rebuild before uploading.`);
    }
  }
}
