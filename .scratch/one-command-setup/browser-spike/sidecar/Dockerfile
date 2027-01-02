ARG PW_VERSION=1.63.0
FROM mcr.microsoft.com/playwright:v1.63.0-noble
ARG PW_VERSION
WORKDIR /opt/playwright
RUN npm install --ignore-scripts --no-audit --no-fund --save-exact playwright@${PW_VERSION}
USER pwuser
ENTRYPOINT ["node", "/opt/playwright/node_modules/playwright/cli.js"]
CMD ["run-server", "--port", "3333", "--host", "0.0.0.0"]
