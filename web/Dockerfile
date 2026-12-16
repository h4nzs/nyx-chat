# --- Stage 1: Build React ---
FROM node:24-alpine AS builder

RUN corepack enable
WORKDIR /app

# Copy dependency files — including pnpm-workspace.yaml & package.json packages
# referenced by the workspace (e.g. @nyx/shared) so install does not fail.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/package.json
RUN pnpm install --frozen-lockfile

# Copy source code
COPY . .

# Build React for production
# Make sure the VITE_API_URL env variable points to a relative path for the proxy
ENV VITE_API_URL=/api 
RUN pnpm build

# --- Stage 2: Serve with Nginx ---
FROM nginx:alpine

# Copy the React build output to the Nginx folder
COPY --from=builder /app/dist /usr/share/nginx/html

# Copy konfigurasi Nginx custom kita
COPY nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 3000

CMD ["nginx", "-g", "daemon off;"]
