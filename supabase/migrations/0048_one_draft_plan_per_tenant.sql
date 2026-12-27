-- ============================================================
-- One draft strategic plan per company. The questionnaire checks for an
-- existing plan before it creates one, but two tabs saving for the first time
-- at the same moment both passed that check, and the answers of one ended up
-- in a plan nobody opened again. The app turns the unique violation into "this
-- plan was already started in another tab".
--
-- Drafts hold people's own answers, so duplicates from before are not deleted
-- here: a database that has some goes without the index, and says so.
-- ============================================================
do $$
begin
  if exists (select 1 from public.strategic_plans where status = 'draft' group by tenant_id having count(*) > 1) then
    raise warning 'strategic_plans_one_draft_per_tenant not created: some companies have more than one draft plan';
  else
    create unique index if not exists strategic_plans_one_draft_per_tenant
      on public.strategic_plans (tenant_id) where status = 'draft';
  end if;
end $$;
