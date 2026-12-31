// Cleaning up a photo takes a few seconds on a slow phone. Here it does so
// without freezing the screen.
import { Grey, prepare } from './invoicePrep'

self.onmessage = (e: MessageEvent<Grey>) => {
  const out = prepare(e.data)
  ;(self as unknown as { postMessage(m: Grey, t: Transferable[]): void }).postMessage(out, [out.px.buffer as ArrayBuffer])
}
