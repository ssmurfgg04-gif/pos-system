// The free invoice reader, the one every till uses: everything happens on
// this device, with no key, no internet and no cost. The photo is cleaned up
// (invoicePrep), read by Tesseract, an open source reader that comes with the
// app (vite.ocr.ts), and its words are turned into items (invoiceText).

import type { InvoiceReading } from './api'
import { crop, Grey, resize, toGrey } from './invoicePrep'
import { readInvoiceText, Word } from './invoiceText'

/** Reads photos page by page. The two slow parts are passed in, so tests run
 *  the same steps without a browser. */
export async function readPages(
  photos: Grey[], prepare: (photo: Grey) => Grey | Promise<Grey>, recognise: (page: Grey) => Promise<Word[]>,
  progress: (part: number) => void = () => undefined,
): Promise<InvoiceReading | null> {
  const pages: Word[][] = []
  let first: Grey | null = null
  for (const [i, photo] of photos.entries()) {
    const page = await prepare(photo)
    first ??= page
    progress((i + 0.25) / photos.length)
    pages.push(await recognise(page))
    progress((i + 0.95) / photos.length)
  }
  const out = readInvoiceText(pages)
  if (out && !out.supplierName && first) {
    // A big shop name at the top is often passed over: look again, smaller.
    const again = await recognise(resize(crop(first, 0, Math.round(first.h * 0.3)), 0.5))
    const top = readInvoiceText([again.map((w) => ({ ...w, line: w.line - 1000, x0: w.x0 * 2, x1: w.x1 * 2, y0: w.y0 * 2, y1: w.y1 * 2 })).concat(pages[0]), ...pages.slice(1)])
    if (top?.supplierName) { out.supplierName = top.supplierName; out.supplierPhone ||= top.supplierPhone }
  }
  return out
}

/** Reads photos on this device. null = no items could be made out. */
export async function readOnDevice(files: File[], progress: (part: number) => void): Promise<InvoiceReading | null> {
  const { createWorker, PSM } = await import('tesseract.js')
  const base = new URL(`${import.meta.env.BASE_URL}ocr/`, window.location.href).href
  const cleaner = new Worker(new URL('./invoiceWorker.ts', import.meta.url), { type: 'module' })
  let failed: (e: Error) => void = () => undefined
  const crash = new Promise<never>((_, reject) => { failed = reject })
  crash.catch(() => undefined)
  cleaner.onerror = () => failed(new Error('photo clean-up stopped'))
  const starting = createWorker('eng', 1, {
    workerPath: `${base}worker.min.js`, corePath: `${base}core.js`, langPath: base.replace(/\/$/, ''),
    workerBlobURL: false, cacheMethod: 'none', errorHandler: () => failed(new Error('reader stopped')),
  })
  starting.catch(() => undefined)
  try {
    const engine = await Promise.race([starting, crash])
    // One block of rows, the way an invoice is laid out.
    await engine.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK })
    const clean = (g: Grey) => new Promise<Grey>((resolve) => {
      cleaner.onmessage = (e: MessageEvent<Grey>) => resolve(e.data)
      cleaner.postMessage(g, [g.px.buffer as ArrayBuffer])
    })
    const recognise = async (g: Grey): Promise<Word[]> => {
      // A plain grey picture (PGM): nothing to pack or unpack.
      const page = new Blob([`P5\n${g.w} ${g.h}\n255\n`, g.px as BlobPart])
      const { data } = await Promise.race([engine.recognize(page, {}, { blocks: true, text: false }), crash])
      return (data.blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines))
        .flatMap((l, line) => l.words.map((w) => ({ text: w.text, conf: w.confidence, line, ...w.bbox })))
    }
    const photos: Grey[] = []
    for (const f of files) photos.push(await decode(f))
    progress(0.05)
    return await readPages(photos, (g) => Promise.race([clean(g), crash]), recognise, progress)
  } finally {
    cleaner.terminate()
    // Frees its memory, also when it was still starting.
    starting.then((e) => e.terminate()).catch(() => undefined)
  }
}

async function decode(file: File): Promise<Grey> {
  const bmp = await createImageBitmap(file)
  const canvas = document.createElement('canvas')
  canvas.width = bmp.width
  canvas.height = bmp.height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('no canvas')
  ctx.drawImage(bmp, 0, 0)
  bmp.close()
  return toGrey(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height)
}
