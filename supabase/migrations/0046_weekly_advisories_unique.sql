-- weekly_advisories is meant to hold one row per position and week, but
-- nothing enforced it. Running the weekly job a second time in the same week
-- added a second row, and the dashboard, which expects a single one, then
-- showed no advisory at all.
--
-- Code still inserting without checking first keeps working: a repeated
-- insert now fails with a unique violation instead of adding a duplicate.
-- Rows with a null position_id are unaffected.
--
-- One block, so the clean-up and the index are applied together, with writers
-- held off in between.
do $$
begin
  lock table public.weekly_advisories in share row exclusive mode;

  -- Keep the newest row per position and week.
  delete from public.weekly_advisories a
  using (
    select id,
           row_number() over (
             partition by position_id, week_start
             order by created_at desc nulls last, id desc
           ) as rn
    from public.weekly_advisories
    where position_id is not null
  ) ranked
  where a.id = ranked.id
    and ranked.rn > 1;

  create unique index if not exists weekly_advisories_position_week_unique_idx
    on public.weekly_advisories (position_id, week_start);

  -- The unique index serves the same lookups.
  drop index if exists public.weekly_advisories_position_week_idx;
end;
$$;
