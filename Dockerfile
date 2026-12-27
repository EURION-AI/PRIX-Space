# Stage 1: Build & Compile (Builder)
FROM node:20-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build && \
    npm prune --omit=dev

# Stage 2: Production Runtime (Final)
FROM node:20-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g oxlint --no-audit --no-fund || true

WORKDIR /app

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/lib ./lib
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/*.md ./
COPY --from=builder /app/prompts ./prompts

EXPOSE 7860
ENV PORT=7860
ENV NODE_ENV=production
ENV LOG_LEVEL=warn

CMD ["npm", "start"]
