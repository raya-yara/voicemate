FROM node:24-alpine AS build
WORKDIR /app
# Uses the pnpm version pinned in package.json's packageManager field.
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/voice/package.json apps/voice/
RUN pnpm install --frozen-lockfile --filter @voicemate/web
COPY apps/web apps/web
RUN pnpm --filter @voicemate/web build

FROM nginxinc/nginx-unprivileged:1.28-alpine
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
