FROM node:24-bookworm-slim
RUN for v in 0.0.28 0.0.80 0.0.88; do n=mcp-$(echo $v | tr . -); d=/var/lib/mcp-gateway/servers/$n; mkdir -p $d && cd $d && npm install --ignore-scripts --no-audit --no-fund --save-exact @playwright/mcp@$v || exit 1; done; chown -R node:node /var/lib/mcp-gateway
RUN mkdir -p /opt/mcp-gateway && chmod 755 /opt/mcp-gateway
COPY --chmod=0444 code/*.mjs /opt/mcp-gateway/
USER node
WORKDIR /tmp
ENTRYPOINT ["node", "/opt/mcp-gateway/server.mjs"]
