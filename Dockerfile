FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY --chown=node:node . .
RUN mkdir -p /app/data && chown node:node /app/data

ENV NODE_ENV=production
ENV BOT_DATA_PATH=/app/data/sessions.json

USER node

CMD ["npm", "start"]
