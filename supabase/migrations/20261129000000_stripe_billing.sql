-- Apply to a staging database before production. Billing tables are server-only.
begin;

create table public.care_subscriptions (
  id uuid primary key default gen_random_uuid(),
  lead_id uuid not null references public.leads(id),
  plan text not null check (plan in ('basic', 'pro', 'ultra')),
  interval text not null check (interval in ('month', 'year')),
  status text not null default 'pending',
  stripe_customer_id text,
  stripe_subscription_id text unique,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  stripe_event_created bigint not null default 0,
  created_at timestamptz not null default now()
);
create unique index care_subscription_one_open_per_lead on public.care_subscriptions(lead_id)
  where status not in ('canceled', 'incomplete_expired');

create table public.stripe_checkouts (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('payment', 'invoice', 'care')),
  record_id uuid not null,
  lead_id uuid not null references public.leads(id),
  amount_cents integer not null check (amount_cents >= 50),
  currency text not null check (currency = 'usd'),
  generation integer not null default 0,
  session_id text unique,
  payment_intent_id text unique,
  paid_at timestamptz,
  attempt_started_at timestamptz not null default now(),
  unique(kind, record_id)
);

alter table public.payments add column if not exists stripe_invoice_id text unique;
alter table public.payments add column if not exists stripe_payment_intent_id text;
alter table public.payments add column if not exists stripe_checkout_id uuid unique references public.stripe_checkouts(id);

alter table public.care_subscriptions enable row level security;
alter table public.stripe_checkouts enable row level security;
revoke all on public.care_subscriptions, public.stripe_checkouts from anon, authenticated;
grant all on public.care_subscriptions, public.stripe_checkouts to service_role;

-- Atomic settlement. Duplicate deliveries cannot create duplicate charges or
-- reset paid_at. A cancellation racing a real payment still records the money.
create function public.settle_stripe_checkout(
  p_checkout_id uuid, p_session_id text, p_amount integer, p_currency text,
  p_payment_intent text, p_paid_at timestamptz
) returns void language plpgsql security invoker set search_path = '' as $$
declare bill public.stripe_checkouts;
begin
  select * into strict bill from public.stripe_checkouts where id = p_checkout_id for update;
  if bill.amount_cents <> p_amount or bill.currency <> p_currency or bill.kind = 'care'
    or (bill.session_id is not null and bill.session_id <> p_session_id) then
    raise exception 'Checkout does not match billing record';
  end if;
  if bill.paid_at is not null then return; end if;
  if bill.kind = 'payment' then
    update public.payments set status = 'paid', method = 'stripe',
      paid_at = coalesce(paid_at, p_paid_at), stripe_payment_intent_id = p_payment_intent
      where id = bill.record_id and lead_id = bill.lead_id
      and round(amount * 100) = p_amount and lower(coalesce(currency, 'usd')) = p_currency;
  else
    update public.invoices set status = 'paid', paid_at = coalesce(paid_at, p_paid_at)
      where id = bill.record_id and lead_id = bill.lead_id
      and round(total * 100) = p_amount and lower(currency) = p_currency;
  end if;
  if not found then raise exception 'Billing record missing or changed'; end if;
  if bill.kind = 'invoice' then
    insert into public.payments (lead_id, description, amount, currency, status, method, paid_at, stripe_checkout_id, stripe_payment_intent_id)
      values (bill.lead_id, 'Invoice payment', p_amount / 100.0, p_currency, 'paid', 'stripe', p_paid_at, bill.id, p_payment_intent)
      on conflict (stripe_checkout_id) do nothing;
  end if;
  update public.stripe_checkouts set session_id = p_session_id,
    payment_intent_id = p_payment_intent, paid_at = p_paid_at where id = bill.id;
end;
$$;
revoke all on function public.settle_stripe_checkout(uuid,text,integer,text,text,timestamptz) from public, anon, authenticated;
grant execute on function public.settle_stripe_checkout(uuid,text,integer,text,text,timestamptz) to service_role;

-- Stripe invoice IDs make each renewal a single ledger entry on webhook retry.
create function public.sync_stripe_care(
  p_care_id uuid, p_subscription_id text, p_customer_id text, p_status text,
  p_period_end timestamptz, p_cancel boolean, p_event_created bigint,
  p_invoice_id text default null, p_amount integer default null, p_paid_at timestamptz default null
) returns void language plpgsql security invoker set search_path = '' as $$
declare care public.care_subscriptions;
begin
  select * into strict care from public.care_subscriptions where id = p_care_id for update;
  if care.stripe_subscription_id is not null and care.stripe_subscription_id <> p_subscription_id then
    raise exception 'Subscription does not match';
  end if;
  if p_event_created >= care.stripe_event_created then
    update public.care_subscriptions set stripe_subscription_id = p_subscription_id,
      stripe_customer_id = p_customer_id, status = p_status,
      current_period_end = p_period_end, cancel_at_period_end = p_cancel,
      stripe_event_created = p_event_created where id = care.id;
  end if;
  if p_invoice_id is not null and p_amount > 0 then
    insert into public.payments (lead_id, description, amount, currency, status, method, paid_at, stripe_invoice_id)
      values (care.lead_id, initcap(care.plan) || ' care (' || care.interval || ')',
        p_amount / 100.0, 'usd', 'paid', 'stripe', p_paid_at, p_invoice_id)
      on conflict (stripe_invoice_id) do nothing;
  end if;
end;
$$;
revoke all on function public.sync_stripe_care(uuid,text,text,text,timestamptz,boolean,bigint,text,integer,timestamptz) from public, anon, authenticated;
grant execute on function public.sync_stripe_care(uuid,text,text,text,timestamptz,boolean,bigint,text,integer,timestamptz) to service_role;
commit;
