FROM node:22-alpine
RUN apk add --no-cache su-exec
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data PORT=3000 PUID=1000 PGID=1000
COPY package*.json ./
RUN npm ci --omit=dev
COPY server.js docker-entrypoint.sh ./
COPY public ./public
VOLUME /data
EXPOSE 3000
ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["node", "server.js"]
