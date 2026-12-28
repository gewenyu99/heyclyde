-- The free plan takes 10 new people, ever, one seat each. memory.free_seat is the count: one row per person who was given
-- a seat, kept when they delete their account, so a seat once given stays spent and only that person can have it back. The
-- number lives in the free plan's row: update memory.plan set seats = 20 where id = 'free'.
--
-- A person is a keyed hash of their address with its variations taken out (person_of), never the address. The key is the Vault
-- secret person_hash_key, made here once. Without it nobody new gets a seat. Don't replace it: every seat given before would
-- stop matching its person.
--
-- Additive, and safe to rerun. The function from before this migration keeps working on it, but it doesn't record who came
-- through Clyde's own sign-up, so it gives no new seats.
--
-- Give up on a lock after 5 seconds rather than make every request queue behind this one (R94).
set lock_timeout = '5s';

-- checked: it came through Clyde's own sign-up (the site, the installer or an app). seat_refused: why it has no seat, so its
-- owner can be told, and so a refusal is counted once.
alter table memory.account
  add column if not exists checked boolean not null default false,
  add column if not exists seat_refused text;

-- person: whose address it is. fresh: a new person's email, which the daily total counts. passed: sign-up's checks let it
-- through. sent: an email went out, or is about to, so it counts against the address. kind: 'check' is the installer asking.
alter table memory.signup_attempt
  add column if not exists person text,
  add column if not exists fresh boolean not null default false,
  add column if not exists passed boolean not null default false,
  add column if not exists sent boolean not null default true,
  add column if not exists kind text not null default 'email';

do $$ begin
  if not exists (select 1 from vault.decrypted_secrets where name = 'person_hash_key') then
    if to_regclass('memory.free_seat') is not null then
      raise exception 'person_hash_key is missing from Vault. Put the old one back: a new one would match nobody who has a seat.';
    end if;
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'person_hash_key');
  end if;
end $$;

-- The person an address belongs to: lower case, no +tag, and for Gmail no dots and one domain. Null when it can't tell.
create or replace function memory.person_of(address text) returns text language plpgsql stable security definer
  set search_path = memory, extensions, pg_temp as $$
declare
  e text := lower(normalize(btrim(address), NFKC));
  who text := split_part(e, '@', 1);
  host text := rtrim(split_part(e, '@', 2), '.');
  key text;
begin
  if coalesce(who, '') = '' or coalesce(host, '') = '' then return null; end if;
  who := coalesce(nullif(split_part(who, '+', 1), ''), who);
  if host in ('gmail.com', 'googlemail.com') then
    host := 'gmail.com';
    who := coalesce(nullif(replace(who, '.', ''), ''), who);
  end if;
  select decrypted_secret into key from vault.decrypted_secrets where name = 'person_hash_key';
  if coalesce(length(key), 0) < 32 then return null; end if;
  return encode(extensions.hmac(who || '@' || host, key, 'sha256'), 'hex');
exception when others then
  raise warning 'person_of: %', sqlstate;
  return null;
end $$;

-- owner_id: the account that holds it, null once that account is deleted. usage: what they had used of the month when they
-- left, given back with the seat. counted: false for people who had a seat before the cap, who don't count.
do $$ begin
  if to_regclass('memory.free_seat') is null then
    create table memory.free_seat (
      person text primary key,
      owner_id uuid unique,
      counted boolean not null default true,
      usage jsonb,
      usage_period date,
      given_at timestamptz not null default now());
    insert into memory.free_seat (person, owner_id, counted)
      select memory.person_of(email), owner_id, false from memory.account
      where free_slot and memory.person_of(email) is not null on conflict do nothing;
    -- The free plan at launch. All free accounts share $1 of AI a month.
    update memory.plan set seats = 10, free_per_paid_n = null, free_per_paid_m = null, entries_total = 25, recalls_month = 50,
      remembers_month = 15, openai_tokens_month = 300000, connected_agents = 2, artifacts = false, blob_bytes_total = 0,
      pool_spend_cap_micro_usd_month = 1000000, updated_at = now() where id = 'free';
  end if;
end $$;

create table if not exists memory.signup_count (
  day date not null default (now() at time zone 'utc')::date,
  kind text not null check (kind in ('full', 'same_person', 'daily_emails')),
  n bigint not null default 0,
  primary key (day, kind));

-- Accounts deleted in the last day, so a request already under way can't bring one back.
create table if not exists memory.deleted_account (
  owner_id uuid primary key,
  at timestamptz not null default now());

create or replace function memory.count_signup(what text) returns void language sql security definer
  set search_path = memory, pg_temp as $$
  insert into memory.signup_count as c (kind, n) values (what, 1) on conflict (day, kind) do update set n = c.n + 1
$$;

-- How many more new people the free plan takes now, or null for no limit.
create or replace function memory.free_seats_left() returns bigint language plpgsql volatile security definer
  set search_path = memory, pg_temp as $$
declare p memory.plan; cap bigint; paid bigint;
begin
  if coalesce((select value from memory.setting where name = 'free_open'), 'on') = 'off' then return 0; end if;
  select * into p from memory.plan where id = 'free';
  if not found then return 0; end if;
  if p.pool_spend_cap_micro_usd_month is not null and coalesce((select amount from memory.usage
      where owner_id = '00000000-0000-0000-0000-00000000f4ee'::uuid and period = date_trunc('month', now() at time zone 'utc')::date
        and kind = 'free_pool_micro_usd_month'), 0) >= p.pool_spend_cap_micro_usd_month then
    return 0;
  end if;
  cap := p.seats;
  if p.free_per_paid_n is not null and p.free_per_paid_m is not null then
    select 1 + count(*) into paid from memory.entitlement
      where state = 'paid' and (not cancel_at_period_end or current_period_end is null or current_period_end > now());
    cap := least(cap, paid * p.free_per_paid_n / p.free_per_paid_m);
  end if;
  if cap is null then return null; end if;
  return greatest(0, cap - (select count(*) from memory.free_seat where counted));
end $$;

-- Gives this account its seat, or says why not: seat, plan (it has a paid or invited one, or is blocked), gone, unconfirmed,
-- try_again, unchecked, same_person or full. Every claim holds the free plan's row, then the account's, so claims go one at a
-- time and a payment, an invite or a deletion on the same account waits for this or is seen by it.
create or replace function memory.take_free_seat(o uuid) returns text language plpgsql volatile security definer
  set search_path = memory, pg_temp as $$
declare a memory.account; s memory.free_seat; who text; why text; this_month date := date_trunc('month', now() at time zone 'utc')::date;
begin
  perform 1 from memory.plan where id = 'free' for update;
  select * into a from memory.account where owner_id = o for update;
  if not found then return 'gone'; end if;
  if exists (select 1 from memory.entitlement where owner_id = o and state in ('comp', 'paid', 'past_due', 'blocked')) then
    update memory.account set seat_refused = null where owner_id = o and seat_refused is not null;
    return 'plan';
  end if;
  if a.free_slot then return 'seat'; end if;

  who := memory.person_of(a.email);
  if not a.email_confirmed then why := 'unconfirmed';
  elsif who is null then why := 'try_again';
  elsif not a.checked and not exists (select 1 from memory.signup_attempt
      where person = who and passed and at > now() - interval '1 day') then why := 'unchecked';
  else
    select * into s from memory.free_seat where person = who for update;
    if found then
      if s.owner_id <> o and exists (select 1 from memory.account where owner_id = s.owner_id) then why := 'same_person'; end if;
    elsif coalesce(memory.free_seats_left(), 1) <= 0 then why := 'full';
    else
      insert into memory.free_seat (person) values (who);
    end if;
  end if;

  if why is not null then
    if why in ('same_person', 'full') and a.seat_refused is distinct from why then perform memory.count_signup(why); end if;
    update memory.account set seat_refused = why where owner_id = o and seat_refused is distinct from why;
    return why;
  end if;
  -- An account that changed its address keeps the one seat it was given.
  update memory.free_seat set owner_id = null where owner_id = o and person <> who;
  update memory.free_seat set owner_id = o, usage = null, usage_period = null where person = who;
  update memory.account set free_slot = true, checked = true, seat_refused = null where owner_id = o;
  if s.usage is not null and s.usage_period = this_month then
    insert into memory.usage as u (owner_id, period, kind, amount)
      select o, this_month, key, value::bigint from jsonb_each_text(s.usage)
      on conflict (owner_id, period, kind) do update set amount = u.amount + excluded.amount;
  end if;
  return 'seat';
end $$;

-- What the function from before this migration calls.
create or replace function memory.claim_free_seat(o uuid) returns boolean language sql volatile security definer
  set search_path = memory, pg_temp as $$ select memory.take_free_seat(o) = 'seat' $$;

-- A payment or an invite ends the free seat, and waits for a claim under way to end with it. The person keeps their place.
create or replace function memory.release_free_seat() returns trigger language plpgsql security definer
  set search_path = memory, pg_temp as $$
begin
  if new.state in ('comp', 'paid', 'past_due', 'blocked') then
    update memory.account set free_slot = false, seat_refused = null where owner_id = new.owner_id;
  end if;
  return null;
end $$;

-- Records a signed-in user: seat (it holds one), ok, or gone when the account was deleted after this sign-in was issued, or
-- there is none and make is false. The lock keeps a deletion and a request of the same account apart.
create or replace function memory.keep_account(o uuid, address text, confirmed boolean, came_through boolean, make boolean, issued timestamptz)
  returns text language plpgsql volatile security definer set search_path = memory, pg_temp as $$
declare held boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended('memory.account:' || o::text, 0));
  if exists (select 1 from memory.deleted_account where owner_id = o and (issued is null or issued <= at)) then return 'gone'; end if;
  if make then
    insert into memory.account as a (owner_id, email, email_confirmed, free_slot, checked)
      values (o, lower(address), confirmed, false, came_through)
      on conflict (owner_id) do update set email = excluded.email, email_confirmed = excluded.email_confirmed,
        checked = a.checked or excluded.checked
      returning free_slot into held;
  else
    update memory.account set email = lower(address), email_confirmed = confirmed where owner_id = o returning free_slot into held;
  end if;
  return case when held is null then 'gone' when held then 'seat' else 'ok' end;
end $$;

-- Runs first when an account is deleted, in the same transaction: the person keeps their place and what they used this month.
create or replace function memory.leave_account(o uuid) returns void language plpgsql volatile security definer
  set search_path = memory, pg_temp as $$
declare this_month date := date_trunc('month', now() at time zone 'utc')::date;
begin
  perform pg_advisory_xact_lock(hashtextextended('memory.account:' || o::text, 0));
  delete from memory.deleted_account where at < now() - interval '1 day';
  insert into memory.deleted_account (owner_id) values (o) on conflict (owner_id) do update set at = now();
  perform 1 from memory.entitlement where owner_id = o for update;
  perform 1 from memory.account where owner_id = o for update;
  update memory.free_seat set owner_id = null, usage_period = this_month,
      usage = (select jsonb_object_agg(kind, amount) from memory.usage where owner_id = o and period = this_month
        and kind in ('recalls_month', 'remembers_month', 'openai_tokens_month', 'hook_bytes_month'))
    where owner_id = o;
end $$;

-- What sign-up knows about an address before anything is sent: known (it has a place in Clyde), open (new, and there is a
-- seat), full (new, and there is none) or try_again. Someone whose place is free to come back to reads as open.
create or replace function memory.signup_standing(address text) returns text language plpgsql volatile security definer
  set search_path = memory, pg_temp as $$
declare e text := lower(btrim(address)); who text := memory.person_of(address);
begin
  if exists (select 1 from memory.allowed_email where email = e) or exists (
    select 1 from memory.account a where a.email = e and a.email_confirmed and (a.free_slot or a.seat_refused is null
      or exists (select 1 from memory.entitlement en where en.owner_id = a.owner_id))) then
    return 'known';
  end if;
  if who is null then return 'try_again'; end if;
  if exists (select 1 from memory.free_seat s where s.person = who
      and not exists (select 1 from memory.account a where a.owner_id = s.owner_id)) then
    return 'open';
  end if;
  return case when coalesce(memory.free_seats_left(), 1) > 0 then 'open' else 'full' end;
end $$;

-- Counts one sign-in try before it's sent, one at a time, so tries sent together can't pass a limit. why is null when it may go
-- ahead, else address, client, day or try_again. A null limit isn't checked. id is the row unsend_email takes back.
create or replace function memory.reserve_email(who text, address text, what text, is_fresh boolean, has_passed boolean,
    per_address integer, per_client integer, per_day integer, out id bigint, out why text)
  language plpgsql volatile security definer set search_path = memory, pg_temp as $$
declare e text := lower(btrim(address)); p text := memory.person_of(address); mails boolean := what = 'email';
begin
  if is_fresh and p is null then why := 'try_again'; return; end if;
  perform pg_advisory_xact_lock(hashtextextended('memory.signup_attempt', 0));
  delete from memory.signup_attempt where at < now() - interval '1 day';
  if mails and (select count(*) from memory.signup_attempt t where t.sent and t.at > now() - interval '1 hour'
      and (t.email = e or t.person = p)) >= per_address then
    why := 'address';
  elsif (select count(*) from memory.signup_attempt t where t.client = who and t.at > now() - interval '1 hour'
      and (t.kind = 'check') = (what = 'check')) >= per_client then
    why := 'client';
  elsif mails and is_fresh and (select count(*) from memory.signup_attempt t where t.fresh and t.sent) >= per_day then
    why := 'day';
    perform memory.count_signup('daily_emails');
  else
    insert into memory.signup_attempt as t (client, email, person, fresh, passed, sent, kind)
      values (who, e, p, is_fresh, has_passed, mails, what) returning t.id into id;
  end if;
end $$;

-- The email didn't go out, or its sender didn't say: it no longer counts against the address or the day. The client's try still
-- does, and so do sign-up's checks, since a link that did arrive has to work.
create or replace function memory.unsend_email(attempt bigint) returns void language sql volatile security definer
  set search_path = memory, pg_temp as $$
  update memory.signup_attempt set sent = false, fresh = false where id = attempt
$$;

-- For the live test, run by hand as postgres (BILLING.md): takes back the seat this address was given, as if it never had one.
create or replace function memory.give_seat_back(address text) returns boolean language plpgsql volatile security definer
  set search_path = memory, pg_temp as $$
declare who text := memory.person_of(address); o uuid;
begin
  if who is null then raise exception 'person_hash_key is missing from Vault, or that is no address'; end if;
  perform 1 from memory.plan where id = 'free' for update;
  select owner_id into o from memory.free_seat where person = who;
  if not found then return false; end if;
  update memory.account set free_slot = false, checked = false, seat_refused = 'unchecked' where owner_id = o and free_slot;
  delete from memory.free_seat where person = who;
  update memory.signup_attempt set passed = false where person = who;
  insert into memory.admin_audit (owner_id, action, target, actor) values (memory.wen(), 'free_seat_back', 'seat:' || left(who, 12), 'postgres');
  return true;
end $$;

-- A visit from a blocked country used to be kept on the account and closed it for good. Only a blocked billing country does
-- that now, which is the entitlement's state.
update memory.account a set country = null, region = null
  where (country is not null or region is not null)
    and not exists (select 1 from memory.entitlement e where e.owner_id = a.owner_id and e.state = 'blocked');

-- The cost guard's reading, with the seats counted by person and what sign-up refused.
create or replace function memory.cost_reading() returns jsonb language plpgsql stable security definer
  set search_path = memory, pg_temp as $$
declare
  month timestamptz := date_trunc('month', now());
  month_utc date := date_trunc('month', now() at time zone 'utc')::date;
  storage bigint := 0;
  mau bigint := 0;
  calls bigint;
  egress bigint;
  pool_spent bigint := 0;
  seats_taken integer := 0;
  seats_cap integer;
  ratio_n integer;
  ratio_m integer;
  paid_subs integer;
  metered uuid[];
  signups jsonb;
begin
  if to_regclass('storage.objects') is not null then
    execute $q$select coalesce(sum((metadata->>'size')::bigint), 0) from storage.objects$q$ into storage;
  end if;
  if to_regclass('auth.users') is not null and exists (select 1 from information_schema.columns
      where table_schema = 'auth' and table_name = 'users' and column_name = 'last_sign_in_at') then
    execute $q$select count(*) from auth.users where last_sign_in_at >= $1$q$ into mau using month;
  end if;
  select coalesce(array_agg(owner_id), '{}') into metered from memory.usage where period = month_utc and kind = 'requests';
  select (select count(*) from memory.event where received_at >= month and owner_id <> all(metered))
    + (select count(*) from memory.retrieval where created_at >= month and owner_id <> all(metered))
    + (select count(*) from memory.entry where created_at >= month and owner_id <> all(metered))
    + (select count(*) from memory.mcp_client where created_at >= month and owner_id <> all(metered))
    + (select coalesce(sum(quantity), 0) from memory.usage where period = month_utc and kind = 'requests') into calls;
  select coalesce(sum(b.size), 0) into egress from memory.event e
    join memory.blob b on b.owner_id = e.owner_id and b.sha256 = e.payload->>'sha256'
    where e.event = 'get_blob' and e.received_at >= month and e.owner_id <> all(metered);
  egress := egress + (select coalesce(sum(quantity), 0) from memory.usage where period = month_utc and kind = 'egress_bytes');
  select coalesce((select amount from memory.usage
    where owner_id = '00000000-0000-0000-0000-00000000f4ee'::uuid
      and period = month_utc and kind = 'free_pool_micro_usd_month'), 0) into pool_spent;
  select count(*)::int into seats_taken from memory.free_seat where counted;
  select jsonb_build_object('seats_given', seats_taken,
      'refused_full', coalesce(sum(n) filter (where kind = 'full'), 0),
      'refused_same_person', coalesce(sum(n) filter (where kind = 'same_person'), 0),
      'daily_email_total_reached', coalesce(sum(n) filter (where kind = 'daily_emails'), 0),
      'new_emails_last_day', (select count(*) from memory.signup_attempt where fresh and sent and at > now() - interval '1 day'))
    into signups from memory.signup_count;
  select seats, free_per_paid_n, free_per_paid_m into seats_cap, ratio_n, ratio_m from memory.plan where id = 'free';
  if ratio_n is not null and ratio_m is not null then
    select count(*)::int into paid_subs
    from memory.entitlement
    where state = 'paid'
      and (not cancel_at_period_end or current_period_end is null or current_period_end > now());
    seats_cap := case when seats_cap is null then ((1 + paid_subs) * ratio_n) / ratio_m
      else least(seats_cap, ((1 + paid_subs) * ratio_n) / ratio_m) end;
  end if;
  return jsonb_build_object(
    'db_bytes', pg_database_size(current_database()),
    'storage_bytes', storage,
    'mau', mau,
    'invocations', calls,
    'egress_bytes', egress,
    'free_pool_micro_usd', pool_spent,
    'free_seats_taken', seats_taken,
    'free_seats_cap', seats_cap,
    'signups', signups,
    'month_fraction', extract(epoch from now() - month) / extract(epoch from (month + interval '1 month') - month)
  );
end $$;

do $$
declare fn text; r text; t text;
begin
  foreach t in array array['free_seat', 'signup_count', 'deleted_account'] loop
    execute format('revoke all on table memory.%I from public', t);
    foreach r in array array['memory_tenant', 'memory_console', 'anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on table memory.%I from %I', t, r); end if;
    end loop;
  end loop;
  foreach fn in array array['person_of(text)', 'count_signup(text)', 'free_seats_left()', 'take_free_seat(uuid)', 'claim_free_seat(uuid)',
    'release_free_seat()', 'keep_account(uuid,text,boolean,boolean,boolean,timestamptz)', 'leave_account(uuid)', 'signup_standing(text)',
    'reserve_email(text,text,text,boolean,boolean,integer,integer,integer)', 'unsend_email(bigint)', 'give_seat_back(text)', 'cost_reading()'] loop
    execute format('revoke all on function memory.%s from public', fn);
    foreach r in array array['memory_tenant', 'memory_console', 'anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function memory.%s from %I', fn, r); end if;
    end loop;
    execute format('grant execute on function memory.%s to postgres', fn);
  end loop;
end $$;
