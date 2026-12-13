FROM node:24-alpine
WORKDIR /app
COPY --chown=node:node index.html flasher.js config*.json ./
COPY --chown=node:node js ./js
COPY --chown=node:node lib ./lib
COPY --chown=node:node css ./css
COPY --chown=node:node img ./img
COPY --chown=node:node server ./server
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.mjs"]
