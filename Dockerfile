FROM node:22-slim
WORKDIR /app
ENV OPENUI_TELEMETRY_DISABLED=1
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build:web && npm prune --omit=dev
# Reminders and memory are written here, by the unprivileged user.
RUN mkdir -p data && chown node data
USER node
# A container is reached through its published port, so it listens on every interface.
ENV PORT=3000 HOST=0.0.0.0
EXPOSE 3000
CMD ["npm", "start"]
