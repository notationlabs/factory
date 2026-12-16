FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json npm-shrinkwrap.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY *.ts ./
USER node
EXPOSE 8080
CMD ["node", "server.ts"]
