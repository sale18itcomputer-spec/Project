-- Unlocking is checked on the device against its own hash; nothing reads this column.
-- A 4-6 digit code is guessable even when hashed, so the server keeps only the fact that one is set.
CREATE OR REPLACE FUNCTION public.fn_passcode_marker() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  NEW."Passcode" := 'set';
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_passcode_marker ON public.user_passcodes;
CREATE TRIGGER trg_passcode_marker BEFORE INSERT OR UPDATE ON public.user_passcodes
  FOR EACH ROW EXECUTE FUNCTION public.fn_passcode_marker();
UPDATE public.user_passcodes SET "Passcode" = 'set';
