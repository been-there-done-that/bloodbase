# Without Docker

Run the single Bloodbase program directly on Linux with your own PostgreSQL 17. This suits a machine or VM where Docker is not wanted, and it needs the same PostgreSQL settings as the container setup.

## 1. Get the program

Take a Linux release archive (`bloodbase-linux-amd64.tar.gz` or `bloodbase-linux-arm64.tar.gz`) and its `SHA256SUMS` from the project's GitHub releases:

```sh [release.sh] skip downloads a release archive
curl -fsSLO https://github.com/been-there-done-that/bloodbase/releases/download/v0.1.0/bloodbase-linux-amd64.tar.gz
curl -fsSLO https://github.com/been-there-done-that/bloodbase/releases/download/v0.1.0/SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing
tar -xzf bloodbase-linux-amd64.tar.gz -C /opt/bloodbase
```

To build from source instead, you need [Blood](https://github.com/anomalyco/blood) 0.0.28 and Clang 16 or newer:

```sh [build.sh] skip builds from a source checkout
BLOOD_CPU=generic blood build -o /opt/bloodbase/bloodbase
```

`BLOOD_CPU=generic` avoids CPU instructions that newer machines have and older ones do not.

## 2. Prepare PostgreSQL 17

The database must be PostgreSQL 17 with `wal_level = logical`, which realtime needs to read table changes. On a fresh Debian or Ubuntu machine:

```sh [postgres.sh] skip needs root and a PostgreSQL 17 install
sudo apt install postgresql-17
sudo -u postgres psql -c "ALTER SYSTEM SET wal_level = logical;"
sudo systemctl restart postgresql
sudo -u postgres psql -c "CREATE DATABASE bloodbase;"
sudo -u postgres psql -c "ALTER ROLE postgres PASSWORD 'a-long-random-password';"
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
# POSTGRES_PASSWORD is already in .env; set the same password on the postgres role in PostgreSQL.
BLOODBASE_STORAGE_DIR=/var/lib/bloodbase/storage
EOF
```

Bloodbase reads the file in the current directory by default, or the one named by `BLOODBASE_ENV_FILE`. The values are the same as in [Settings](/settings); `init` also prints the address of this page.

## 4. Check and start

`bloodbase check` tests the settings, the database, its roles and extensions, `wal_level`, the store and the port:

```sh [check.sh]
bloodbase check
```

Every line should start with `ok`. Then start it in the foreground once to see the log:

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

Put HTTPS in front before you expose the port — see [Production](/guides/production). Use the dashboard at `http://localhost:8000` with `DASHBOARD_USERNAME` and `DASHBOARD_PASSWORD` from `.env`, or follow [Quick start](/guides/quickstart) from step 2.

## Different from Supabase

- Supabase's local stack is a set of Docker containers; here one binary serves every API and the dashboard, with PostgreSQL and optional extra containers of your own choosing.
- With no `SMTP_HOST` set, mail is off and sign-up needs no address confirmation.
- Image resizing needs a separate imgproxy server and `IMGPROXY_URL`; Edge Functions need the optional runtime and `FUNCTIONS_URL`.
- The Blood libraries' cryptography is not independently audited; put HTTPS in front and keep backups.
- Nothing else known for running the program on its own.

## More

- Supabase's docs: [Local development](https://supabase.com/docs/guides/local-development), [Docker and native runtimes](https://supabase.com/docs/guides/local-development/docker-and-native-runtimes), [Self-hosting with MCP](https://supabase.com/docs/guides/self-hosting/enable-mcp).
- Our reference: [Settings](/settings), [Command line](/cli), [Production](/guides/production), [Compatibility in detail](/compat).
