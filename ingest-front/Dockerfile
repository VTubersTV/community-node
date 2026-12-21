# VTubers.TV RTMPS ingest front. Built from the repository root: docker compose -f ingest-front/docker-compose.yml build
FROM node:24-alpine
WORKDIR /app
COPY agent/src ./agent/src
COPY ingest-front/src ./ingest-front/src
RUN addgroup -S -g 10002 front && adduser -S -u 10002 -G front front
USER front
ENV NODE_ENV=production NODE_NO_WARNINGS=1
EXPOSE 443 9100
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:9100/healthz >/dev/null || exit 1
ENTRYPOINT ["node", "ingest-front/src/main.ts"]
