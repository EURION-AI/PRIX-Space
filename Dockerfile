# Stage 1: Build & Compile (Builder)
FROM node:20-slim AS builder

# Install compilers ONLY in the builder stage for native modules
RUN apt-get update && apt-get install -y git python3 make g++ && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy dependency manifests
COPY package*.json ./

# Install all dependencies (including devDependencies for tsc)
RUN npm install

# Copy project source
COPY . .

# Compile TypeScript to JavaScript
RUN npm run build

# Remove development dependencies but KEEP the compiled native binaries
RUN npm prune --production

# Stage 2: Production Runtime (Final)
FROM node:20-slim

# Install only necessary runtime tools: Git (for cloning/pushing) and Python (for syntax checks)
RUN apt-get update && apt-get install -y git python3 && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy pre-compiled node_modules and lib from the builder stage
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/lib ./lib
COPY --from=builder /app/package*.json ./

# Copy optional architectural rules files
COPY --from=builder /app/*.md ./

# Hugging Face forwards to port 7860
EXPOSE 7860
ENV PORT=7860

# Start the PRIX service using the compiled output
CMD ["npm", "start"]
