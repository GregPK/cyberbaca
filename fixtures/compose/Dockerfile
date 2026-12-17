FROM node:24-alpine
WORKDIR /workspace
COPY src/domain.ts src/domain.ts
COPY fixtures/lab.ts fixtures/server.ts fixtures/application-log.ts fixtures/
USER node
CMD ["node", "/workspace/fixtures/server.ts"]
