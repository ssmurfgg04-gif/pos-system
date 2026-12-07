// Language switch (per device — each cashier's phone keeps its own).
import { useLang, LANGS, useT } from '../lib/i18n'

export function LanguageSwitch() {
  const lang = useLang((s) => s.lang)
  const setLang = useLang((s) => s.setLang)
  const t = useT()
  return (
    <div className="space-y-1">
      <p className="text-[13px] font-semibold text-ink-muted">{t('settings.language')}</p>
      <div className="flex gap-2" role="group" aria-label={t('settings.language')}>
        {LANGS.map((l) => (
          <button key={l.code} type="button" aria-pressed={lang === l.code} onClick={() => setLang(l.code)}
            className={`flex-1 min-h-11 rounded-input border text-[15px] font-semibold ${lang === l.code ? 'bg-brand-soft border-brand text-brand' : 'border-line-strong text-ink'}`}>
            {l.label}
          </button>
        ))}
      </div>
    </div>
  )
}
