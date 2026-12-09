Source of the live RevUp Worker as of 9 Dec 2026 (versions 135 to 137). Before this commit the repo did not contain the
TableBuzz shared-number guard (src/tablebuzz.ts and two lines in receptionist.ts) or the logo wrapper (recovery/*).
Deploying plain `wrangler deploy` from src/worker.ts would drop both. Build the live shape with recovery/build.sh.
Rollback: Cloudflare version 8f8294ed-5fa9-4ca8-bd7f-0f79ecb0665e (guard on), bc66d062-ed23-41a0-9bd6-35cb9fe647a2 (pre-guard).
