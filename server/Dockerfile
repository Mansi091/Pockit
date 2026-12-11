# Pockit API image. Build from the PROJECT ROOT:
#   docker build -f server/Dockerfile -t pockit-api .
# The image also carries the SQL migrations so it can run them (see compose).

FROM node:24-alpine AS build
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npx tsc -p tsconfig.json

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/server/dist ./dist
# Migrations: compatibility layer + Pockit's existing migrations (unchanged)
COPY server/db ./db
COPY supabase/migrations /app/supabase/migrations
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:4000/health || exit 1
CMD ["node", "dist/index.js"]
