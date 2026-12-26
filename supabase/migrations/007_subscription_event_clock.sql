-- Ordering for lifecycle callbacks is independent of profile edits and selection changes.
alter table public.users add column subscription_event_at timestamptz;
