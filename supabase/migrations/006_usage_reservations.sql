-- No prompt, repository or token credentials are retained.
create table public.ai_reservations (
 id uuid primary key default gen_random_uuid(),
 github_id bigint not null references public.user_consumption(github_id) on delete cascade,
 period_start timestamptz not null,
 reserved numeric(14,8) not null check(reserved>0),
 created_at timestamptz not null default now()
);
create index ai_reservations_owner_time on public.ai_reservations(github_id,created_at);
alter table public.ai_reservations enable row level security;
revoke all on public.ai_reservations from public,anon,authenticated;
grant select,insert,delete on public.ai_reservations to service_role;
