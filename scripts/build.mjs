// Bundles the CLI into a single file so the GitHub Action runs without installing dependencies.
import { build } from 'esbuild';
import { chmod } from 'node:fs/promises';

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: false,
  legalComments: 'linked',
  // TypeScript and other CommonJS dependencies call require() for Node built-ins.
  banner: {
    js: [
      "import { createRequire as __rgCreateRequire } from 'node:module';",
      "import { fileURLToPath as __rgFileURLToPath } from 'node:url';",
      "import { dirname as __rgDirname } from 'node:path';",
      'const require = __rgCreateRequire(import.meta.url);',
      'const __filename = __rgFileURLToPath(import.meta.url);',
      'const __dirname = __rgDirname(__filename);',
    ].join(' '),
  },
  minifyWhitespace: true,
  minifySyntax: true,
  logLevel: 'info',
};

await build({ ...shared, entryPoints: ['src/cli.ts'], outfile: 'dist/cli.js' });
await build({ ...shared, entryPoints: ['src/action.ts'], outfile: 'dist/action.js' });
await chmod('dist/cli.js', 0o755);
