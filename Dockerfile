FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# 后端模块较多，统一复制；新增模块不会再漏进镜像
COPY --chown=node:node *.js ./
COPY --chown=node:node public ./public
RUN mkdir -p /app/data && chown -R node:node /app/data

USER node
ENV PORT=8080
ENV DB_PATH=/app/data/deepchat.db
EXPOSE 8080
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
