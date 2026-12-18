// KRA dates come as yyyyMMdd or yyyyMMddHHmmss (Kenya time). Shown as
// "15 Dec 2026" (and the time when there is one).
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function kraDate(s: string | undefined | null): string {
  const v = String(s ?? '').trim()
  if (!/^\d{8}(\d{6})?$/.test(v)) return v
  const m = Number(v.slice(4, 6))
  if (m < 1 || m > 12) return v
  const day = `${Number(v.slice(6, 8))} ${MONTHS[m - 1]} ${v.slice(0, 4)}`
  return v.length === 14 ? `${day}, ${v.slice(8, 10)}:${v.slice(10, 12)}` : day
}
