import { markdownParserAliases } from './config/build-plugins/markdown-parser-exports.ts'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import { Features } from 'lightningcss'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { createKatexWoff2OnlyPlugin } from './config/build-plugins/katex-woff2-only.ts'
import { createRendererCssSupportedFallbacksPlugin } from './config/build-plugins/renderer-css-supported-fallbacks.ts'
import { createMinifyLocaleJsonPlugin } from './config/build-plugins/minify-locale-json.ts'
import { createPdfjsViewerAssetsPlugin } from './config/build-plugins/pdfjs-viewer-assets.ts'
import { createInlinedWasmAssetsPlugin } from './config/build-plugins/inlined-wasm-assets.ts'
import { createPierreHighlightsCoreAliasPlugin } from './config/build-plugins/pierre-highlights-core-alias.ts'
import { createPierreDiffsShikiStubPlugin } from './config/build-plugins/pierre-diffs-shiki-stub.ts'
import {
  ignoreIneffectiveDynamicImport,
  RENDERER_CHUNK_SIZE_WARNING_LIMIT_KB
} from './config/build-plugins/rollup-warning-filter.ts'
import { reactPluginOptions } from './config/build-plugins/react-compiler.ts'
import { createDarkBuildMarkerPlugin } from './config/build-plugins/dark-build-marker.ts'

const { darkBuildDefines }: { darkBuildDefines: () => Record<string, string> } = createRequire(
  import.meta.url
)('./config/dark-build-switches.cjs')

export default defineConfig({
  root: resolve('src/renderer'),
  css: { lightningcss: { exclude: Features.DirSelector } },
  cacheDir: resolve('.cache/vite/web'),
  base: './',
  plugins: [
    createDarkBuildMarkerPlugin(),
    react(reactPluginOptions()),
    tailwindcss(),
    createRendererCssSupportedFallbacksPlugin(),
    createKatexWoff2OnlyPlugin(),
    createMinifyLocaleJsonPlugin(),
    createPdfjsViewerAssetsPlugin(),
    createInlinedWasmAssetsPlugin({ keepInlined: ['pierre-highlights-emitter'] }),
    createPierreHighlightsCoreAliasPlugin(),
    createPierreDiffsShikiStubPlugin()
  ],
  define: {
    ORCA_BUILD_COMMIT: JSON.stringify('orch-v2-orca-web'),
    ...darkBuildDefines()
  },
  resolve: {
    alias: {
      ...markdownParserAliases,
      '@xterm/addon-ligatures': resolve(
        'node_modules/@xterm/addon-ligatures/lib/addon-ligatures.js'
      ),
      '@renderer': resolve('src/renderer/src'),
      '@': resolve('src/renderer/src'),
      '#shared': resolve('src/shared')
    }
  },
  build: {
    outDir: resolve('../orch/runtime/page/dist'),
    emptyOutDir: true,
    reportCompressedSize: false,
    chunkSizeWarningLimit: RENDERER_CHUNK_SIZE_WARNING_LIMIT_KB,
    target: 'es2022',
    cssTarget: ['chrome111', 'safari16.4', 'firefox128'],
    rollupOptions: {
      input: resolve('src/renderer/index.html'),
      onwarn: ignoreIneffectiveDynamicImport,
      output: { charset: 'ascii' }
    }
  },
  worker: {
    format: 'es',
    plugins: () => [createInlinedWasmAssetsPlugin(), createPierreDiffsShikiStubPlugin()],
    rollupOptions: {
      output: { charset: 'ascii' }
    }
  }
})
