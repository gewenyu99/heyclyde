-- Approvals inside a chat card. A card's button carries a signed receipt (approvals.ts), and each receipt works once. This table holds
-- the nonces of the ones that were used, so a second use of one is refused. The row is written in the transaction that makes the
-- change, so a change that didn't happen leaves its receipt unused.
--
-- A row says nothing of what was decided: memory.grant_audit and memory.admin_audit do, with actor 'card'. It is of no use once its
-- receipt has expired, and the next use of any receipt deletes it then (approvals.ts).
set lock_timeout = '5s';
set search_path = memory, extensions, public;

create table if not exists memory.card_approval_use (
  owner_id uuid not null default memory.owner_default(),
  jti uuid not null,
  kind text not null check (char_length(kind) between 1 and 40),
  used_at timestamptz not null default now(),
  -- When the receipt ends. A nonce has to be kept until then, and no longer.
  expires_at timestamptz not null,
  primary key (owner_id, jti));
create index if not exists card_approval_use_expiry on memory.card_approval_use (owner_id, expires_at);

-- Owned like every table an owner's agents write (R48): forced row-level security, one policy for the tenant and console roles. Nobody
-- updates a row, and one is deleted only after its receipt expired, so no request can make a used receipt good again.
do $$
declare
  roles text := case when exists (select 1 from pg_roles where rolname = 'memory_console') then 'memory_tenant, memory_console' else 'memory_tenant' end;
begin
  alter table memory.card_approval_use enable row level security;
  alter table memory.card_approval_use force row level security;
  drop policy if exists tenant on memory.card_approval_use;
  execute format('create policy tenant on memory.card_approval_use for all to %s using (owner_id = (select memory.tenant())) '
    'with check (owner_id = (select memory.tenant()))', roles);
  drop policy if exists expired_only on memory.card_approval_use;
  execute format('create policy expired_only on memory.card_approval_use as restrictive for delete to %s using (expires_at < now())', roles);
  -- A project's default privileges may already have given more.
  execute format('revoke all on memory.card_approval_use from %s', roles);
  execute format('grant select, insert, delete on memory.card_approval_use to %s', roles);
end $$;

comment on table memory.card_approval_use is 'Nonces of the chat card receipts that were used, until each expires. Never exported.';
