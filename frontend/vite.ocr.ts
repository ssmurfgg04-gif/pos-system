// The free invoice reader's three files (lib/invoiceReader.ts) come with the
// app, so a till reads invoices with no internet: the build copies them from
// node_modules to /ocr/. Tesseract is an open source reader (Apache 2.0).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'

const at = (p: string) => fileURLToPath(new URL(`./node_modules/${p}`, import.meta.url))
const FILES: Record<string, string> = {
  'worker.min.js': 'tesseract.js/dist/worker.min.js',
  'core.js': 'tesseract.js-core/tesseract-core-simd-lstm.wasm.js',
  'eng.traineddata.gz': '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
  'LICENSE.txt': 'tesseract.js-core/LICENSE',
}

export function ocrFiles(): Plugin {
  return {
    name: 'ledgerpos-ocr-files',
    generateBundle() {
      for (const [name, from] of Object.entries(FILES)) this.emitFile({ type: 'asset', fileName: `ocr/${name}`, source: readFileSync(at(from)) })
    },
    configureServer(server) {
      server.middlewares.use('/ocr', (req, res, next) => {
        const from = FILES[(req.url ?? '').replace(/^\//, '').replace(/\?.*$/, '')]
        if (!from) return next()
        res.setHeader('Content-Type', from.endsWith('.js') ? 'text/javascript' : 'application/octet-stream')
        res.end(readFileSync(at(from)))
      })
    },
  }
}
