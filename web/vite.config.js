import {defineConfig} from 'vite'
export default defineConfig({
  build:{
    license:{fileName:'THIRD_PARTY.md'},
    chunkSizeWarningLimit:1200,
    assetsInlineLimit:0
  }
})
