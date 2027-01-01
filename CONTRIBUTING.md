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
blood test --tag db    # needs `sh tools/stack.sh up`
blood lint    # no new warnings; the old ones have an issue
node tests/settings_doc.mjs
```

After a change under `studio/assets` run `node studio/embed.mjs`. Comparison suites under `tests/` need the official
containers: `sh tools/stack.sh up`, then see the header of each script. A change of speed needs numbers from `bench/`.

## Where the behaviour may come from

Public documentation, RFCs, the traffic of supabase-js and the observable answers of the official containers. Do not
copy source code, texts, icons or styles of Supabase, PostgREST or similar projects into this one.
