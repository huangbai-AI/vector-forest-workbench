FROM node:24-slim

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY dist ./dist
COPY skills ./skills
COPY *.mjs ./
COPY src/model.js src/studio-model.js src/topic-week.js ./src/

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4173
ENV WORKBENCH_DATA=/data

VOLUME ["/data"]
EXPOSE 4173

CMD ["node", "server.mjs"]
