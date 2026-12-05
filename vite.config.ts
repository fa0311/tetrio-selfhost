import { defineConfig } from 'vite-plus'

export default defineConfig({
  fmt: { semi: false, singleQuote: true },
  pack: {
    entry: {
      index: 'apps/web/src/index.ts',
      headless: 'packages/headless/src/headless.ts',
      'patch-worker': 'packages/frontend-proxy/src/patch-worker.ts',
      'headless-rpc-cli': 'apps/headless-rpc/src/headless-rpc-cli.ts',
    },
    deps: { neverBundle: ['bun:sqlite'], alwaysBundle: [/^@tetrio-selfhost\//] },
    dts: { eager: true },
    format: ['esm'],
    sourcemap: true,
  },
})
