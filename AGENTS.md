# Bloodbase

Supabase-compatible backend in Blood. Run `blood guide` before writing Blood, and read `docs/interfaces.md` before using another module. `CONTRIBUTING.md` has the branch and pull request rules.

- Do not read or copy the source of Supabase services, Supabase Studio, PostgREST or GoatBase. Public docs and observed behaviour only.
- A runtime trap kills the server: request data never reaches `[i]`, slicing, unchecked arithmetic or narrowing casts.
- SQL values are parameters. Identifiers go through `pg.quote_ident`.
- Finish with `blood check` and `blood test` clean and no new `blood lint` warnings.
