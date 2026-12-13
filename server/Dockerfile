FROM node:24-alpine AS builder

# OpenSSL is required by Prisma.
RUN corepack enable && apk add --no-cache openssl

WORKDIR /app

COPY package.json pnpm-lock.yaml ./

RUN pnpm install --frozen-lockfile

COPY . .

RUN npx prisma generate
RUN pnpm build

# --prod prunes devDependencies; the runner stage copies this node_modules as-is.
RUN pnpm prune --prod

FROM node:24-alpine AS runner

WORKDIR /app

RUN corepack enable && apk add --no-cache openssl

COPY package.json pnpm-lock.yaml ./

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma

ENV PORT=4000
EXPOSE 4000

# Non-root: a container escape should not start as root.
RUN addgroup -S nyx && adduser -S nyx -G nyx
USER nyx

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://localhost:4000/health >/dev/null 2>&1 || exit 1

CMD ["node", "dist/index.js"]
