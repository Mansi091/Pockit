# Pockit website image.
#
# Build from the PROJECT ROOT (the folder with package.json):
#   docker build -f deploy/web/Dockerfile \
#     --build-arg EXPO_PUBLIC_SUPABASE_URL=https://api.pockit.yourcompany.com \
#     --build-arg EXPO_PUBLIC_SUPABASE_ANON_KEY=<ANON_KEY from Supabase .env> \
#     -t pockit-web .
#
# The two values are PUBLIC (they end up in the browser anyway) and are baked
# into the built website — rebuild the image if the server address changes.
# Never pass the service-role key, database password or Gemini key here.

# ── 1. Build the static website ────────────────────────────────────────
FROM node:24-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .

ARG EXPO_PUBLIC_SUPABASE_URL
ARG EXPO_PUBLIC_SUPABASE_ANON_KEY
ENV EXPO_PUBLIC_SUPABASE_URL=$EXPO_PUBLIC_SUPABASE_URL \
    EXPO_PUBLIC_SUPABASE_ANON_KEY=$EXPO_PUBLIC_SUPABASE_ANON_KEY \
    CI=1

RUN test -n "$EXPO_PUBLIC_SUPABASE_URL" && test -n "$EXPO_PUBLIC_SUPABASE_ANON_KEY" \
    || (echo "Pass --build-arg EXPO_PUBLIC_SUPABASE_URL and EXPO_PUBLIC_SUPABASE_ANON_KEY" && exit 1)
RUN npx expo export --platform web --output-dir dist

# ── 2. Serve it with Nginx ─────────────────────────────────────────────
FROM nginx:1.27-alpine
COPY deploy/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
# Email templates for the 6-digit codes (read by Supabase Auth, see docs/SELF_HOSTING.md).
COPY deploy/email-templates /usr/share/nginx/html/email-templates
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1/healthz || exit 1
