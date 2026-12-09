# Node runs the TypeScript directly, so there is no build stage and nothing to
# go stale between what is tested and what is deployed.
FROM node:24-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN apt-get update \
  && apt-get install -y --no-install-recommends gosu \
  && rm -rf /var/lib/apt/lists/* \
  && npm ci --omit=dev --ignore-scripts
COPY --chown=node:node src ./src
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/raise-treasury-entrypoint

RUN mkdir -p /data/receipts /data/backups && chown -R node:node /data /app

ENV NODE_ENV=production
ENV PORT=8080
ENV RAISE_DB=/data/treasury.db
ENV RAISE_RECEIPT_DIR=/data/receipts

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]

ENTRYPOINT ["raise-treasury-entrypoint"]
CMD ["node", "src/app.ts"]
