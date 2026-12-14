# 使用构建机架构运行编译器和 npm，避免在 QEMU 下执行 V8。
FROM --platform=$BUILDPLATFORM node:22-alpine AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/

FROM manifests AS build
RUN npm ci
COPY . .
RUN npm run build

# 当前服务端依赖均为 JS；将来引入原生扩展时需改为目标架构编译。
FROM manifests AS runtime-deps
ARG TARGETARCH
RUN arch="$TARGETARCH"; if [ "$arch" = amd64 ]; then arch=x64; fi; \
    npm ci --omit=dev -w server --cpu="$arch" --no-audit --no-fund && \
    test -z "$(find /app -name '*.node' -print -quit)" && \
    mkdir -p /app/logs /app/data && chown node:node /app/logs /app/data

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production TZ=UTC ORBOX_DOCKER=1 DATA_DIR=/app/data
COPY --from=runtime-deps /app/ ./
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/server/migrations server/migrations
COPY --from=build /app/web/dist web/dist
# /app/data 保存安装向导写入的配置（数据库连接、密钥），需要挂载卷
USER node
EXPOSE 8787
CMD ["node", "server/dist/index.js"]
