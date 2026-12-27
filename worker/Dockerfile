FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pytest python3-pytest-cov python3-pip ca-certificates && rm -rf /var/lib/apt/lists/*
# Warm a public package cache. Only exact lockfile matches are installed at runtime.
RUN mkdir /warm /opt/wheels && cd /warm && npm install --ignore-scripts --no-audit --no-fund --cache /opt/cache jest@29.7.0 vitest@3.2.6 @vitest/coverage-v8@3.2.6 typescript@5.9.3 && cp package*.json /opt/ && cd / && rm -rf /warm && chmod -R a+rX /opt/cache
ENV HOME=/tmp CI=true PYTHONDONTWRITEBYTECODE=1
WORKDIR /work
USER 1000:1000
CMD ["sleep","600"]
