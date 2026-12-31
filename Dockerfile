FROM node:22-alpine
# python3: the /api/code/fix endpoint tests Python snippets for real.
RUN apk add --no-cache python3
WORKDIR /app
COPY package.json ./
# No required dependencies. The optional mongodb driver installs here and
# is only used when MONGODB_URI is set.
RUN npm install --omit=dev --ignore-scripts || true
COPY . .
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
