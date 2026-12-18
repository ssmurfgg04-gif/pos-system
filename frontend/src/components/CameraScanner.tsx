// CameraScanner — reads barcodes with the phone camera (v1.15, item 13).
// Stays open so the cashier can scan item after item; each new code goes
// to onCode, which adds it to the sale exactly like a handheld scanner.

import { useEffect, useRef, useState } from 'react'
import { Button, Modal } from './ui'
import { barcodeDetectorCtor, cameraErrorText, createScanGate, pickFormats } from '../lib/cameraScan'

export function CameraScanner({ open, onClose, onCode }: {
  open: boolean
  onClose: () => void
  /** Return a short line to show under the picture (the item added, or
   *  "Unknown barcode"). */
  onCode: (code: string) => string
}) {
  const video = useRef<HTMLVideoElement>(null)
  const [error, setError] = useState('')
  const [last, setLast] = useState('')
  const cb = useRef(onCode)
  cb.current = onCode

  useEffect(() => {
    if (!open) return
    setError('')
    setLast('')
    let stream: MediaStream | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    const gate = createScanGate()
    const start = async () => {
      const Ctor = barcodeDetectorCtor()
      if (!Ctor) {
        setError('This device cannot read barcodes with its camera.')
        return
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        })
      } catch (e) {
        setError(cameraErrorText(e))
        return
      }
      if (stopped) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      const v = video.current
      if (!v) return
      v.srcObject = stream
      await v.play().catch(() => undefined)
      const detector = new Ctor({ formats: await pickFormats(Ctor) })
      const tick = async () => {
        if (stopped) return
        try {
          if (v.readyState >= 2) {
            const found = await detector.detect(v)
            for (const f of found) {
              const code = gate(f.rawValue)
              if (code) {
                if (navigator.vibrate) navigator.vibrate(20)
                setLast(cb.current(code))
              }
            }
          }
        } catch {
          // a dropped frame; try the next one
        }
        timer = setTimeout(tick, 180)
      }
      tick()
    }
    start()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      stream?.getTracks().forEach((t) => t.stop())
      if (video.current) video.current.srcObject = null
    }
  }, [open])

  return (
    <Modal open={open} onClose={onClose} title="Scan with camera" footer={<Button onClick={onClose}>Done</Button>}>
      {error ? (
        <p className="text-[14px] text-danger" role="alert">{error}</p>
      ) : (
        <div className="space-y-2">
          <div className="relative rounded-input overflow-hidden bg-black aspect-[4/3]">
            <video ref={video} className="w-full h-full object-cover" playsInline muted />
            <div className="absolute inset-x-8 top-1/2 h-0.5 bg-danger/80" aria-hidden />
          </div>
          <p className="text-[13px] text-ink-muted" aria-live="polite" data-testid="camera-last">
            {last || 'Point the camera at a barcode. Each item is added to the sale.'}
          </p>
        </div>
      )}
    </Modal>
  )
}
