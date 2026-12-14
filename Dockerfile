FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    fonts-noto-core \
    fonts-noto-extra \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

ENV NODE_ENV=production
ENV PORT=3000
ENV FFMPEG_PATH=ffmpeg
ENV KHMER_FONT_DIR=/usr/share/fonts/truetype/noto
ENV KHMER_FONT_FILE=/usr/share/fonts/truetype/noto/NotoSansKhmer-Bold.ttf

EXPOSE 3000

CMD ["node", "server.js"]
