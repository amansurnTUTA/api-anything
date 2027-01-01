FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends chromium python3 python3-pil ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ARG SING_BOX_VERSION=1.11.0
RUN curl -fsSL -o /tmp/sb.tgz https://github.com/SagerNet/sing-box/releases/download/v${SING_BOX_VERSION}/sing-box-${SING_BOX_VERSION}-linux-amd64.tar.gz \
  && tar -xzf /tmp/sb.tgz -C /tmp \
  && mv /tmp/sing-box-${SING_BOX_VERSION}-linux-amd64/sing-box /usr/local/bin/sing-box \
  && chmod +x /usr/local/bin/sing-box \
  && rm -rf /tmp/sb.tgz /tmp/sing-box-*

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
