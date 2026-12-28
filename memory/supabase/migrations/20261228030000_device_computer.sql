-- Two computers can share a name, so each one's installer keeps an id of its own and sends it when it connects. It says whether
-- a claim comes from a computer that is already connected or from another one. Additive and optional: a computer connected
-- before this has none, and the function from before this migration keeps working. Idempotent: safe to rerun.
--
-- Give up on a lock after 5 seconds rather than make every request queue behind this one (R94).
set lock_timeout = '5s';

alter table memory.device add column if not exists computer text;
