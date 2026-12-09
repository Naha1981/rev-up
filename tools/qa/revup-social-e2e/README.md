Local end-to-end check for the connect page, /channels and publish-on-approve.
Runs only against a throwaway local Postgres (Django migrations + tools/qa/worker-test-schema.sql applied, one active superuser,
and stub digest/crypt/gen_salt functions if pgcrypto is missing). The partner service is mocked except the bad-key check, which
calls the real partner. A real customer social account and a real post are NOT covered here.
Paths in the scripts point at /tmp; edit them for your machine. Run: node walk.mjs (needs playwright-core and Chrome).
