# Debian, not Alpine: LiveKit's native modules (rtc-node, onnxruntime for Silero VAD, local-inference)
# are built for glibc only.
FROM node:24-bookworm-slim AS build
WORKDIR /app
# Uses the pnpm version pinned in package.json's packageManager field.
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/voice/package.json apps/voice/
RUN pnpm install --frozen-lockfile --filter @voicemate/voice
COPY apps/voice apps/voice
RUN pnpm --filter @voicemate/voice build \
  && pnpm --filter @voicemate/voice deploy --legacy --prod /out

FROM node:24-bookworm-slim
# rtc-node joins rooms from native code, which trusts the system's certificates, not Node's.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/package.json ./
COPY --from=build /out/node_modules node_modules
COPY --from=build /app/apps/voice/dist dist
USER node
# Health only (200 while registered with LiveKit). The worker itself only connects out.
EXPOSE 8081
CMD ["node", "dist/main.js", "start"]
