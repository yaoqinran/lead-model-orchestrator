import { build } from 'esbuild'

await Promise.all([
  build({
    entryPoints: ['src/index.ts'], outfile: 'lib/index.js', bundle: true,
    platform: 'node', target: 'node24', format: 'esm', packages: 'external',
  }),
  build({
    entryPoints: ['src/client.ts'], outfile: 'lib/client.js', bundle: true,
    platform: 'browser', target: 'chrome135', format: 'iife',
  }),
])
