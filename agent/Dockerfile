# VTubers.TV node agent. Runs the TypeScript sources directly (Node type stripping); no dependencies.
FROM node:24-alpine
WORKDIR /app
COPY src ./src
RUN addgroup -S agent && adduser -S agent -G agent && mkdir -p /data /certs && chown agent:agent /data /certs
USER agent
ENV NODE_ENV=production NODE_NO_WARNINGS=1
VOLUME ["/data"]
EXPOSE 9000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:9000/healthz >/dev/null || exit 1
ENTRYPOINT ["node", "src/main.ts"]
CMD ["run"]
