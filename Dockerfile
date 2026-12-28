FROM node:26-alpine
RUN npm i -g pnpm@12.26.0
WORKDIR /app

# Install deps first so this layer is cached until a lockfile or manifest changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY services/wallet/package.json services/wallet/
COPY services/game/package.json services/game/
COPY services/reporting/package.json services/reporting/
COPY services/migrate/package.json services/migrate/
RUN pnpm install --frozen-lockfile --prod

# Amazon's certificates, to check that the database on AWS is the real one. Not used locally.
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/rds-ca.pem

COPY packages packages
COPY services services

ARG SERVICE
ENV NODE_ENV=production SERVICE=${SERVICE}
WORKDIR /app/services/${SERVICE}
CMD ["node", "--import", "@casino/shared/instrumentation", "src/server.ts"]
