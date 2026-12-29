-- A subscription Clyde has still to end. Redeeming an invite and deleting an account write 'cancel_wanted' with the
-- subscription's id in the transaction that stops using it, and the row goes once the provider has ended it, so one that
-- doesn't answer is asked again every hour (billing/lapse.ts). The check only lets one more action through, so the function
-- from before this migration keeps working. Idempotent: safe to rerun.
--
-- Give up on a lock after 5 seconds rather than make every request queue behind this one (R94).
set lock_timeout = '5s';

alter table memory.billing_action drop constraint if exists billing_action_action_check;
alter table memory.billing_action add constraint billing_action_action_check
  check (action in ('cancel', 'refund', 'usage', 'cancel_wanted'));
