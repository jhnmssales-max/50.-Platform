-- A won lead that nobody is paid for: a house account.
--
-- WHAT WAS WRONG
-- Marking a lead won demanded a closer. rep_leads_won_has_closer made that a
-- database rule, so there was no way to record the companies that nobody sold
-- -- the in-house ones, the dealer-referred ones, the leads Joseph enters and
-- closes himself. The dashboard simply refused to mark them won, which left
-- real signed companies sitting in the pipeline as open leads.
--
-- The house-account idea already existed one layer down: assign_rep takes both
-- rep ids null and says so in its own comment, and build_dealer only writes a
-- rep_assignments row when a lead names at least one rep. So the earnings path
-- has always been house-account-safe. Only the lead itself could not say it.
--
-- WHAT CHANGES
-- A won lead still has to carry the date it was won -- that is what the
-- earnings and reporting windows read, and a won lead without one is a bug.
-- It no longer has to name a rep. No closer means no rep_assignments row,
-- which means nobody earns: the same thing the constraint was protecting, now
-- expressed where it belongs rather than by refusing the row.
--
-- The API keeps its own guard, so an accidentally empty field is still a 400
-- rather than a silent house account: staff have to say house_account
-- explicitly. This migration widens what the database allows; it does not make
-- a missing closer the default anywhere.
--
-- REPLAYABLE
-- Migrations here are applied by hand in the Supabase SQL editor, so this one
-- was run as two statements against production before the file settled. A
-- replay of the whole directory would then have failed on a constraint that
-- was already gone, and taken everything after it down with it. Written so
-- running it twice is the same as running it once.
begin;

alter table rep_leads drop constraint if exists rep_leads_won_has_closer;
alter table rep_leads drop constraint if exists rep_leads_won_has_date;

alter table rep_leads add constraint rep_leads_won_has_date
  check (status <> 'won' or closed_on is not null);

comment on constraint rep_leads_won_has_date on rep_leads is 'A won lead must carry the date it was won. It need not name a rep: no closer and no onboarder is a house account, which earns nobody anything.';

comment on table rep_leads is 'A prospective (or signed) dealer a rep brought in. Credit goes to whoever CLOSES the lead (closed_by_rep_id), not to whoever found it; the finder is recorded and earns nothing. A won lead naming no rep at all is a house account -- in-house companies, dealer referrals, leads Joseph closes himself -- and nobody is paid for it. The money follows rep_assignments, not this table.';

commit;
