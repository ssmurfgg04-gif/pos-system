// v1.17.2 — the shared Owner password flow. When the cloud refuses an
// owner-only action (lib/api.ts sees 403 + owner_approval_required), this
// asks for the owner's username and password, gets the owner pass from the
// till (POST /team-sync/owner-approval, which keeps it ~30 minutes) and
// says yes so the action is tried once more. A wrong password shows the
// cloud's own message in the same dialog; Cancel stops.

import { api, setOwnerApprovalHandler } from './api'
import { askOwnerLogin } from '../stores/dialogs'
import { errText } from './errors'

export const OWNER_DIALOG_TITLE = 'Owner password'
export const OWNER_DIALOG_BODY = "Only the shop owner can do this. Enter the owner's username and password."

let inFlight: Promise<boolean> | null = null

/** Ask once, even when two actions hit the owner check together. */
export function getOwnerPass(): Promise<boolean> {
  if (inFlight) return inFlight
  inFlight = (async () => {
    let error = ''
    let username = ''
    for (;;) {
      const login = await askOwnerLogin({
        title: OWNER_DIALOG_TITLE,
        body: OWNER_DIALOG_BODY,
        error,
        initialUsername: username,
        confirmLabel: 'Continue',
      })
      if (!login) return false
      username = login.username
      try {
        await api.post('/api/v1/team-sync/owner-approval', login)
        return true
      } catch (e) {
        error = errText(e, 'That username or password is not right. Try again.')
      }
    }
  })().finally(() => {
    inFlight = null
  })
  return inFlight
}

setOwnerApprovalHandler(() => getOwnerPass())
