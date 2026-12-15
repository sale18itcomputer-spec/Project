-- 1. Plain-text passwords: sign-in uses Supabase Auth only. Auditing is off for this update because
--    the audit trail keeps old values and would preserve the passwords.
ALTER TABLE public.users DISABLE TRIGGER trg_audit;
UPDATE public.users SET "Password" = NULL WHERE "Password" IS NOT NULL;
ALTER TABLE public.users ENABLE TRIGGER trg_audit;
ALTER TABLE public.users ADD CONSTRAINT users_password_never_stored CHECK (coalesce("Password", '') = '');

-- 2. Only a signed-in, active Admin may change staff records. Reading stays open until the main lock.
CREATE OR REPLACE FUNCTION public.is_active_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users u
    WHERE lower(trim(u."Email")) = lower(auth.jwt() ->> 'email')
      AND u."Role" = 'Admin' AND u."Status" = 'Active');
$$;
REVOKE ALL ON FUNCTION public.is_active_admin() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.is_active_admin() TO authenticated, service_role;

DROP POLICY IF EXISTS "Enable all access for users" ON public.users;
DROP POLICY IF EXISTS allow_all_insert ON public.users;
DROP POLICY IF EXISTS allow_all_update ON public.users;
DROP POLICY IF EXISTS allow_all_delete ON public.users;
CREATE POLICY users_admin_insert ON public.users FOR INSERT TO authenticated WITH CHECK (public.is_active_admin());
CREATE POLICY users_admin_update ON public.users FOR UPDATE TO authenticated USING (public.is_active_admin()) WITH CHECK (public.is_active_admin());
CREATE POLICY users_admin_delete ON public.users FOR DELETE TO authenticated USING (public.is_active_admin());
