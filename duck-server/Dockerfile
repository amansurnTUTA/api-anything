FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends chromium python3 python3-pil ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --include=dev

COPY . .

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=10000
ENV API_ANYTHING_BROWSER=/usr/bin/chromium
ENV API_ANYTHING_TLS=TLS_CHROME_122

EXPOSE 10000

CMD ["node", "--import", "tsx", "server.ts"]
