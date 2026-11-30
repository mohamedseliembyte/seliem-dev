import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const testDirectory = dirname(fileURLToPath(import.meta.url))

// Exercise the application helper without a Next server or external credentials.
const stripeModule = { exports: {} }
const stripeSource = ts.transpileModule(readFileSync(resolve(testDirectory, '../src/lib/stripe.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
})
new Function('require', 'module', 'exports', stripeSource.outputText)(require, stripeModule, stripeModule.exports)
const { dollarsToCents } = stripeModule.exports

async function database(t) {
  const db = new PGlite()
  t.after(() => db.close())
  // Minimal existing schema. The actual billing migration supplies everything
  // under test, including its access grants and PostgreSQL settlement functions.
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create table leads (id uuid primary key default gen_random_uuid());
    create table payments (
      id uuid primary key default gen_random_uuid(), lead_id uuid references leads(id),
      description text, amount numeric, currency text default 'usd', status text,
      method text, paid_at timestamptz
    );
    create table invoices (
      id uuid primary key default gen_random_uuid(), lead_id uuid references leads(id),
      total numeric, currency text default 'usd', status text, paid_at timestamptz
    );
    grant all on leads, payments, invoices to service_role;
  `)
  await db.exec(readFileSync(resolve(testDirectory, '../supabase/migrations/20261129000000_stripe_billing.sql'), 'utf8'))
  return db
}

async function bill(db, kind = 'payment', amount = '100') {
  const lead = (await db.query('insert into leads default values returning id')).rows[0].id
  const table = kind === 'payment' ? 'payments' : 'invoices'
  const amountColumn = kind === 'payment' ? 'amount' : 'total'
  const record = (await db.query(
    `insert into ${table}(lead_id, ${amountColumn}, currency, status) values ($1, $2, 'USD', $3) returning id`,
    [lead, amount, kind === 'payment' ? 'pending' : 'sent'],
  )).rows[0].id
  const checkout = (await db.query(
    'insert into stripe_checkouts(kind, record_id, lead_id, amount_cents, currency) values ($1,$2,$3,$4,$5) returning id',
    [kind, record, lead, dollarsToCents(amount), 'usd'],
  )).rows[0].id
  return { lead, record, checkout, table }
}

function settle(db, checkout, amount = 10000, timestamp = '2026-11-29T12:00:00Z') {
  return db.query('select settle_stripe_checkout($1,$2,$3,$4,$5,$6)', [
    checkout, 'cs_test_settlement', amount, 'usd', 'pi_test_settlement', timestamp,
  ])
}

test('USD rounding matches PostgreSQL numeric rounding for legacy sub-cent amounts', async t => {
  const db = await database(t)
  for (const amount of ['0.50', '10.075', '1.005', '999.995', '500', '1490']) {
    const expected = Number((await db.query('select round($1::numeric * 100) as cents', [amount])).rows[0].cents)
    assert.equal(dollarsToCents(amount), expected, amount)
  }
  for (const value of [undefined, null, NaN, Infinity, -1, 'bad', '1e3']) {
    assert.ok(Number.isNaN(dollarsToCents(value)), String(value))
  }
})

test('payment settlement rejects mismatches and rolls back changed bills', async t => {
  const db = await database(t)
  const item = await bill(db)
  await assert.rejects(settle(db, item.checkout, 9999), /Checkout does not match/)
  await db.query('update payments set amount=101 where id=$1', [item.record])
  await assert.rejects(settle(db, item.checkout), /Billing record missing or changed/)
  assert.equal((await db.query('select status from payments where id=$1', [item.record])).rows[0].status, 'pending')
  assert.equal((await db.query('select paid_at from stripe_checkouts where id=$1', [item.checkout])).rows[0].paid_at, null)
})

test('repeated settlement preserves the first paid timestamp and payment identity', async t => {
  const db = await database(t)
  const item = await bill(db, 'payment', '10.075')
  await db.exec('set role service_role')
  await settle(db, item.checkout, 1008)
  await settle(db, item.checkout, 1008, '2026-11-30T12:00:00Z')
  await db.exec('reset role')
  const payment = (await db.query('select * from payments where id=$1', [item.record])).rows[0]
  assert.equal(payment.status, 'paid')
  assert.equal(payment.method, 'stripe')
  assert.equal(payment.stripe_payment_intent_id, 'pi_test_settlement')
  assert.equal(payment.paid_at.toISOString(), '2026-11-29T12:00:00.000Z')
  assert.equal((await db.query('select count(*)::int as total from payments')).rows[0].total, 1)
})

test('invoice settlement creates one ledger entry and rolls back if ledger insertion fails', async t => {
  const db = await database(t)
  const item = await bill(db, 'invoice')
  await db.exec(`
    create function reject_ledger() returns trigger language plpgsql as $$
      begin raise exception 'Ledger unavailable'; end;
    $$;
    create trigger reject_ledger before insert on payments for each row execute function reject_ledger();
  `)
  await assert.rejects(settle(db, item.checkout), /Ledger unavailable/)
  assert.equal((await db.query('select status from invoices where id=$1', [item.record])).rows[0].status, 'sent')
  assert.equal((await db.query('select paid_at from stripe_checkouts where id=$1', [item.checkout])).rows[0].paid_at, null)
  await db.exec('drop trigger reject_ledger on payments')
  await settle(db, item.checkout)
  await settle(db, item.checkout)
  const payments = (await db.query('select * from payments')).rows
  assert.equal(payments.length, 1)
  assert.equal(payments[0].lead_id, item.lead)
  assert.equal(payments[0].stripe_checkout_id, item.checkout)
  assert.equal(Number(payments[0].amount), 100)
  assert.equal((await db.query('select status from invoices where id=$1', [item.record])).rows[0].status, 'paid')
})

test('care renewals deduplicate invoices and older events cannot undo cancellation', async t => {
  const db = await database(t)
  const lead = (await db.query('insert into leads default values returning id')).rows[0].id
  const care = (await db.query("insert into care_subscriptions(lead_id,plan,interval) values($1,'pro','year') returning id", [lead])).rows[0].id
  const sync = (status, created, invoice) => db.query('select sync_stripe_care($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [
    care, 'sub_test_care', 'cus_test_client', status, '2027-11-29T00:00:00Z',
    status === 'canceled', created, invoice || null, invoice ? 79000 : null,
    invoice ? '2026-11-29T00:00:00Z' : null,
  ])
  await sync('active', 100, 'in_test_initial')
  await sync('active', 100, 'in_test_initial')
  await sync('past_due', 200)
  assert.equal((await db.query('select status from care_subscriptions')).rows[0].status, 'past_due')
  await sync('active', 300, 'in_test_renewal')
  await sync('canceled', 400)
  await sync('active', 100, 'in_test_initial')
  const result = (await db.query('select * from care_subscriptions')).rows[0]
  assert.equal(result.status, 'canceled')
  assert.equal(result.stripe_event_created, 400)
  assert.equal((await db.query('select count(*)::int as total from payments')).rows[0].total, 2)
})

test('clients cannot read billing internals or invoke settlement directly', async t => {
  const db = await database(t)
  const item = await bill(db)
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`set role ${role}`)
    await assert.rejects(db.query('select * from care_subscriptions'), /permission denied/)
    await assert.rejects(db.query('select * from stripe_checkouts'), /permission denied/)
    await assert.rejects(settle(db, item.checkout), /permission denied/)
    await assert.rejects(db.query('select sync_stripe_care(null,null,null,null,null,false,0)'), /permission denied/)
    await db.exec('reset role')
  }
})
