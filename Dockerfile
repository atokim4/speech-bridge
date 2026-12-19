# speech-bridge: docker build -t speech-bridge . && docker run -p 8080:8080 speech-bridge
# AAC needs ffmpeg: docker build --build-arg WITH_FFMPEG=1 -t speech-bridge:aac .
FROM node:22.24.0-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:22.24.0-bookworm-slim
ARG WITH_FFMPEG=0
RUN if [ "$WITH_FFMPEG" = "1" ]; then apt-get update && apt-get install -y --no-install-recommends ffmpeg \
      && rm -rf /var/lib/apt/lists/*; fi
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0
# Used only if the file exists, so the slim image (no ffmpeg) simply doesn't offer aac.
ENV SPEECH_BRIDGE_FFMPEG=/usr/bin/ffmpeg
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/node.ts"]
