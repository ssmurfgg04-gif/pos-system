// A short low tone for a scan the till couldn't use (v1.16). Never throws:
// a till without sound must still sell.
export function beep(): void {
  try {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AC) return
    const ctx = new AC()
    const o = ctx.createOscillator()
    const g = ctx.createGain()
    o.type = 'square'
    o.frequency.value = 220
    g.gain.setValueAtTime(0.0001, ctx.currentTime)
    g.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.02)
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.28)
    o.connect(g)
    g.connect(ctx.destination)
    o.start()
    o.stop(ctx.currentTime + 0.3)
    window.setTimeout(() => { ctx.close().catch(() => {}) }, 600)
    if (navigator.vibrate) navigator.vibrate([40, 40, 40])
  } catch { /* no sound on this device */ }
}
