-- ============================================================
-- 1. audit_log.user_id: drop the foreign key. Since 0030 audit rows outlive
--    their tenant, but this key (no ON DELETE action) still pointed at the
--    tenant's users, so deleting any tenant whose users had an audited action
--    failed and rolled back. Not re-added with ON DELETE SET NULL on purpose:
--    that would erase who acted from the trail 0030 set out to keep. New rows
--    still have to name the caller (audit_log_insert, 0042).
-- ============================================================
alter table public.audit_log drop constraint if exists audit_log_user_id_fkey;

-- ============================================================
-- 2. daily_tasks / notifications: the row's tenant_id was checked but not the
--    person it is for, so a direct API call could put a task or notification
--    in front of a user of another tenant. The subquery runs under the
--    caller's own users_select policy, which covers every colleague, so
--    assigning to or notifying one still works.
-- ============================================================
drop policy if exists "daily_tasks_insert" on public.daily_tasks;
create policy "daily_tasks_insert" on public.daily_tasks for insert
  with check (
    public.is_super_admin()
    or (tenant_id = public.current_tenant_id() and user_id = auth.uid())
    or (
      tenant_id = public.current_tenant_id()
      and assigned_by = auth.uid()
      and public.current_role() in ('company_admin', 'manager')
      and exists (
        select 1 from public.users u
        where u.id = daily_tasks.user_id
          and u.tenant_id = public.current_tenant_id()
      )
    )
  );

drop policy if exists "notifications_insert" on public.notifications;
create policy "notifications_insert" on public.notifications for insert
  with check (
    public.is_super_admin()
    or (
      tenant_id = public.current_tenant_id()
      and exists (
        select 1 from public.users u
        where u.id = notifications.user_id
          and u.tenant_id = public.current_tenant_id()
      )
    )
  );

-- ============================================================
-- 3. performance_snapshots: the one table 0037 missed. Any tenant member could
--    rewrite or delete the history of KPI results. Same shape as 0037: the
--    only writer (updateScorecardRow) uses the service role.
-- ============================================================
drop policy if exists "performance_snapshots_all" on public.performance_snapshots;
drop policy if exists "performance_snapshots_select" on public.performance_snapshots;
create policy "performance_snapshots_select" on public.performance_snapshots for select
  using (public.is_super_admin() or tenant_id = public.current_tenant_id());
drop policy if exists "performance_snapshots_write" on public.performance_snapshots;
create policy "performance_snapshots_write" on public.performance_snapshots for all
  using (public.is_super_admin()) with check (public.is_super_admin());
