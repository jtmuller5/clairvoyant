import * as esbuild from 'esbuild'
import { cpSync, mkdirSync, readdirSync } from 'node:fs'
import { icons } from 'lucide'

const common = { bundle: true, format: 'cjs', platform: 'node', target: 'node20', sourcemap: true }

// Excalifont's Latin subset, for the panel's diagrams. Diagram labels are ASCII.
const fonts = 'node_modules/@excalidraw/excalidraw/dist/prod/fonts/Excalifont'
const latin = readdirSync(fonts).find((f) => f === 'Excalifont-Regular-a88b72a24fb54c9f94e3b5fdaa7481c9.woff2')
if (!latin) throw new Error('Excalifont Latin subset not found; check the @excalidraw/excalidraw version')
mkdirSync('dist/webview', { recursive: true })
cpSync(`${fonts}/${latin}`, 'dist/webview/Excalifont.woff2')
// Excalidraw's PNG export loads its fonts from EXCALIDRAW_ASSET_PATH, under fonts/.
cpSync(fonts, 'dist/webview/fonts/Excalifont', { recursive: true })

await Promise.all([
  esbuild.build({ ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', external: ['vscode'], define: { LUCIDE_ICONS: JSON.stringify(Object.keys(icons).join(' ')) } }),
  esbuild.build({ ...common, entryPoints: ['src/bridge.ts'], outfile: 'dist/bridge.js', banner: { js: '#!/usr/bin/env node' } }),
  esbuild.build({
    entryPoints: ['src/webview/diagram.ts'],
    outfile: 'dist/webview/diagram.js',
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"', 'process.env.IS_PREACT': '"false"', 'import.meta.env': '{}' },
    conditions: ['production'],
    loader: { '.woff2': 'empty', '.css': 'empty' },
    logLevel: 'warning'
  }),
  // The map tab's own script. It draws through diagram.js, loaded beside it.
  esbuild.build({
    entryPoints: ['src/webview/map.ts'],
    outfile: 'dist/webview/map.js',
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    minify: true,
    logLevel: 'warning'
  }),
  // The UI map tab's script.
  esbuild.build({
    entryPoints: ['src/webview/ui.ts'],
    outfile: 'dist/webview/ui.js',
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    minify: true,
    logLevel: 'warning'
  })
])
