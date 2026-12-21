# Archived: Old Supabase Self-Hosted Deployment

These files were part of an earlier self-hosted deployment approach that used
Supabase's own Docker Compose stack. They have been replaced by the new
Pockit self-hosted stack in `deploy/selfhost/` which uses plain PostgreSQL 17,
Keycloak and Fastify directly.

The files are kept here for reference and traceability. They are not used
by any current deployment.

## Files

- `docker-compose.yml` — old Supabase-based compose file
- `Caddyfile` — old Caddy config (routed to Supabase containers)
- `.env.example` — old environment template
- `backup.sh` — old backup script (targeted Supabase containers)
- `copy-card-photos.mjs` — old photo migration script
- `web/Dockerfile` — old Nginx-based website container
- `web/nginx.conf` — old Nginx config for the website
- `SELF_HOSTING.md` — old self-hosting documentation (from docs/)

## Current deployment

See `deploy/selfhost/` for the active deployment configuration
and `docs/DEPLOYMENT.md` for the deployment guide.
