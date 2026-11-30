'use client'

import { useState } from 'react'

export default function BillingButton({ token, kind, id, children }: {
  token: string
  kind: 'payment' | 'invoice' | 'care' | 'portal'
  id: string
  children: React.ReactNode
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function open() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const response = await fetch(kind === 'portal' ? '/api/billing/portal' : '/api/billing/checkout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, id }),
      })
      const payload = await response.json()
      if (!response.ok || !payload.url) throw new Error(payload.error || 'Could not open billing.')
      window.location.assign(payload.url)
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Could not open billing.')
      setBusy(false)
    }
  }
  return (
    <div>
      <button onClick={open} disabled={busy} className="sheen rounded-xl bg-gradient-to-r from-[#c9a84c] to-[#f5d485] px-4 py-3 text-sm font-semibold text-black disabled:opacity-50">
        {busy ? 'Opening…' : children}
      </button>
      {error && <p role="alert" className="mt-2 text-sm text-red-400">{error}</p>}
    </div>
  )
}
