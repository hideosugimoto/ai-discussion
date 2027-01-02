-- v11: count each subscriber's monthly allowance from their own billing date.
--
-- Why: the cap used to reset on the 1st (UTC) while Stripe bills from the
-- sign-up date, so someone joining on the 31st got two full allowances for one
-- payment.
--
-- billing_anchor: 'YYYY-MM-DD HH:MM:SS' (UTC), Stripe's billing_cycle_anchor.
-- NULL means "unknown" and keeps the old calendar-month behaviour.
--
-- Additive and nullable. The code also works before this is applied (it falls
-- back to the calendar month), so the order of deploy and migration is free.

ALTER TABLE users ADD COLUMN billing_anchor TEXT;
