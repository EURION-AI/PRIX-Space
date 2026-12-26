-- Backend only. Retain provider identities across delivery-log pruning.
create unique index users_managed_subscription on public.users(subscription_provider,subscription_id)
 where subscription_provider in ('paypal','razorpay') and subscription_id is not null;

create table public.billing_checkouts (
 id uuid primary key default gen_random_uuid(),
 github_id bigint not null references public.users(github_id) on delete cascade,
 provider text not null check(provider in ('paypal','razorpay')),
 external_id text,
 kind text not null check(kind in ('subscription','upgrade')),
 plan text not null check(plan in ('starter','pro','pro_plus','team')),
 region text not null,
 amount integer not null check(amount > 0),
 currency text not null,
 parent_subscription text,
 status text not null default 'pending' check(status in ('pending','paid','expired')),
 created_at timestamptz not null default now(),
 unique(provider,external_id)
);
create unique index billing_single_pending on public.billing_checkouts(github_id) where status='pending';
create index billing_checkout_owner on public.billing_checkouts(github_id,created_at desc);
alter table public.billing_checkouts enable row level security;
revoke all on public.billing_checkouts from public, anon, authenticated;
grant select,insert,update on public.billing_checkouts to service_role;

alter table public.user_consumption add column ai_reserved_usd numeric(14,8) not null default 0 check(ai_reserved_usd>=0);
alter table public.user_consumption alter column ai_spend_usd type numeric(14,8);
