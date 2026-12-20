// The brand mark on the login, PIN and header: the shop's logo when one
// is uploaded, otherwise the plain LedgerPOS wordmark (no letter tile).

import { useBranding } from '../stores/branding'
import { shopName } from '../lib/brand'

export function BrandMark({ size = 'sm', className = '' }: { size?: 'sm' | 'lg'; className?: string }) {
  const branding = useBranding((s) => s.branding)
  const logo = branding?.brand_logo_url
  if (logo) {
    const box = size === 'lg' ? 'w-16 h-16 rounded-card' : 'w-9 h-9 rounded-input'
    return (
      <img
        src={logo}
        alt={shopName(branding) || 'Shop logo'}
        className={`${box} object-contain bg-surface border border-line shrink-0 ${className}`}
      />
    )
  }
  return (
    <span className={`font-semibold text-ink whitespace-nowrap ${size === 'lg' ? 'text-2xl' : 'text-base'} ${className}`}>
      LedgerPOS
    </span>
  )
}
