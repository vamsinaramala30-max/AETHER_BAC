// Defense-in-depth: never allow unit tests to write to live Supabase Storage.
// Intentionally avoid importing database/client here so unit tests do not
// eagerly load production .env credentials before mocking or configuring env.
process.env.STORAGE_DRIVER = 'local';
process.env.ALLOW_LIVE_SUPABASE_IN_TESTS = 'false';
