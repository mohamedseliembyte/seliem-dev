'use client'

import { useEffect, useState } from 'react'
import { CARE_PLANS, type CarePlan, type CareInterval } from '@/lib/care-plans'

type Subscription = { id: string; lead_id: string; plan: CarePlan; interval: CareInterval; status: string; cancel_at_period_end: boolean }
export default function CarePlansAdmin({ leadId, token }: { leadId: string; token: string }) {
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([])
  const [enabled, setEnabled] = useState(false)
  const [plan, setPlan] = useState<CarePlan>('basic')
  const [interval, setInterval] = useState<CareInterval>('month')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/admin/care-plans', { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal })
      .then(async response => {
        const payload = await response.json()
        if (!response.ok) throw new Error(payload.error || 'Could not load care plans.')
        setSubscriptions(payload.subscriptions)
        setEnabled(payload.billingEnabled)
      })
      .catch(error => { if (!controller.signal.aborted) setError(error.message) })
    return () => controller.abort()
  }, [token])

  async function add() {
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/admin/care-plans', {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ lead_id: leadId, plan, interval }),
      })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error || 'Could not add care plan.')
      setSubscriptions(previous => [...previous, payload.subscription])
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Could not add care plan.')
    } finally { setBusy(false) }
  }
  if (!enabled && !error) return null
  const current = subscriptions.filter(subscription => subscription.lead_id === leadId)
  const enrolled = current.some(subscription => !['canceled', 'incomplete_expired'].includes(subscription.status))
  return (
    <section style={{ marginTop: 28, borderTop: '1px solid #222', paddingTop: 20 }}>
      <h3>Recurring care plan</h3>
      {current.map(subscription => (
        <p key={subscription.id}>
          {CARE_PLANS[subscription.plan].name} · ${CARE_PLANS[subscription.plan][subscription.interval] / 100}/{subscription.interval}
          {' · '}{subscription.status}{subscription.cancel_at_period_end ? ' · ends after this billing period' : ''}
        </p>
      ))}
      {!enrolled && (
        <div className="mt-3 flex flex-wrap gap-2">
          <select aria-label="Care plan" value={plan} onChange={event => setPlan(event.target.value as CarePlan)} className="rounded border border-white/20 bg-[#141414] p-2">
            {Object.entries(CARE_PLANS).map(([key, value]) => <option key={key} value={key}>{value.name}</option>)}
          </select>
          <select aria-label="Care billing interval" value={interval} onChange={event => setInterval(event.target.value as CareInterval)} className="rounded border border-white/20 bg-[#141414] p-2">
            <option value="month">Monthly</option>
            <option value="year">Annual · 2 months free</option>
          </select>
          <button onClick={add} disabled={busy} className="rounded bg-[#c9a84c] px-3 py-2 text-black disabled:opacity-50">{busy ? 'Adding…' : 'Offer care plan'}</button>
        </div>
      )}
      <p className="mt-2 text-xs text-gray-500">The client reviews the recurring price and completes checkout in their account.</p>
      {error && <p role="alert" className="mt-2 text-sm text-red-400">{error}</p>}
    </section>
  )
}
