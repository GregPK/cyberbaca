FROM node:24-alpine AS worker
WORKDIR /workspace
RUN mkdir /state && chown node:node /state && chmod 700 /state
COPY package.json ./
COPY src/ src/
USER node
CMD ["node", "src/cli.ts", "run"]

FROM node:24-alpine AS pi-dependencies
WORKDIR /workspace
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM worker AS worker-pi
USER root
RUN install -d -m 700 -o node -g node /pi-auth
COPY --from=pi-dependencies /workspace/node_modules ./node_modules
USER node

FROM node:24-alpine AS dashboard
WORKDIR /workspace
COPY package.json ./
COPY src/ src/
COPY dashboard/ dashboard/
COPY HOMELAB_SRE_SPEC.html .
COPY deploy/dashboard-server.mjs deploy/operator-api.mjs deploy/
USER node
CMD ["node", "deploy/dashboard-server.mjs"]
