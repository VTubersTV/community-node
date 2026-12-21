# VTubers.TV node agent. Runs the TypeScript sources directly (Node type stripping); no dependencies.
FROM node:24-alpine
WORKDIR /app
COPY src ./src
# A fixed id: MediaMTX runs as the same user (docker-compose.yml), so the agent can delete the
# recordings MediaMTX writes and MediaMTX can read the certificates the agent writes.
RUN addgroup -S -g 10001 agent && adduser -S -u 10001 -G agent agent \
  && mkdir -p /data /certs /recordings && chown agent:agent /data /certs /recordings
USER agent
ENV NODE_ENV=production NODE_NO_WARNINGS=1
VOLUME ["/data"]
EXPOSE 9000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:9000/healthz >/dev/null || exit 1
ENTRYPOINT ["node", "src/main.ts"]
CMD ["run"]
