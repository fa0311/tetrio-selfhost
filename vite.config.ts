import { defineConfig } from 'vite-plus'

export default defineConfig({
  fmt: { semi: false, singleQuote: true },
  pack: {
    entry: ['src/index.ts', 'src/headless.ts', 'src/headless-rpc-cli.ts'],
    dts: true,
    format: ['esm'],
    sourcemap: true,
  },
})
