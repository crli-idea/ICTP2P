FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY web ./web
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8787 8788
VOLUME /data
ENTRYPOINT ["node", "src/cli.js"]
CMD ["coordinator", "--host", "0.0.0.0", "--advertise", "http://localhost:8787", "--data", "/data"]
