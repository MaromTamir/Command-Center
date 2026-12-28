FROM node:18-alpine

WORKDIR /app

# Install dependencies first (cached layer)
COPY package.json .
RUN npm install --omit=dev

# Copy app
COPY server.js recurring.js ./

# Data volume mount point
RUN mkdir -p /data

EXPOSE 3000

CMD ["node", "server.js"]
