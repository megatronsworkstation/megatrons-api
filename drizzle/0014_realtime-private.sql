-- Private Supabase Realtime channels (the API broadcasts with private = true). Clients join with
-- the token from GET /v1/realtime/token. Read access only; there are no INSERT policies, so
-- clients cannot send. Does nothing on plain Postgres (local, CI). Safe to run again.
DO $$
BEGIN
	IF to_regclass('realtime.messages') IS NULL THEN
		RETURN;
	END IF;
	EXECUTE 'DROP POLICY IF EXISTS "megatron staff read admin events" ON realtime.messages';
	EXECUTE 'DROP POLICY IF EXISTS "megatron customers read their own topic" ON realtime.messages';
	EXECUTE $policy$
		CREATE POLICY "megatron staff read admin events" ON realtime.messages
		FOR SELECT TO authenticated
		USING (
			extension = 'broadcast'
			AND (SELECT realtime.topic()) = 'admin:events'
			AND (SELECT auth.jwt() ->> 'app_role') = 'ADMIN'
		)
	$policy$;
	EXECUTE $policy$
		CREATE POLICY "megatron customers read their own topic" ON realtime.messages
		FOR SELECT TO authenticated
		USING (
			extension = 'broadcast'
			AND (SELECT realtime.topic()) = 'customer:' || (SELECT auth.jwt() ->> 'sub')
		)
	$policy$;
END $$;
