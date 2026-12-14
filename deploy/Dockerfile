FROM node:24-alpine AS worker
WORKDIR /workspace
RUN mkdir /state && chown node:node /state && chmod 700 /state
COPY package.json ./
COPY src/ src/
USER node
CMD ["node", "src/cli.ts", "run"]

FROM node:24-alpine AS dashboard
WORKDIR /workspace
COPY package.json ./
COPY src/records.ts src/
COPY dashboard/ dashboard/
COPY HOMELAB_SRE_SPEC.html .
COPY deploy/dashboard-server.mjs deploy/
USER node
CMD ["node", "deploy/dashboard-server.mjs"]
