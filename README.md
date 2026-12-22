# 🎯 LeadTrackr — Painel de Leads ao Vivo (SendFlow → Supabase)

Servidor Node.js que recebe os webhooks do **Sendhook (SendFlow)**, grava os eventos de entrada/saída de grupos no **Supabase** e serve o painel **LeadTrackr**: telão ao vivo dos lançamentos, contagem por curso/campanha/grupo, comparativo entre lançamentos e filtro de ADMs.

---

## 🧩 O que tem dentro

- **Webhook** `POST /webhook` — recebe eventos do Sendhook com fila em memória e idempotência (`event_id`).
- **Painel** `GET /` — dashboard LeadTrackr (telão com campanhas no ar, cursos, comparativo, leads únicos).
- **API do painel** — `GET /api/dashboard`, `/api/dashboard/campaign`, `/api/dashboard/daily-uniques`, datas de início, capas de curso e filtro de ADMs.
- **Reconciliação diária** — compara o export oficial do SendFlow com o banco e corrige divergências (agendada via `SYNC_TIME_BR`).
- **Filtro de ADMs** — detecção sob demanda de números presentes em mais de N grupos; excluídos de todas as contagens.

## 📁 Estrutura do Projeto

```text
Contagem Leads Sendflow/
├── src/
│   ├── index.js                     # Ponto de entrada do servidor Express
│   ├── config.js                    # Configurações e variáveis do .env
│   ├── supabase.js                  # Conexão com o Supabase
│   ├── controllers/
│   │   └── webhookController.js     # Webhook + API do painel
│   ├── middlewares/
│   │   └── authMiddleware.js        # Validação do token SENDTOK
│   ├── routes/
│   │   └── webhookRoutes.js         # Todas as rotas
│   └── services/
│       ├── leadsService.js          # Gravação normalizada dos eventos
│       ├── webhookQueue.js          # Fila em memória do webhook
│       ├── sendflowSyncService.js   # Reconciliação com a API do SendFlow
│       └── dashboardService.js      # Dados do painel, caches e filtro de ADMs
├── public/
│   └── index.html                   # Painel LeadTrackr (frontend)
├── supabase_schema.sql              # Schema base (tabelas/views iniciais)
├── supabase_migration_fix.sql       # Migrations: índices, views, RPCs, configs e ADMs
├── Dockerfile                       # Build de produção (Node 22 alpine)
├── docker-compose.yml               # Execução local com Docker
├── .env.example                     # Modelo das variáveis de ambiente
└── package.json
```

## ⚙️ Variáveis de ambiente

Copie `.env.example` para `.env` e preencha:

| Variável | Obrigatória | Descrição |
| :--- | :---: | :--- |
| `PORT` | — | Porta do servidor (padrão `3000`) |
| `SUPABASE_URL` | ✅ | URL do projeto Supabase |
| `SUPABASE_KEY` | ✅ | Chave do Supabase (service_role recomendada) |
| `SUPABASE_TABLE_EVENTS` | — | Tabela de eventos (padrão `leads_grupos_eventos`) |
| `SENDTOK` | ✅ | Token do Sendhook; requisições de webhook sem ele são rejeitadas |
| `SENDFLOW_API_KEY` | — | API key do SendFlow (ativa reconciliação diária e lista de campanhas ativas) |
| `SYNC_TIME_BR` | — | Horário (BRT) da reconciliação diária (padrão `00:00`) |
| `SYNC_ENABLED` | — | `false` desliga a rotina diária |

> ⚠️ Antes do primeiro uso, rode o `supabase_schema.sql` e depois o `supabase_migration_fix.sql` completo no SQL Editor do Supabase.

## 🚀 Rodando local

```bash
npm install
npm start          # ou npm run dev (auto-reload)
```

Painel em `http://localhost:3000` · Healthcheck em `/health`.

## 🐳 Docker local

```bash
docker compose up -d --build
```

## ☁️ Deploy no EasyPanel

1. **Suba o repositório para o GitHub** (o `.gitignore` já protege `.env`, `data/` e CSVs de leads).
2. No EasyPanel: **Create Service → App → Source: GitHub**, selecione o repositório e a branch `main`.
3. **Build**: escolha **Dockerfile** (ele já está na raiz; nenhuma configuração extra de build é necessária).
4. **Environment**: cole o conteúdo do seu `.env` (use o `.env.example` como guia — no mínimo `SUPABASE_URL`, `SUPABASE_KEY` e `SENDTOK`).
5. **Porta**: aponte o proxy do EasyPanel para a porta **3000** do container e ative o domínio/HTTPS.
6. Deploy. Depois confira `https://seu-dominio/health` — deve responder `status: online`.
7. No painel do SendFlow, atualize a URL do Sendhook para `https://seu-dominio/webhook`.

**Opcional:** monte um volume em `/app/data` para persistir o cache em disco entre deploys (é só cache/fallback — o estado real vive no Supabase, então pode pular sem medo).

## 🧪 Teste rápido

Com o servidor rodando:

```bash
node test_simulation.js
```
