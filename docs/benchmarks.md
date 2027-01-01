# Benchmarks

Bloodbase beside the official containers of self-hosted Supabase, measured on one laptop on 2027-01-01. Read them as
rough sizes: the laptop was also doing other work and single rounds vary a lot (see the ranges). Run them yourself on
your hardware before you decide anything.

## How it was measured

- Intel Core Ultra 7 255H (16 cores), 29 GB memory, NVMe disk, Linux 7.0, Docker 29.9, `wrk` 4.1.
- PostgREST v14.18, GoTrue v2.200.0, storage-api v1.112.8, postgres-meta v1.1.1, realtime v2.190.20, PostgreSQL 17.
  Bloodbase built with Blood 0.0.28 as a normal program; the official services ran in their containers.
- Servers pinned to three cores, PostgreSQL to three others, the load to two more. Both sides used equal copies of the
  same database and up to 16 database connections (GoTrue has no pool limit by default and was much slower without one).
- Five rounds of two seconds per case; the order of the two sides changes each round. Tables show the median round.
- 16 clients unless the table says otherwise. No request failed on either side.
- No gateway stands before the official services here. A real Supabase setup has one, which adds work on that side.
- Scripts: `bench/run.mjs` (REST), `bench/stack.mjs` (everything else), `bench/setup.sql` (tables).

## REST, requests a second

| Case | PostgREST | slowest–fastest round | Bloodbase | slowest–fastest round |
|---|---|---|---|---|
| One row by key, 1 client | 924 | 761–2,506 | 5,652 | 3,270–8,874 |
| One row by key, 16 clients | 8,973 | 5,736–15,738 | 34,020 | 14,641–54,460 |
| One row by key, 64 clients | 7,352 | 4,550–11,301 | 34,839 | 22,428–44,762 |
| One row and a joined row | 6,483 | 5,164–9,165 | 27,727 | 15,190–30,598 |
| Signed-in user, row security | 8,082 | 4,633–9,144 | 23,301 | 11,567–24,456 |
| Newest 100 of a million rows | 7,276 | 5,075–7,371 | 13,653 | 13,278–14,945 |
| 1,000 rows | 2,447 | 2,341–2,632 | 2,874 | 2,693–2,983 |
| 20 rows and an exact count | 4,201 | 3,592–4,619 | 5,724 | 5,425–6,429 |
| Insert one row | 5,252 | 2,209–7,388 | 6,737 | 2,439–7,393 |

Where PostgreSQL does most of the work (1,000 rows, counts, inserts) the two are close.

## Login, files and admin API

| Case | Official, requests/s | p99 ms | Bloodbase, requests/s | p99 ms |
|---|---|---|---|---|
| Password sign-in (the password hash is the cost) | 38 | 372 | 42 | 301 |
| Who is logged in (`GET /user`) | 4,892 | 8.0 | 16,628 | 2.3 |
| Download 10 KB | 1,250 | 26.9 | 8,108 | 5.3 |
| Download 10 MB | 48 | 141 | 341 | 23.2 |
| List 100 files | 551 | 80.5 | 1,559 | 20.6 |
| List tables with columns | 85 | 72.0 | 200 | 31.6 |
| `select 1` through the admin API | 520 | 26.4 | 16,720 | 3.3 |

**Uploads of 10 KB** are limited by the disk, whose speed changed tenfold between rounds. So what counts here is how often
the disk has to flush for one upload; `bench/uploads.mjs` takes that from the kernel. The servers take turns; median of
21 rounds of one second, with the slowest and fastest round:

| | Flushes per upload, 1 client | Uploads a second, 1 client | Flushes per upload, 16 clients | Uploads a second, 16 clients |
|---|---|---|---|---|
| Official | 1.0 | 121 (54 to 193) | 0.7 | 466 (290 to 709) |
| Bloodbase before this change | 3.0 | 69 (8 to 131) | 0.8 | 791 (54 to 848) |
| Bloodbase now | 2.1 | 88 (9 to 185) | 0.7 | 908 (60 to 1,032) |

Bloodbase flushes the file and the database row before it answers. The official service flushed about once per
upload, which is what the row alone needs. One client at a time, it is therefore faster than Bloodbase.

## Realtime, 150 clients

| | Official | Bloodbase |
|---|---|---|
| Message to 129 clients, p50 / p99 | 1.76 / 5.35 ms | 0.81 / 2.67 ms |
| Table change to 20 clients, p50 / p99 | 292 / 514 ms | 60 / 111 ms |
| Arrived | 100% | 100% |
| Private memory | 84.5 MB | 15.5 MB |

## Memory, CPU and start

| | Official | Bloodbase |
|---|---|---|
| Idle: private memory | 562 MB (7 containers, with Studio and imgproxy) | 10 MB (18 MB with the shared program code) |
| Idle: share of one core | 4.7% | 0.55% |
| Idle: threads | 259 | 36 |
| Peak private memory under load | login 21, files 334, admin API 141 MB | login 19, files 31, admin API 20 MB |
| Start | login and REST about 0.2 s, the others 1.1–1.5 s each, container start included | 0.03–0.08 s, no container |
| Slowest 1% with 200 clients (REST) | 143 ms | 17.5 ms |
| Program | | 10.8 MB |

Image resizing and Edge Functions need an extra process on both sides; Bloodbase's numbers do not include them. Uploads of
1 MB files raised its resident memory to 64–68 MB, where it stayed. Since issue #13 that is 25 MB after 400 uploads and 400 downloads of 1 MB one after another (72 MB before), and 42–46 MB after eight clients at once (79 MB before): `tests/storage_rss.mjs`.
