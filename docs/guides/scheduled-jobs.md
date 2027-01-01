# Scheduled jobs

Bloodbase can run SQL on a cron schedule inside PostgreSQL. It uses the `cron` schema and the
usual `cron.schedule`, `cron.unschedule` and `cron.alter_job` functions. When the `pg_cron`
extension is already installed, Bloodbase leaves the schema and scheduling to the extension and
logs one line; a schema named `cron` that it did not create is also left alone.

The service is on by default. Set `BLOODBASE_CRON=false` to turn it off completely.

## Creating and changing jobs

Jobs run as the administrator Bloodbase logs in as (`POSTGRES_USER`), so only that role or a
superuser may manage them; the SQL editor of the dashboard runs as that role. `anon`,
`authenticated` and `service_role` have no rights on the `cron` schema, and granting them some is
not enough. To let your app add a job, write a `security definer` function for that one job. The
schema is not exposed by REST or GraphQL.

```sql
-- anonymous job, returns its job id
select cron.schedule('1 seconds', 'insert into public.events(note) values (''tick'')');

-- named job; scheduling the same name again replaces its schedule and command
select cron.schedule('nightly', '0 3 * * *', 'select public.rollup()');

-- remove by name or by id; an error when there is no such job
select cron.unschedule('nightly');
select cron.unschedule(42);

-- change a job; null arguments stay unchanged
select cron.alter_job(42, schedule := '*/5 * * * *', active := false);
```

`cron.alter_job(job_id bigint, schedule text, command text, database text, username text,
active boolean)` changes only the arguments that are not null. Changing `database` to another
database or another `username` is refused. `cron.schedule_in_database`
is refused with a clear message: jobs run only in the database where they were created.

A bad schedule is refused by `cron.schedule` and `cron.alter_job` when it is set.

## Schedule syntax

Schedules are UTC. Five fields are accepted, or an interval of whole seconds from 1 to 59.
Seconds cannot be combined with the five fields.

```
┌──────────── minute (0-59)
│ ┌──────────── hour (0-23)
│ │ ┌──────────── day of month (1-31, or $ for the last day of the month)
│ │ │ ┌──────────── month (1-12 or JAN-DEC)
│ │ │ │ ┌──────────── day of week (0-6, 0 is Sunday; 7 is also Sunday; SUN-SAT)
│ │ │ │ │
* * * * *
```

Each field accepts `*`, lists (`1,15,30`), ranges (`1-5`, `MON-FRI`, `JAN-MAR`) and steps
(`*/15`, `1-9/2`, `5/10`). Month and day names are case-insensitive. `$` is only valid in the
day-of-month field and may be combined with other days in a list.

`'<n> seconds'` runs every `n` seconds when the UTC epoch second is divisible by `n`; for
example `'10 seconds'` runs at seconds 0, 10, 20, 30, 40 and 50 of each minute.

When both day-of-month and day-of-week are restricted (neither starts with `*`), either matching
day runs the job, as in traditional cron. If one is a wildcard, the other must match.

## Tables

`cron.job` holds the jobs:

| Column | Meaning |
|---|---|
| `jobid` | Primary key, assigned by `cron.schedule` |
| `schedule` | Cron expression or `<n> seconds` |
| `command` | SQL command text |
| `nodename` | Always `localhost` |
| `nodeport` | Server port at the time the job was added |
| `database` | Database name |
| `username` | The role it runs as |
| `active` | Whether the scheduler picks the job up |
| `jobname` | Name, or null for an anonymous job; names are unique |

`cron.job_run_details` records each run: `jobid`, `runid`, `job_pid`, `database`, `username`,
`command`, `status` (`running`, `succeeded` or `failed`), `return_message`, `start_time` and
`end_time`. Rows older than seven days are removed in small batches. A failed run keeps the
error text in `return_message`.

## Execution

Every run takes a fresh PostgreSQL connection logged in as the administrator (`POSTGRES_USER`), so a command cannot leave a role, `search_path` or
temporary object behind for the next run. Jobs always run in UTC with no statement timeout.

A command may contain several statements; they run together as one query, so an error rolls the
whole command back. Successful runs record the last command tag in `return_message`.

Each server runs at most eight jobs at once on its own connections, apart from the pools that
answer HTTP requests. A run holds a per-job advisory lock: if the next occurrence is due while
the previous run of the same job is still running, it waits for it instead of overlapping.
Across servers, every scheduled occurrence runs once: a unique claim row per job and scheduled
time decides which server runs it, and a per-run advisory lock lets a starting server tell a
killed server's open run from one another server is still doing. Such orphaned runs are marked
failed (`server restarted`) at the next start and their backend is terminated. Runs missed
while no server was running are skipped, not made up.

When a server stops, its running jobs get two seconds to finish; then they are ended and marked
failed (`the server stopped`).

An idle server with no jobs asks the database twice a minute. New or changed
jobs wake the scheduler through `NOTIFY bloodbase_cron`; each job table change also notifies.


## In the dashboard

**Integrations > Cron** lists the jobs in `cron.job` with their name (or "job N" for an anonymous
job), the schedule as written and in words, a shortened command, the last run's status and time,
and an on/off switch. **New job** and **Edit job** open a side panel for the name, schedule
presets or free text, the next five UTC runs computed with the same parser before saving, and a
SQL snippet or a database function without arguments. HTTP request and Edge Function job types
are not offered because `supabase_functions.http_request()` only runs as a trigger. The runs page
of one job shows the last 100 runs from `cron.job_run_details` with status, start, duration and
message as text. A job is deleted after typing its name, or its id when it has no name.

The same page works on the tables of an installed `pg_cron` extension. With
`BLOODBASE_CRON=false`, or a `cron` schema Bloodbase did not create, the page says so in one
sentence and offers no create button. The runs query uses the index on
`cron.job_run_details (jobid, start_time)` so a large run history stays quick.
