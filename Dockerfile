ARG NODE_IMAGE=node:20-alpine

# pg 是现有 PostgreSQL 适配器的可选驱动，仅 AA 目标使用这一层。
FROM ${NODE_IMAGE} AS pg-driver
RUN npm install --prefix /opt/argus --omit=dev --no-audit --no-fund --ignore-scripts --no-package-lock pg@8.16.3

FROM ${NODE_IMAGE} AS runtime
RUN apk add --no-cache git ca-certificates \
    && mkdir -p /var/lib/argus/repos /var/lib/argus/settings \
    && chown -R node:node /var/lib/argus
WORKDIR /opt/argus/app
COPY app/ ./
COPY VERSION /opt/argus/VERSION
COPY local-agent/ /opt/argus/local-agent/
COPY scripts/s3-init.js /opt/argus/scripts/s3-init.js
ENV CRV_HOST=0.0.0.0 CRV_PORT=8788 ARGUS_DATA_DIR=/var/lib/argus
USER node
EXPOSE 8788
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=4 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.CRV_PORT+'/api/version').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node","server.js"]

FROM runtime AS active-active
COPY --from=pg-driver /opt/argus/node_modules /opt/argus/node_modules

# 默认构建不安装 npm 包。
FROM runtime AS standalone
