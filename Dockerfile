FROM node:22-slim
WORKDIR /app
ENV OPENUI_TELEMETRY_DISABLED=1
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build:web && npm prune --omit=dev
USER node
ENV PORT=3000
EXPOSE 3000
CMD ["npm", "start"]
