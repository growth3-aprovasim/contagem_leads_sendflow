# Imagem base leve e oficial do Node.js 22 LTS (com suporte nativo a WebSocket)
FROM node:22-alpine

# Fuso horário de Brasília para logs e rotinas agendadas
RUN apk add --no-cache tzdata
ENV NODE_ENV=production
ENV TZ=America/Sao_Paulo
ENV PORT=3000

WORKDIR /app

# Copia manifestos de dependências primeiro para aproveitar o cache do Docker
COPY package*.json ./

# Instala apenas dependências de produção
RUN npm ci --omit=dev

# Copia o código-fonte e o painel
COPY src/ ./src/
COPY public/ ./public/

# Pasta de cache em disco (fallbacks locais); roda como usuário sem privilégios
RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 3000

CMD ["node", "src/index.js"]
