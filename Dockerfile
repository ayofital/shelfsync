# One image for both the service and the mock marketplaces.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
USER node
EXPOSE 3000 4010
CMD ["node", "src/server.js"]
