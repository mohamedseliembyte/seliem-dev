import { NextResponse, type NextRequest } from 'next/server'
import { authorizeAdmin } from '@/lib/admin-api'
import { CARE_PLANS } from '@/lib/care-plans'

export async function GET(req: NextRequest) {
  const auth = await authorizeAdmin(req)
  if (auth.response) return auth.response
  if (!process.env.STRIPE_SECRET_KEY) return NextResponse.json({ subscriptions: [], billingEnabled: false })
  const { data, error } = await auth.supabase.from('care_subscriptions').select('*').order('created_at', { ascending: false }).limit(500)
  if (error) return NextResponse.json({ error: 'Could not load care plans.' }, { status: 503 })
  return NextResponse.json({ subscriptions: data, billingEnabled: true })
}

export async function POST(req: NextRequest) {
  const auth = await authorizeAdmin(req)
  if (auth.response) return auth.response
  if (!process.env.STRIPE_SECRET_KEY) return NextResponse.json({ error: 'Configure Stripe before offering care plans.' }, { status: 503 })
  const body = await req.json().catch(() => null)
  if (typeof body?.lead_id !== 'string' || !Object.hasOwn(CARE_PLANS, body?.plan) || !['month', 'year'].includes(body?.interval)) {
    return NextResponse.json({ error: 'Choose a client, plan and billing interval.' }, { status: 400 })
  }
  const { data, error } = await auth.supabase.from('care_subscriptions').insert({ lead_id: body.lead_id, plan: body.plan, interval: body.interval }).select('*').single()
  if (error) return NextResponse.json({ error: error.code === '23505' ? 'This client already has a care plan. Manage it before adding another.' : 'Could not add care plan.' }, { status: error.code === '23505' ? 409 : 503 })
  return NextResponse.json({ subscription: data })
}
