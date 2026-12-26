alter table public.users alter column usage_limit_cap set default 15;
update public.users set usage_limit_cap=15 where plan='free' and usage_limit_cap=30;
