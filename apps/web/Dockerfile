FROM node:22-alpine
WORKDIR /repo

# Package files first: the install layer is reused unless a package.json or yarn.lock changes
COPY package.json yarn.lock ./
COPY apps/web/package.json ./apps/web/
COPY apps/core-api/package.json ./apps/core-api/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/database/package.json ./packages/database/
# Slow/flaky network: wait up to 10 min per request and fetch fewer packages at once
RUN yarn install --frozen-lockfile --network-timeout 600000 --network-concurrency 4

COPY . .
ARG NEXT_PUBLIC_CORE_API_URL=http://localhost:4000
ENV NEXT_PUBLIC_CORE_API_URL=$NEXT_PUBLIC_CORE_API_URL
RUN yarn --cwd apps/web build

WORKDIR /repo/apps/web
ENV NODE_ENV=production
EXPOSE 3000
CMD ["yarn", "start", "-p", "3000"]
