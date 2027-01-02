# Without Docker

Run the single Bloodbase program directly on Linux with your own PostgreSQL 17. This suits a machine or VM where Docker is not wanted, and it needs the same PostgreSQL settings as the container setup.

## 1. Get the program

Take a Linux release archive (`bloodbase-linux-amd64.tar.gz` or `bloodbase-linux-arm64.tar.gz`) and its `SHA256SUMS` from the project's GitHub releases:

```sh [release.sh] skip downloads a release archive
curl -fsSLO https://github.com/been-there-done-that/bloodbase/releases/download/v0.1.6/bloodbase-linux-amd64.tar.gz
curl -fsSLO https://github.com/been-there-done-that/bloodbase/releases/download/v0.1.6/SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing
sudo mkdir -p /opt/bloodbase && sudo chown "$USER" /opt/bloodbase
tar -xzf bloodbase-linux-amd64.tar.gz -C /opt/bloodbase
```

To build from source instead, you need [Blood](https://github.com/anomalyco/blood) 0.0.28 and Clang 18, which our own builds use:

```sh [build.sh] skip builds from a source checkout
BLOOD_CPU=generic blood build -o /opt/bloodbase/bloodbase
```

`BLOOD_CPU=generic` avoids CPU instructions that newer machines have and older ones do not.

## 2. Prepare PostgreSQL 17

The database must be PostgreSQL 17 with `wal_level = logical`, which realtime needs to read table changes. If your Debian or Ubuntu does not have version 17, add [PostgreSQL's own package source](https://www.postgresql.org/download/linux/) first.

```sh [postgres.sh] skip needs root and a PostgreSQL 17 install
sudo apt install postgresql-17
sudo -u postgres psql -c "ALTER SYSTEM SET wal_level = logical;"
sudo systemctl restart postgresql
sudo -u postgres psql -c "CREATE DATABASE bloodbase;"
```

On an existing server, check `SHOW wal_level;` first. Changing it needs a restart. PostgreSQL only needs to be reachable from Bloodbase; both can be on the same machine.

## 3. Write a settings file

`bloodbase init` prints a complete `.env` with new secrets. Pass the address your users will reach:

```sh [init.sh] skip writes secrets for your own machine
/opt/bloodbase/bloodbase init --url https://api.example.com > /opt/bloodbase/.env
chmod 600 /opt/bloodbase/.env
```

Add the database connection and a writable folder for stored files to that file:

```sh [env-extra.sh] skip edits your own .env
cat >> /opt/bloodbase/.env <<'EOF'
POSTGRES_HOST=127.0.0.1
POSTGRES_PORT=5432
POSTGRES_DB=bloodbase
POSTGRES_USER=postgres
BLOODBASE_STORAGE_DIR=/var/lib/bloodbase/storage
EOF
```

`init` has written a database password to the file. Give the role in PostgreSQL the same one:

```sh [role-password.sh] skip changes your own PostgreSQL
P=$(grep '^POSTGRES_PASSWORD=' /opt/bloodbase/.env | cut -d= -f2-)
sudo -u postgres psql -c "ALTER ROLE postgres PASSWORD '$P'"
```

Bloodbase reads the file in the current directory by default, or the one named by `BLOODBASE_ENV_FILE`. The values are the same as in [Settings](/settings); `init` also prints the address of this page.

## 4. Check and start

`bloodbase check` tests the settings, the database, its roles and extensions, `wal_level`, the store and the port:

```sh [check.sh]
bloodbase check
```

Before the first start it reports missing roles and extensions: the first start creates them. Everything else should say `ok`. Then start it in the foreground once to see the log:

```sh [foreground.sh] skip run on your own server
BLOODBASE_ENV_FILE=/opt/bloodbase/.env /opt/bloodbase/bloodbase
```

`curl http://localhost:8000/health` answers `ok`. On first start Bloodbase creates the missing roles, schemas, extensions and auth tables in the database (`BLOODBASE_SETUP=true`, the default).

## 5. Keep it running with systemd

Create a service user and a writable file directory, then install this unit as `/etc/systemd/system/bloodbase.service`:

```ini [bloodbase.service] skip systemd unit for your own server
[Unit]
Description=Bloodbase
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
User=bloodbase
WorkingDirectory=/opt/bloodbase
Environment=BLOODBASE_ENV_FILE=/opt/bloodbase/.env
ExecStart=/opt/bloodbase/bloodbase
Restart=on-failure
RestartSec=2
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/bloodbase

[Install]
WantedBy=multi-user.target
```

```sh [systemd.sh] skip needs root on the target machine
sudo useradd --system --home-dir /opt/bloodbase --no-create-home bloodbase
sudo mkdir -p /var/lib/bloodbase/storage
sudo chown -R bloodbase:bloodbase /opt/bloodbase /var/lib/bloodbase
sudo systemctl daemon-reload
sudo systemctl enable --now bloodbase
sudo journalctl -u bloodbase -f
```

By default a supervisor process restarts the server after a crash (`BLOODBASE_SUPERVISE=true`); systemd restarts it if the supervisor itself stops. Read the log to see any crash.

## Next steps

The program listens on this machine only. Put HTTPS in front of it on the same machine: that is how others reach it — see [Production](/guides/production). With the proxy on another machine, set `BLOODBASE_LISTEN_ALL=true` and let your firewall admit only the proxy. Use the dashboard at `http://localhost:8000` with `DASHBOARD_USERNAME` and `DASHBOARD_PASSWORD` from `.env`, or follow [Quick start](/guides/quickstart) from step 2.

## Different from Supabase

- Supabase's local stack is a set of Docker containers; here one binary serves every API and the dashboard, with PostgreSQL and optional extra containers of your own choosing.
- With no `SMTP_HOST` set, mail is off and sign-up needs no address confirmation.
- Image resizing needs a separate imgproxy server and `IMGPROXY_URL`; Edge Functions need the optional runtime and `FUNCTIONS_URL`.
- The Blood libraries' cryptography is not independently audited; put HTTPS in front and keep backups.

## More

- Supabase's docs: [Local development](https://supabase.com/docs/guides/local-development), [Docker and native runtimes](https://supabase.com/docs/guides/local-development/docker-and-native-runtimes), [Self-hosting with MCP](https://supabase.com/docs/guides/self-hosting/enable-mcp).
- Our reference: [Settings](/settings), [Command line](/cli), [Production](/guides/production), [Compatibility in detail](/compat).
