// Gets a phone photo of an invoice ready for the free reader on the till
// (lib/invoiceReader.ts). That reader is good at flat black print on white
// and poor at everything a real photo has, so this takes out:
//
//   shadows and uneven light   divide by the brightness of the paper around
//   the table under the paper  whiten what is not the sheet
//   tilt, angle and curl       find the curve that makes the rows level
//   the lines of a table       whiten them; they are read as letters otherwise
//
// Plain arrays in and out, no canvas, so it runs in a worker and in tests.

export interface Grey { w: number; h: number; px: Uint8Array | Uint8ClampedArray }

/** Text this tall (capital letters, in pixels) reads best. */
const CAPITAL = 30

export function toGrey(rgba: Uint8ClampedArray, w: number, h: number): Grey {
  const px = new Uint8Array(w * h)
  for (let i = 0, j = 0; i < px.length; i++, j += 4) px[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8
  return { w, h, px }
}

/** The whole clean-up. The result is taller or wider than the photo when its
 *  print was small. */
export function prepare(photo: Grey): Grey {
  const flat = trim(evenLight(photo))
  let level = trim(upright(levelRows(flat, threshold(flat))))
  const capital = eraseLines(level, threshold(level))
  // Once more without the table lines, which can hide a tilt in the words.
  level = levelRows(level, threshold(level))
  eraseLines(level, threshold(level))
  const k = Math.min(2.5, Math.max(0.6, CAPITAL / capital))
  return Math.abs(k - 1) < 0.12 ? level : resize(level, k)
}

/** Paper becomes white and print dark wherever the shadow falls; whatever is
 *  not the sheet of paper becomes white too. */
export function evenLight({ w, h, px }: Grey): Grey {
  const S = 16
  const gw = Math.ceil(w / S), gh = Math.ceil(h / S)
  let paper = new Float32Array(gw * gh)
  const hist = new Uint32Array(256)
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    hist.fill(0)
    let n = 0
    for (let y = gy * S; y < Math.min(h, gy * S + S); y += 2) for (let x = gx * S; x < Math.min(w, gx * S + S); x += 2) { hist[px[y * w + x]]++; n++ }
    let left = n * 0.15, v = 255
    while (v > 0 && (left -= hist[v]) > 0) v--
    paper[gy * gw + gx] = v
  }
  const sheet = findSheet(paper, gw, gh)
  paper = blur3(grow(paper, gw, gh, 2), gw, gh)
  const out = new Uint8Array(w * h).fill(255)
  const tone = new Uint32Array(256)
  let n = 0
  for (let y = 0; y < h; y++) {
    const fy = Math.min(gh - 1, Math.max(0, (y + 0.5) / S - 0.5)), y0 = Math.min(gh - 1, Math.floor(fy)), y1 = Math.min(gh - 1, y0 + 1), ty = fy - y0
    const cell = Math.min(gh - 1, (y / S) | 0) * gw
    for (let x = 0; x < w; x++) {
      if (sheet && !sheet[cell + ((x / S) | 0)]) continue
      const fx = Math.min(gw - 1, Math.max(0, (x + 0.5) / S - 0.5)), x0 = Math.floor(fx), x1 = Math.min(gw - 1, x0 + 1), tx = fx - x0
      const a = paper[y0 * gw + x0] * (1 - tx) + paper[y0 * gw + x1] * tx
      const b = paper[y1 * gw + x0] * (1 - tx) + paper[y1 * gw + x1] * tx
      const v = Math.min(255, (px[y * w + x] / Math.max(24, a * (1 - ty) + b * ty)) * 255) | 0
      out[y * w + x] = v
      tone[v]++
      n++
    }
  }
  // How dark is the print? Black ink is near 40; a carbon copy or an old till
  // slip can be 150, hardly darker than the paper. Stretch it to full black.
  let ink = 0
  for (let left = n * 0.02; ink < 175 && (left -= tone[ink]) > 0;) ink++
  const from = Math.max(40, ink), to = 255 - (255 - from) * 0.23, k = 255 / (to - from)
  const flat: Grey = { w, h, px: k > 2 ? soften(out, w, h) : out }
  for (let i = 0; i < flat.px.length; i++) flat.px[i] = Math.max(0, Math.min(255, (flat.px[i] - from) * k))
  return flat
}

/** Evens out grain, which the stretch would turn into specks. */
function soften(px: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(px)
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x
    out[i] = (px[i] * 4 + (px[i - 1] + px[i + 1] + px[i - w] + px[i + w]) * 2 + px[i - w - 1] + px[i - w + 1] + px[i + w - 1] + px[i + w + 1]) >> 4
  }
  return out
}

function grow(a: Float32Array, w: number, h: number, r: number): Float32Array<ArrayBuffer> {
  const pass = (src: Float32Array, dx: number, dy: number) => {
    const out = new Float32Array(src.length)
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let m = 0
      for (let d = -r; d <= r; d++) {
        const xx = x + d * dx, yy = y + d * dy
        if (xx >= 0 && yy >= 0 && xx < w && yy < h) m = Math.max(m, src[yy * w + xx])
      }
      out[y * w + x] = m
    }
    return out
  }
  return pass(pass(a, 1, 0), 0, 1)
}

function blur3(a: Float32Array, w: number, h: number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(a.length)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy
      if (xx >= 0 && yy >= 0 && xx < w && yy < h) { s += a[yy * w + xx]; n++ }
    }
    out[y * w + x] = s / n
  }
  return out
}

/** The biggest bright patch, when the photo plainly has a sheet on something
 *  darker; null when the paper fills the picture. Works on the coarse
 *  brightness map. A shadow across the sheet is a slope, the edge of the
 *  sheet is a step, so the patch grows across small steps only. */
function findSheet(paper: Float32Array, w: number, h: number): Uint8Array | null {
  const seen = new Int32Array(w * h)
  let best = 0, bestScore = 0, id = 0
  const stack: number[] = []
  for (let s = 0; s < seen.length; s++) {
    if (seen[s]) continue
    id++
    let n = 0, sum = 0
    seen[s] = id
    stack.push(s)
    while (stack.length) {
      const i = stack.pop()!, x = i % w, y = (i / w) | 0
      n++
      sum += paper[i]
      for (const [xx, yy] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue
        const j = yy * w + xx
        if (!seen[j] && Math.abs(paper[j] - paper[i]) < 0.075 * Math.max(paper[i], paper[j])) { seen[j] = id; stack.push(j) }
      }
    }
    const score = n * (sum / n)
    if (score > bestScore) { bestScore = score; best = id }
  }
  const mask = new Uint8Array(w * h)
  let n = 0, inside = 0, outside = 0
  for (let i = 0; i < mask.length; i++) if (seen[i] === best) { mask[i] = 1; n++; inside += paper[i] } else outside += paper[i]
  const rest = mask.length - n
  if (rest < mask.length * 0.03 || n < mask.length * 0.15) return null
  if (outside / rest > (inside / n) * 0.85) return null // as bright as the paper: probably paper
  // Fill holes (dark print, a stamp): between the sheet's own edges per row and column.
  const row = new Uint8Array(mask.length), col = new Uint8Array(mask.length)
  for (let y = 0; y < h; y++) { let a = -1, b = -1; for (let x = 0; x < w; x++) if (mask[y * w + x]) { if (a < 0) a = x; b = x } for (let x = a; x >= 0 && x <= b; x++) row[y * w + x] = 1 }
  for (let x = 0; x < w; x++) { let a = -1, b = -1; for (let y = 0; y < h; y++) if (mask[y * w + x]) { if (a < 0) a = y; b = y } for (let y = a; y >= 0 && y <= b; y++) col[y * w + x] = 1 }
  // One cell in from the edge, where the table shows through.
  for (let i = 0; i < mask.length; i++) mask[i] = row[i] & col[i]
  const out = new Uint8Array(mask.length)
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x
    out[i] = mask[i] & mask[i - 1] & mask[i + 1] & mask[i - w] & mask[i + w]
  }
  return out
}

/** Cuts away empty edges, so the curves below are fitted to print only and
 *  there is less to read. */
function trim(img: Grey): Grey {
  const { w, h, px } = img, ink = threshold(img)
  const cols = new Uint32Array(w), rows = new Uint32Array(h)
  let n = 0
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink[y * w + x]) { cols[x]++; rows[y]++; n++ }
  if (n < 500) return img
  const ends = (a: Uint32Array) => {
    let i = 0, j = a.length - 1
    for (let s = 0; s + a[i] < n * 0.0005; i++) s += a[i]
    for (let s = 0; s + a[j] < n * 0.0005; j--) s += a[j]
    return [Math.max(0, i - 40), Math.min(a.length, j + 41)]
  }
  const [x0, x1] = ends(cols), [y0, y1] = ends(rows)
  const out = new Uint8Array((x1 - x0) * (y1 - y0))
  for (let y = y0; y < y1; y++) out.set(px.subarray(y * w + x0, y * w + x1), (y - y0) * (x1 - x0))
  return { w: x1 - x0, h: y1 - y0, px: out }
}

function threshold({ px }: Grey): Uint8Array {
  const out = new Uint8Array(px.length)
  for (let i = 0; i < px.length; i++) out[i] = px[i] < 150 ? 1 : 0
  return out
}

/** Moves every column of the picture up or down so rows of print are level.
 *  How far is a smooth surface (tilt, tilt that changes down the page, and a
 *  bend); the best one is where the rows are sharpest: full lines of print
 *  with clean gaps between them. */
export function levelRows(img: Grey, dark: Uint8Array, lean = false): Grey {
  const { w, h, px } = img
  // Print only: rough patches and long lines would outvote it.
  const pts: number[] = []
  const step = Math.max(1, Math.round(Math.sqrt((w * h) / 1.2e6)))
  for (let y = 1; y < h - 1; y += step) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x
    if (dark[i] && !dark[i - w]) pts.push(i) // top edges
  }
  if (pts.length < 200) return img
  const every = Math.max(1, Math.floor(pts.length / 24000))
  const u: number[] = [], v: number[] = [], yy: number[] = []
  for (let k = 0; k < pts.length; k += every) {
    const x = pts[k] % w, y = (pts[k] / w) | 0
    u.push((x / w) * 2 - 1); v.push((y / h) * 2 - 1); yy.push(y)
  }
  const bin = Math.max(2, h / 900)
  const len = Math.ceil((h * 2) / bin) + 4
  // Two scores. Across the whole width, rows must line up; but rows one apart
  // line up nearly as well, so each narrow band must be level by itself too.
  const BANDS = 8
  const band = u.map((a) => Math.min(BANDS - 1, Math.floor(((a + 1) / 2) * BANDS)))
  const hist = new Float32Array(len), local = new Float32Array(len * BANDS)
  // shift = tilt·u + twist·u·v + bend·u² + bendChange·u²·v + s·u³ + twistChange·u·v²
  const sharp = (c: number[], whole: boolean) => {
    hist.fill(0)
    local.fill(0)
    for (let k = 0; k < u.length; k++) {
      const a = u[k], b = v[k]
      const y = (yy[k] + c[0] * a + c[1] * a * b + c[2] * a * a + c[3] * a * a * b + c[4] * a * a * a + c[5] * a * b * b + h / 2) / bin
      if (y >= 0 && y < len - 1) {
        const f = y | 0, t = y - f, o = band[k] * len
        hist[f] += 1 - t; hist[f + 1] += t
        local[o + f] += 1 - t; local[o + f + 1] += t
      }
    }
    let s = 0, l = 0
    if (whole) for (let i = 0; i < len; i++) s += hist[i] * hist[i]
    for (let i = 0; i < local.length; i++) l += local[i] * local[i]
    return s + l * BANDS
  }
  const reach = (w / 2) * Math.tan(((lean ? 10 : 14) * Math.PI) / 180)
  let c = [0, 0, 0, 0, 0, 0], top = -1
  const attempt = (trial: number[], whole: boolean) => { const s = sharp(trial, whole); if (s > top * 1.0005) { top = s; c = trial; return true } return false }
  for (let t = -reach; t <= reach; t += Math.max(3, w / 300)) attempt([t, 0, 0, 0, 0, 0], false)
  // A photo taken from an angle is tilted more at one end than the other.
  const base = c[0]
  for (let t = -5; t <= 5; t++) for (let q = -7; q <= 7; q++) attempt([base + (t * w) / 100, (q * w) / 100, 0, 0, 0, 0], false)
  for (const whole of lean ? [false] : [false, true]) {
    top = sharp(c, whole)
    for (let d = whole ? w / 160 : w / 60; d > 0.6; d /= 1.7) {
      for (let round = 0; round < 3; round++) {
        let moved = false
        for (let k = 0; k < (lean ? 2 : 6); k++) for (const sign of [1, -1]) {
          const trial = [...c]
          trial[k] += sign * d
          if (attempt(trial, whole)) moved = true
        }
        if (!moved) break
      }
    }
  }
  const shift = (x: number, y: number) => {
    const a = (x / w) * 2 - 1, b = (y / h) * 2 - 1
    return c[0] * a + c[1] * a * b + c[2] * a * a + c[3] * a * a * b + c[4] * a * a * a + c[5] * a * b * b
  }
  let up = 0, down = 0
  for (const y of [0, h / 2, h]) for (let k = 0; k <= 20; k++) { const s = shift((k * w) / 20, y); up = Math.min(up, s); down = Math.max(down, s) }
  up = Math.floor(up) - 2
  const H = Math.ceil(h + down - up) + 4
  const out = new Uint8Array(w * H).fill(255)
  for (let x = 0; x < w; x++) {
    const a = (x / w) * 2 - 1
    const fixed = c[0] * a + c[2] * a * a + c[4] * a * a * a, slope = c[1] * a + c[3] * a * a
    for (let Y = 0; Y < H; Y++) {
      // Y + up = y + fixed + slope·b + c5·a·b², b = 2y/h − 1. The last part is
      // small, so two rounds settle it.
      let y = (Y + up - fixed + slope) / (1 + (2 * slope) / h)
      if (c[5]) for (let r = 0; r < 2; r++) { const b = (2 * y) / h - 1; y = (Y + up - fixed + slope - c[5] * a * b * b) / (1 + (2 * slope) / h) }
      if (y < 0 || y >= h - 1) continue
      const y0 = y | 0, t = y - y0
      out[Y * w + x] = px[y0 * w + x] * (1 - t) + px[(y0 + 1) * w + x] * t
    }
  }
  return { w, h: H, px: out }
}

/** Level rows can still have letters that lean, like italics, when the photo
 *  was taken from the side. The same search on the picture turned over makes
 *  the upright strokes upright. */
function upright(img: Grey): Grey {
  const t = turn(img)
  return turn(levelRows(t, threshold(t), true))
}

function turn({ w, h, px }: Grey): Grey {
  const out = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[x * h + y] = px[y * w + x]
  return { w: h, h: w, px: out }
}

/** Whitens table lines, frames, page edges and big stains, in place. Answers
 *  how tall the capital letters are. */
export function eraseLines(img: Grey, ink: Uint8Array): number {
  const { w, h, px } = img
  const parts = findParts(ink, w, h)
  const tall = capitalHeight(parts)
  // Level lines, also where they run through letters: long and thin.
  // They are often printed fainter than the words. Longer than any word
  // across, taller than any letter down.
  const thin = Math.max(3, tall * 0.3)
  const faint = new Uint8Array(px.length)
  for (let i = 0; i < px.length; i++) faint[i] = px[i] < 205 ? 1 : 0
  for (const across of [true, false]) {
    const long = across ? tall * 11 : tall * 3
    const [n, m, dn, dm] = across ? [h, w, w, 1] : [w, h, 1, w]
    for (let a = 0; a < n; a++) {
      let start = -1, gap = 0
      for (let b = 0; b <= m; b++) {
        const on = b < m && (faint[a * dn + b * dm] || (a + 1 < n && faint[(a + 1) * dn + b * dm]) || (a > 0 && faint[(a - 1) * dn + b * dm]))
        if (on) { if (start < 0) start = b; gap = 0; continue }
        if (start < 0 || (b < m && ++gap <= 2)) continue
        const end = b - gap
        if (end - start > long) {
          for (let k = start; k < end; k++) {
            const i = a * dn + k * dm
            if (!faint[i]) continue
            let t = 1
            for (let d = 1; d <= thin && a - d >= 0 && faint[i - d * dn]; d++) t++
            for (let d = 1; d <= thin && a + d < n && faint[i + d * dn]; d++) t++
            if (t <= thin) { px[i] = 255; if (a > 0) px[i - dn] = 255; if (a + 1 < n) px[i + dn] = 255 }
          }
        }
        start = -1
        gap = 0
      }
    }
  }
  // Slanted ones and corners: a big shape that is mostly empty.
  for (const p of parts) {
    const pw = p.x1 - p.x0 + 1, ph = p.y1 - p.y0 + 1
    const huge = ph > tall * 3.2 || pw > tall * 14
    const sliver = pw < tall * 0.25 && ph > tall * 1.7
    if (!(huge || sliver)) continue
    for (const i of p.at) for (const j of [i, i - 1, i + 1, i - w, i + w]) if (j >= 0 && j < px.length && (j === i || !ink[j])) px[j] = 255
  }
  return tall
}

interface Part { x0: number; y0: number; x1: number; y1: number; n: number; at: number[] }

function findParts(ink: Uint8Array, w: number, h: number): Part[] {
  const seen = new Uint8Array(w * h), out: Part[] = []
  const stack: number[] = []
  for (let s = 0; s < ink.length; s++) {
    if (!ink[s] || seen[s]) continue
    const p: Part = { x0: w, y0: h, x1: 0, y1: 0, n: 0, at: [] }
    seen[s] = 1
    stack.push(s)
    while (stack.length) {
      const i = stack.pop()!, x = i % w, y = (i / w) | 0
      p.n++
      p.at.push(i)
      if (x < p.x0) p.x0 = x
      if (x > p.x1) p.x1 = x
      if (y < p.y0) p.y0 = y
      if (y > p.y1) p.y1 = y
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue
        const j = yy * w + xx
        if (ink[j] && !seen[j]) { seen[j] = 1; stack.push(j) }
      }
    }
    if (p.n >= 6) out.push(p)
  }
  return out
}

/** Height of a capital or a figure: the upper middle of letter-like shapes. */
function capitalHeight(parts: Part[]): number {
  const hs = parts.filter((p) => { const pw = p.x1 - p.x0 + 1, ph = p.y1 - p.y0 + 1; return ph >= 8 && ph <= 120 && pw >= ph * 0.15 && pw <= ph * 1.6 && p.n > pw * ph * 0.12 })
    .map((p) => p.y1 - p.y0 + 1).sort((a, b) => a - b)
  return hs.length < 20 ? 22 : hs[Math.floor(hs.length * 0.6)]
}

/** Rows y0 to y1 of the picture. */
export const crop = ({ w, px }: Grey, y0: number, y1: number): Grey => ({ w, h: y1 - y0, px: px.slice(y0 * w, y1 * w) })

export function resize({ w, h, px }: Grey, k: number): Grey {
  const W = Math.round(w * k), H = Math.round(h * k), out = new Uint8Array(W * H)
  for (let y = 0; y < H; y++) {
    const fy = Math.max(0, Math.min(h - 1.001, (y + 0.5) / k - 0.5)), y0 = fy | 0, ty = fy - y0
    for (let x = 0; x < W; x++) {
      const fx = Math.max(0, Math.min(w - 1.001, (x + 0.5) / k - 0.5)), x0 = fx | 0, tx = fx - x0, i = y0 * w + x0
      out[y * W + x] = (px[i] * (1 - tx) + px[i + 1] * tx) * (1 - ty) + (px[i + w] * (1 - tx) + px[i + w + 1] * tx) * ty
    }
  }
  return { w: W, h: H, px: out }
}
