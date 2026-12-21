# Running Pockit on your own Ubuntu server

This guide moves Pockit from Supabase Cloud + Vercel to one Ubuntu server.
**Nothing here has been tested on a real server yet** — do the first run on a
quiet day and keep the cloud version running until step 9 passes.

```
Ubuntu server (Docker)
├─ Supabase (official Docker setup, ~10 containers)   → api.pockit.yourcompany.com
│    Postgres · Auth · Storage · API · Edge Functions · Studio
├─ pockit-web (our image: Nginx + built website)       → pockit.yourcompany.com
└─ Caddy (HTTPS for both, free Let's Encrypt certificates)
```

Replace `pockit.yourcompany.com` / `api.pockit.yourcompany.com` everywhere with
your real addresses.

---

## 0. Before you start

| Need | Detail |
|---|---|
| Server | Ubuntu 22.04/24.04, **4+ CPU, 8+ GB RAM, 50+ GB SSD** |
| Docker | Docker Engine + Docker Compose plugin (`docker compose version` works) |
| DNS | `pockit.yourcompany.com` and `api.pockit.yourcompany.com` → the server's public IP |
| Firewall | Ports **80** and **443** open. Do **not** open 5432 (database) or 8000 to the internet |
| Email (SMTP) | Host, port, user, password of a mailbox that may send mail, e.g. `no-reply@yourcompany.com` |
| Gemini | The Gemini API key (website card reading) |
| Old project | Current Supabase **database connection string** and **service role key** (Supabase dashboard → Connect / API keys) |

Folders used below: `/opt/pockit/supabase` (Supabase), `/opt/pockit/app` (this repo), `/opt/pockit/backups`.

---

## 1. Install Supabase (official Docker setup)

Official guide: <https://supabase.com/docs/guides/self-hosting/docker>.
On Ubuntu the **quick-start script** installs Docker if needed, downloads the
configuration, generates every secret and key, and asks for the addresses:

```bash
sudo mkdir -p /opt/pockit && sudo chown "$USER" /opt/pockit && cd /opt/pockit
curl -fsSL https://supabase.link/setup.sh -o supabase-setup.sh
less supabase-setup.sh          # read it before running (good practice)
sh supabase-setup.sh
mv supabase-project supabase    # this guide calls the folder /opt/pockit/supabase
```

If the script installed Docker, **log out and back in** before continuing.

Answer its questions like this:

| Prompt | Answer |
|---|---|
| `SUPABASE_PUBLIC_URL` | `https://api.pockit.yourcompany.com` |
| `API_EXTERNAL_URL` | `https://api.pockit.yourcompany.com/auth/v1` (follow the format the script / guide shows) |
| `SITE_URL` | `https://pockit.yourcompany.com` |
| `PROXY_DOMAIN` | **leave empty / skip.** Pockit's own Caddy (step 4) does HTTPS for both addresses; enabling Supabase's built-in proxy as well would fight over port 443. |

The script writes everything to `/opt/pockit/supabase/.env`. See the keys any
time with `sh run.sh secrets`. The ones Pockit needs:

| Key in `.env` | Used for |
|---|---|
| `SUPABASE_PUBLISHABLE_KEY` | the website build (step 4) and the Android app (step 8). Public. |
| `SUPABASE_SECRET_KEY` | the photo copy (step 5). **Server only — never in the app.** |
| `POSTGRES_PASSWORD` | database access |
| `DASHBOARD_USERNAME` / `DASHBOARD_PASSWORD` | Supabase Studio login (letters + numbers only) |

Then edit `/opt/pockit/supabase/.env` for email:

| Setting | Value |
|---|---|
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_ADMIN_EMAIL` | your mail server |
| `SMTP_SENDER_NAME` | `Pockit` |
| `ENABLE_EMAIL_SIGNUP` | `true` |
| `ENABLE_EMAIL_AUTOCONFIRM` | `false` (users confirm with the 6-digit code) |

Delete `.env.old` if the script left one (it contains the secrets too).

Manual install (no script) is described in the official guide; use
`sh utils/generate-keys.sh --update-env` and `sh utils/add-new-auth-keys.sh --update-env`
to create the secrets and keys.

**6-digit codes instead of links.** Pockit's screens ask for codes. In
`/opt/pockit/supabase/docker-compose.yml`, under the `auth:` service's
`environment:`, add:

```yaml
      GOTRUE_MAILER_OTP_LENGTH: 6
      GOTRUE_MAILER_OTP_EXP: 3600
      GOTRUE_MAILER_TEMPLATES_CONFIRMATION: https://pockit.yourcompany.com/email-templates/confirm-signup.html
      GOTRUE_MAILER_TEMPLATES_MAGIC_LINK: https://pockit.yourcompany.com/email-templates/login-code.html
      GOTRUE_MAILER_TEMPLATES_RECOVERY: https://pockit.yourcompany.com/email-templates/reset-password.html
      GOTRUE_MAILER_TEMPLATES_EMAIL_CHANGE: https://pockit.yourcompany.com/email-templates/change-email.html
      GOTRUE_MAILER_SUBJECTS_CONFIRMATION: "Your Pockit code"
      GOTRUE_MAILER_SUBJECTS_MAGIC_LINK: "Your Pockit sign-in code"
      GOTRUE_MAILER_SUBJECTS_RECOVERY: "Reset your Pockit password"
```

(The templates are served by the website container from step 4. Until it runs,
Auth falls back to its default emails.)

**Secrets for the Edge Functions.** Put these in the functions' secrets
(the `.env.functions` file if your version has one, otherwise under the
`functions:` service's `environment:` in `docker-compose.yml`):

```
GEMINI_API_KEY=<your Gemini key>
ALLOWED_ORIGINS=https://pockit.yourcompany.com
SCAN_DAILY_LIMIT=100
```

Pockit's functions find the server key by themselves (`SUPABASE_SERVICE_ROLE_KEY`
or the new `SUPABASE_SECRET_KEY`) — no extra setting needed.

Start it:

```bash
cd /opt/pockit/supabase
sh run.sh start          # waits until every service is healthy
docker compose ps        # all "Up (healthy)"
```

If something stays unhealthy: `sh tests/test-container-logs.sh`, then
`sh run.sh logs <service>`. After changing secrets later:
`sh run.sh recreate functions` (or `sh run.sh recreate auth` for email settings).

Supabase's gateway now answers on the server's port 8000 (not public; Caddy
forwards to it in step 4). **Do not open port 8000 in the firewall.**

---

## 2. Copy the database (keeps every user account)

Run on the server (needs the Supabase CLI: <https://supabase.com/docs/guides/local-development/cli/getting-started>).

```bash
cd /opt/pockit
OLD_DB_URL='postgresql://postgres.<ref>:<password>@<host>:5432/postgres'   # Supabase dashboard → Connect

supabase db dump --db-url "$OLD_DB_URL" -f roles.sql --role-only
supabase db dump --db-url "$OLD_DB_URL" -f schema.sql
supabase db dump --db-url "$OLD_DB_URL" -f data.sql --use-copy --data-only

# Load straight into the database container (bypasses the connection pooler).
{ cat roles.sql schema.sql; echo 'SET session_replication_role = replica;'; cat data.sql; } \
  | docker exec -i supabase-db psql -U postgres -d postgres --single-transaction -v ON_ERROR_STOP=1
```

(`supabase-db` is the database container's name in the official setup —
check with `docker compose ps`.)

This is Supabase's documented project-to-project migration; it includes the
`auth` schema (accounts, passwords) and all Pockit tables (migrations 0001–0012
are already applied in the dump). Follow the official "migrating within
Supabase" guide if any command differs in your CLI version.

**Fresh start instead (no existing users):** run every file in
`supabase/migrations/` in order (0001 → 0012) in Studio's SQL Editor.

Delete `roles.sql`, `schema.sql`, `data.sql` afterwards — they contain all data.

**Check the photo rules.** The dump may skip policies on Supabase's own
`storage` schema. In Studio → SQL Editor run:

```sql
select policyname from pg_policies where schemaname = 'storage' and tablename = 'objects';
```

You should see Pockit's `cards…` policies (from migrations 0001, 0005, 0010).
If the list is empty, re-run just the `storage.objects` policy blocks from
those migration files (and the `insert into storage.buckets` line from 0001).

---

## 3. Deploy the Edge Functions

```bash
cd /opt/pockit
git clone <your Pockit repo URL> app
mkdir -p supabase/volumes/functions/scan-card supabase/volumes/functions/admin-user-status
cp app/supabase/functions/scan-card/index.ts         supabase/volumes/functions/scan-card/index.ts
cp app/supabase/functions/admin-user-status/index.ts supabase/volumes/functions/admin-user-status/index.ts
cd supabase && sh run.sh restart functions
```

Quick check (should answer, not "not found"):
`curl -i https://api.pockit.yourcompany.com/functions/v1/scan-card -H 'apikey: <SUPABASE_PUBLISHABLE_KEY>'`
→ `401 Please sign in to scan cards.` is correct (no user signed in).

Repeat the copy + restart whenever these two files change.

---

## 4. Website + HTTPS

```bash
cd /opt/pockit/app/deploy
cp .env.example .env
nano .env        # POCKIT_DOMAIN, API_DOMAIN, ACME_EMAIL, SUPABASE_ANON_KEY (= SUPABASE_PUBLISHABLE_KEY from step 1)
docker compose up -d --build
```

Caddy requests the HTTPS certificates automatically (needs DNS + ports 80/443).
Open `https://pockit.yourcompany.com` — the sign-in page should load.

Rebuild after code changes: `git pull && docker compose up -d --build`.

---

## 5. Copy the card photos

On any machine with Node 24 and this repo (`npm install` done):

```bash
OLD_URL=https://<old-ref>.supabase.co OLD_SERVICE_KEY=<old service role key> \
NEW_URL=https://api.pockit.yourcompany.com NEW_SERVICE_KEY=<SUPABASE_SECRET_KEY from step 1> \
node deploy/copy-card-photos.mjs
```

---

## 6. Make the Super Admin

Studio (`https://api.pockit.yourcompany.com`, dashboard login from step 1) → SQL Editor.
If the database was copied, existing Super Admins are already there. Otherwise:

```sql
insert into public.platform_admins (user_id)
select id from auth.users where email = 'owner@yourcompany.com'
on conflict do nothing;
```

---

## 7. Daily backups

```bash
chmod +x /opt/pockit/app/deploy/backup.sh
sudo crontab -e
# add:
30 2 * * * /opt/pockit/app/deploy/backup.sh >> /var/log/pockit-backup.log 2>&1
```

Copy `/opt/pockit/backups` to **another machine** (NAS, second server, cloud
bucket) every day. **Test a restore once** into a spare database:
`pg_restore --clean --if-exists -d <db> pockit-db-<date>.dump`.

---

## 8. Android app

The app has the server address built in. After the server works:

```bash
npx eas env:create --environment production --name EXPO_PUBLIC_SUPABASE_URL --value "https://api.pockit.yourcompany.com"
npx eas env:create --environment production --name EXPO_PUBLIC_SUPABASE_ANON_KEY --value "<SUPABASE_PUBLISHABLE_KEY from step 1>"
npx eas build --platform android --profile production
```

(Use `eas env:update` if the variables already exist.) Old app versions keep
pointing at Supabase Cloud — everyone must install the new build.

---

## 9. Switch-over checklist

- [ ] Sign in with an existing account (password **and** 6-digit code)
- [ ] Sign up a new account — the code email arrives
- [ ] Contacts and card photos are there; add a contact; it syncs to a second device
- [ ] Scan a card on the website (Gemini) — and from a non-Pockit website it is refused
- [ ] Company: create invite, join with it, share a contact, CEO sees it on Team
- [ ] Super Admin: Dashboard, Companies, People & teams, Audit logs, Reports load
- [ ] `deploy/backup.sh` ran and the files were copied off the server
- [ ] Only ports 80/443 are reachable from outside (`nmap <server-ip>` from another machine)
- [ ] New Android build installed and signed in

When every box is ticked: announce the new app, then pause the Supabase Cloud
project and Vercel after a few weeks.

---

## Keeping it healthy

| Task | How often |
|---|---|
| `sudo apt update && sudo apt upgrade` | monthly |
| Update Supabase: `cd /opt/pockit/supabase && docker compose pull && docker compose up -d` (read the Supabase changelog first) | every few months |
| Check backups exist and are copied off the server | weekly |
| Check disk space `df -h` (photos grow) | monthly |
