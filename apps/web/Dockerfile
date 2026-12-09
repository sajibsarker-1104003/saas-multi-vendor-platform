FROM node:22-alpine AS builder
WORKDIR /repo/apps/web
COPY package.json yarn.lock* ./
RUN yarn install --frozen-lockfile 2>/dev/null || yarn install
COPY . .
RUN yarn build

FROM node:22-alpine
WORKDIR /repo/apps/web
ENV NODE_ENV=production
COPY --from=builder /repo/apps/web/package.json ./
COPY --from=builder /repo/apps/web/node_modules ./node_modules
COPY --from=builder /repo/apps/web/.next ./.next
EXPOSE 3000
CMD ["yarn", "start", "-p", "3000"]
