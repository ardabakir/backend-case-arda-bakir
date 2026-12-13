# --- build: compile TypeScript with the dev dependencies ---
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# --- runtime: production dependencies and compiled JS only ---
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# The one-off `migrate` compose service runs node-pg-migrate from this same image.
COPY migrations ./migrations
# The official image ships a non-root "node" user.
USER node
EXPOSE 3000
# node runs as PID 1 (no npm wrapper), so it receives SIGTERM directly (R2-L5).
CMD ["node", "dist/server.js"]
