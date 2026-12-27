-- ============================================================
-- 1. Setup run lock. Saving the org chart and generating its scorecards
--    delete and rebuild rows over several requests, and nothing stopped two
--    tabs or two admins doing that at once. A run claims this column with a
--    conditional update and clears it when it ends; a claim older than 6
--    minutes belongs to a request the platform has already stopped.
-- ============================================================
alter table public.tenants add column if not exists setup_run_started_at timestamptz;

-- When the org chart was last saved. Scorecards generated before that belong
-- to an older chart, so an unfinished run may only be continued if it is newer.
alter table public.tenants add column if not exists org_chart_saved_at timestamptz;

-- ============================================================
-- 2. Backfill scorecard owners. owner_user_id was copied from the position's
--    holder at generation time, but people are linked to positions only
--    afterwards, so it was never filled in: no employee could enter results
--    or submit a scorecard. Same rule as src/lib/scorecard-ownership.ts --
--    viewers are read-only, and an inactive owner could not sign in.
-- ============================================================
update public.scorecards s
set owner_user_id = u.id
from public.position_scorecards ps
join public.org_positions p on p.id = ps.position_id
join public.users u on u.id = p.user_id
where ps.scorecard_id = s.id
  and s.owner_user_id is null
  and p.tenant_id = s.tenant_id
  and u.tenant_id = s.tenant_id
  and u.role <> 'viewer'
  and u.status = 'active';

-- ============================================================
-- 3. Remove duplicate corporate scorecards. Retrying a partly failed
--    generation could not delete the previous corporate scorecard (its
--    children still referenced it) and added another one next to it. Only
--    superseded leftovers go: nothing cascades from them, they were never
--    submitted for approval, and nobody entered a result or evidence.
-- ============================================================
delete from public.scorecards s
where s.scorecard_type = 'corporate'
  and exists (
    select 1 from public.scorecards newer
    where newer.tenant_id = s.tenant_id
      and newer.scorecard_type = 'corporate'
      and (newer.created_at, newer.id) > (s.created_at, s.id)
  )
  and not exists (select 1 from public.scorecards child where child.parent_scorecard_id = s.id)
  and not exists (select 1 from public.scorecard_versions v where v.scorecard_id = s.id)
  and not exists (
    select 1 from public.scorecard_rows r
    where r.scorecard_id = s.id
      and (coalesce(r.actual, '') <> '' or r.evidence <> '[]'::jsonb)
  );
