# Contributing

1. Every change starts from an issue. Security holes are the exception: see `SECURITY.md`.
2. Branch from `main`: `fix/<issue>-<words>`, `feat/<issue>-<words>`, `docs/<issue>-<words>` or `perf/<issue>-<words>`.
   One subject per branch, kept short.
3. Open a pull request into `main` that says `Fixes #<issue>`, what changed and which tests you ran, with their numbers.
4. The checks must pass. The pull request is squashed into one commit on `main`. Nobody pushes to `main` directly.

## Before you open a pull request

```sh
blood check && blood test --skip-tag db --skip-tag timing
blood test --tag timing
blood test --tag db    # needs `sh tools/stack.sh db`
blood lint    # no new warnings; the old ones have an issue
node tests/settings_doc.mjs
```

After a change under `studio/assets` run `node studio/embed.mjs`. Comparison suites under `tests/` need the official
containers: `sh tools/stack.sh up`, then see the header of each script. A change of speed needs numbers from `bench/`.

The upgrade suite needs the test PostgreSQL (`sh tools/stack.sh db`) and a built binary: `node tests/upgrade.mjs /tmp/bloodbase`
(optionally `node tests/upgrade.mjs /tmp/bloodbase /path/to/old-binary`). Without an old binary it takes the newest published
release at or below the new binary's version from the public GitHub release list, checks `SHA256SUMS`, and caches it in
`~/.cache/bloodbase-upgrade`. On a fresh `up_*` database it seeds every local feature with the old program, upgrades to the
new one, runs both together for ten seconds, and boots the old one again on the upgraded database; it uses ports 8630-8639
and removes its database and files afterwards.

## Where the behaviour may come from

Public documentation, RFCs, the traffic of supabase-js and the observable answers of the official containers. Do not
copy source code, texts, icons or styles of Supabase, PostgREST or similar projects into this one.
