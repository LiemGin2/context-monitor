import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, 'dist');
fs.mkdirSync(distDir, { recursive: true });

// 1. Bundle MCP Server
await esbuild.build({
  entryPoints: [path.join(__dirname, 'src', 'server.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: path.join(distDir, 'server.mjs'),
  banner: {
    js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`,
  },
});

// 2. Bundle UI script in-memory and inline into single self-contained HTML
// IMPORTANT: Use a function replacer (or split/join) so `$` patterns in minified JS (like `$'` in Zod regexes) are never interpreted!
const uiResult = await esbuild.build({
  entryPoints: [path.join(__dirname, 'src', 'ui.ts')],
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
  minify: true,
  write: false,
});

const bundledJs = uiResult.outputFiles[0].text;
const safeInlineJs = bundledJs.replace(/<\/script>/gi, '<\\/script>');
const templateHtml = fs.readFileSync(path.join(__dirname, 'src', 'app.html'), 'utf8');
const placeholder = '<!-- __INLINE_SCRIPT__ -->';
if (!templateHtml.includes(placeholder)) {
  throw new Error('Missing placeholder <!-- __INLINE_SCRIPT__ --> in src/app.html');
}

const finalHtml = templateHtml.replace(placeholder, () => `<script>${safeInlineJs}</script>`);

// Verify extracted <script> parses cleanly as valid JavaScript
const scriptStart = finalHtml.indexOf('<script>') + '<script>'.length;
const scriptEnd = finalHtml.lastIndexOf('</script>');
const extractedJs = finalHtml.slice(scriptStart, scriptEnd);
new vm.Script(extractedJs);

if (finalHtml.includes(placeholder)) {
  throw new Error('Placeholder still present in built dist/app.html');
}

fs.writeFileSync(path.join(distDir, 'app.html'), finalHtml, 'utf8');
console.log('Built and verified dist/server.mjs and dist/app.html successfully.');
