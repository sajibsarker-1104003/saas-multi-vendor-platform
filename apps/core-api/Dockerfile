FROM node:22-alpine AS builder
WORKDIR /repo
COPY package.json yarn.lock* tsconfig.base.json* ./
COPY apps/core-api/package.json ./apps/core-api/
COPY packages ./packages
RUN yarn --cwd apps/core-api install --frozen-lockfile 2>/dev/null || yarn --cwd apps/core-api install
COPY apps/core-api ./apps/core-api
RUN yarn --cwd packages/contracts build && yarn --cwd packages/database build
RUN yarn --cwd apps/core-api build

FROM node:22-alpine
WORKDIR /repo/apps/core-api
ENV NODE_ENV=production
ENV NODE_PATH=/repo/node_modules:/repo/apps/core-api/node_modules
COPY --from=builder /repo/node_modules /repo/node_modules
COPY --from=builder /repo/packages /repo/packages
COPY --from=builder /repo/apps/core-api/package.json ./
COPY --from=builder /repo/apps/core-api/node_modules* ./node_modules/
COPY --from=builder /repo/apps/core-api/dist ./dist
EXPOSE 4000
CMD ["node", "dist/main.js"]