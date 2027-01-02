FROM node:24-bookworm-slim
RUN mkdir -p /opt/spike && cd /opt/spike \
 && for v in 1.62.1 1.63.0 1.64.1 1.66.1; do mkdir pw-$v && (cd pw-$v && npm install --ignore-scripts --no-audit --no-fund --save-exact playwright-core@$v); done \
 && for v in 0.1.19 0.1.27; do mkdir cli-$v && (cd cli-$v && npm install --ignore-scripts --no-audit --no-fund --save-exact @playwright/cli@$v); done \
 && chown -R node:node /opt/spike
RUN mkdir -p /opt/spike/test && cd /opt/spike/test && npm install --ignore-scripts --no-audit --no-fund --save-exact @playwright/test@1.63.0
USER node
