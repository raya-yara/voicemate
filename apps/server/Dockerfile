FROM node:24-alpine AS build
WORKDIR /app
# Uses the pnpm version pinned in package.json's packageManager field.
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/voice/package.json apps/voice/
RUN pnpm install --frozen-lockfile --filter @voicemate/server
COPY apps/server apps/server
RUN pnpm --filter @voicemate/server build \
  && pnpm --filter @voicemate/server deploy --legacy --prod /out

# No browser here: in Docker it has a container of its own (docker/browser).
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/package.json ./
COPY --from=build /out/node_modules node_modules
COPY --from=build /app/apps/server/dist dist
USER node
EXPOSE 3001
CMD ["node", "dist/index.js"]
