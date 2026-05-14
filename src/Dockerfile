# Stage 1: Build & Compile (Builder)
FROM node:20-slim AS builder

# Install build-essential tools only for the builder stage
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy dependency manifests first for better layer caching
COPY package*.json ./

# Install all dependencies (including devDeps for compilation)
RUN npm install

# Copy project source
COPY . .

# Compile TypeScript and then prune devDependencies
RUN npm run build && \
    npm prune --omit=dev

# Stage 2: Production Runtime (Final)
FROM node:20-slim

# Install only the bare essentials for runtime: Git, Python, and CA Certificates
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    python3 \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy only the production-ready assets from builder
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/lib ./lib
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/*.md ./

# Hugging Face configuration
EXPOSE 7860
ENV PORT=7860
ENV NODE_ENV=production

# Use a non-root user for security (optional but recommended for production)
# RUN useradd -m prixuser
# USER prixuser

# Start the PRIX service
CMD ["npm", "start"]
