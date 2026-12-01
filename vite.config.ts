import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'

const root = fileURLToPath(new URL('.', import.meta.url))
const wasmPkg =
  '/Users/jimmygu/Workspace/01.Dapdap/noir/noir-wallet-near-private/packages/extension/src/lib/wasm-pkg'

const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  // WKWebView 不承认 credentialless，只有 require-corp 会让 Telegram 进入跨源隔离。
  'Cross-Origin-Embedder-Policy': 'require-corp',
}

// 胶水里的 Window 标识符在 Worker 全局不存在。当前包把 instanceof 包在 try 里，
// 这里仍改成 globalThis，避免 rayon 子 Worker 在打包后直接抛 ReferenceError。
const WASM_WINDOW_ACCESSOR =
  /typeof window(?:\s*===\s*['"]undefined['"]|\s*>\s*['"]u['"])\s*\?\s*null\s*:\s*window/g
const WASM_WINDOW_INSTANCE_CHECK = /instanceof Window/g

function adaptWasmWindowGlobals(): Plugin {
  return {
    name: 'adapt-wasm-window-globals',
    transform(code) {
      if (!code.includes('webvotingsession_discoverRounds')) return null
      if (
        code.includes('globalThis.window??null') &&
        code.includes('instanceof globalThis.Window')
      ) {
        return null
      }
      const hasWindowAccessor = WASM_WINDOW_ACCESSOR.test(code)
      WASM_WINDOW_ACCESSOR.lastIndex = 0
      const hasWindowInstanceCheck = WASM_WINDOW_INSTANCE_CHECK.test(code)
      WASM_WINDOW_INSTANCE_CHECK.lastIndex = 0
      if (!hasWindowAccessor || !hasWindowInstanceCheck) return null
      return {
        code: code
          .replace(WASM_WINDOW_ACCESSOR, 'globalThis.window??null')
          .replace(WASM_WINDOW_INSTANCE_CHECK, 'instanceof globalThis.Window'),
        map: null,
      }
    },
  }
}

function applyIsolation(server: { middlewares: { use: Function } }) {
  server.middlewares.use((_req: unknown, res: { setHeader: (name: string, value: string) => void }, next: () => void) => {
    for (const [name, value] of Object.entries(isolationHeaders)) res.setHeader(name, value)
    next()
  })
}

export default defineConfig({
  resolve: {
    alias: [{ find: '@zcash-wasm', replacement: wasmPkg }],
  },
  optimizeDeps: {
    exclude: ['@zcash-wasm/zcash_wallet_wasm.js'],
  },
  worker: {
    format: 'es',
    plugins: () => [adaptWasmWindowGlobals()],
  },
  build: {
    assetsInlineLimit: 0,
    target: 'es2022',
    sourcemap: false,
  },
  plugins: [
    {
      name: 'cross-origin-isolation',
      configureServer: applyIsolation,
      configurePreviewServer: applyIsolation,
    },
  ],
  server: {
    host: '127.0.0.1',
    port: 5193,
    strictPort: true,
    headers: isolationHeaders,
    // Cloudflare Tunnel 的 Host 不是 localhost，否则 Vite 会直接 403。
    allowedHosts: ['.trycloudflare.com'],
    // 已提交的 WASM 包在本仓库目录之外，开发服务器默认会拒绝读取。
    fs: {
      allow: [root, path.dirname(wasmPkg)],
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 5194,
    strictPort: true,
    headers: isolationHeaders,
  },
})
