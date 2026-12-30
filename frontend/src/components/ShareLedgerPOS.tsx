// "Tell another shop owner": a ready message to copy into any chat, SMS or
// email. Copy only, because links to other apps don't open from the desktop
// window. Nothing is sent or counted by the till.

import { useRef, useState } from 'react'
import { Button, Card } from './ui'
import { SHARE_MESSAGE } from '../lib/site'

export function ShareLedgerPOS() {
  const [text, setText] = useState(SHARE_MESSAGE)
  const [said, setSaid] = useState('')
  const box = useRef<HTMLTextAreaElement>(null)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setSaid('Copied. Paste it in WhatsApp, an SMS or an email.')
    } catch {
      // No clipboard access (an older browser): select it so Ctrl+C works.
      box.current?.focus()
      box.current?.select()
      setSaid('The message is selected. Press Ctrl and C to copy it.')
    }
  }

  return (
    <Card title="Know a shop that needs a better till?" sub="Copy this message and send it to them. Change the words if you like.">
      <textarea
        ref={box}
        rows={3}
        aria-label="Message about LedgerPOS"
        value={text}
        onChange={(e) => { setText(e.target.value); setSaid('') }}
        className="w-full rounded-input border border-line-strong bg-surface px-3 py-2 text-base text-ink"
      />
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button variant="secondary" onClick={copy}>Copy message</Button>
        <p role="status" className="text-sm text-ink-muted">{said}</p>
      </div>
    </Card>
  )
}
