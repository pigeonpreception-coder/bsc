-- performance_scores is meant to hold one row per position, but nothing
-- enforced it. The recalculation deleted a tenant's rows and inserted new
-- ones in two separate requests, so two overlapping runs could each insert a
-- full set. Every reader that expects a single row per position then saw no
-- score at all, until the next recalculation.
--
-- With this index the recalculation can upsert on position_id instead. The
-- index is full, not partial, because the upsert's "on conflict (position_id)"
-- cannot match a partial one. Rows with a null position_id are unaffected.
--
-- Code still using delete-then-insert keeps working: a second overlapping
-- insert now fails with a unique violation instead of duplicating every score.
--
-- One block, so the clean-up and the index are applied together, with writers
-- held off in between.
do $$
begin
  lock table public.performance_scores in share row exclusive mode;

  -- Keep the newest row per position. Scores are derived data, recalculated
  -- every night, so nothing is lost with the others.
  delete from public.performance_scores s
  using (
    select id,
           row_number() over (
             partition by position_id
             order by last_calculated desc nulls last, id desc
           ) as rn
    from public.performance_scores
    where position_id is not null
  ) ranked
  where s.id = ranked.id
    and ranked.rn > 1;

  create unique index if not exists performance_scores_position_id_unique_idx
    on public.performance_scores (position_id);

  -- The unique index serves the same lookups.
  drop index if exists public.performance_scores_position_idx;
end;
$$;
