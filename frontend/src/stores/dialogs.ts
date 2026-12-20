import { create } from 'zustand'

// App-styled replacements for window.confirm / window.prompt. Call
// askConfirm / askText from any handler; <DialogHost/> (components/ui)
// renders the open request. One request at a time: asking again while a
// dialog is open cancels the earlier one (it resolves false / null).

export interface ConfirmOptions {
  title: string
  body?: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
}

export interface TextOptions {
  title: string
  body?: string
  label?: string
  placeholder?: string
  password?: boolean
  required?: boolean
  confirmLabel?: string
  cancelLabel?: string
  initial?: string
}

export type DialogRequest =
  | ({ kind: 'confirm'; id: number; resolve: (ok: boolean) => void } & ConfirmOptions)
  | ({ kind: 'text'; id: number; resolve: (value: string | null) => void } & TextOptions)

interface DialogState {
  current: DialogRequest | null
  open: (req: DialogRequest) => void
  close: (id: number) => void
}

let seq = 1

function cancel(req: DialogRequest | null) {
  if (!req) return
  if (req.kind === 'confirm') req.resolve(false)
  else req.resolve(null)
}

export const useDialogs = create<DialogState>((set, get) => ({
  current: null,
  open: (req) => {
    cancel(get().current)
    set({ current: req })
  },
  close: (id) => {
    if (get().current?.id === id) set({ current: null })
  },
}))

export function askConfirm(opts: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    useDialogs.getState().open({ ...opts, kind: 'confirm', id: seq++, resolve })
  })
}

export function askText(opts: TextOptions): Promise<string | null> {
  return new Promise((resolve) => {
    useDialogs.getState().open({ ...opts, kind: 'text', id: seq++, resolve })
  })
}
