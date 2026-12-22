# CopyMetrix — Especificação funcional completa

> Documento de referência para reimplementar, fora do Claude Artifacts, o sistema hoje publicado como artifact "Stories Pós-Edital TJ-SP" (apelidado internamente de **CopyMetrix**). Foi reconstruído lendo o index.html inteiro do artifact (12.993 linhas) e descreve **tudo** que o sistema atual faz: modelo de dados, telas e cada funcionalidade passo a passo, incluindo toda integração externa (mLabs, Google Drive, Gmail, ClickUp, Claude/IA, encurtador de link via Supabase).
>
> **Por que isso importa para a migração:** hoje o app roda inteiramente client-side dentro do Claude Artifacts e usa três capacidades da plataforma que não existem fora dela:
> - `claude.use('db')` — um banco Firestore-like (coleções/documentos, `onSnapshot` em tempo real) embutido na página.
> - `claude.use('user')` — identidade/permissão do usuário logado (quem pode editar, quem é "convidado"/Ivan).
> - `claude.use('mcp')` — chamadas a conectores externos (mLabs, Google Drive, Gmail, ClickUp) autenticados pela conta Claude do usuário.
> - `claude.use('sample')` — geração de texto/legenda com IA (Claude) com suporte a imagens.
> - `claude.use('dictation')` — ditado por voz no navegador.
>
> Num app próprio, cada uma dessas precisa de um substituto real: banco de dados (Postgres/Supabase, Mongo etc.) com realtime (websockets/Supabase Realtime), sistema de auth e papéis próprio, chamadas diretas às APIs do mLabs/Google Drive/Gmail/ClickUp (com tokens OAuth geridos pelo seu backend), e chamadas à API da Anthropic para geração de texto.

---

## 1. Visão geral

O CopyMetrix é o painel interno de social media da operação "Brabo Concursos" (e das marcas irmãs Brabo Editora e Mateus Andrade/INSS). Ele cobre o ciclo completo de produção de conteúdo:

1. **Planejamento editorial** — calendário de posts por mês/projeto (Brabo Concursos, Mateus Andrade, Brabo Editora), com texto, artes, status e histórico de mudanças.
2. **Aprovação de peças** — fluxo formal onde a equipe envia criativos (vídeos/carrosséis/posts) e um aprovador externo ("Ivan", colaborador/guest) aprova, pede edição ou reprova, com versionamento, mensagens, anexos, geração de legenda por IA, upload de vídeo no Google Drive e até um "robô" de automação (Claude Code/VS Code) que executa pedidos de edição aprovados.
3. **Publicação** — envio/agendamento direto para redes sociais via mLabs (a ferramenta de gestão de redes que a agência usa), com checklist de validação antes de publicar.
4. **Métricas e inteligência de conteúdo** — funil/métricas do Instagram (TJ-SP e Editora), análise de desempenho por tema no YouTube, Instagram e TikTok (3 canais/contas), painel semanal de pendências.
5. **Biblioteca de referências** — banco de posts de concorrentes/grupo de WhatsApp usados como inspiração, com busca/filtro e marcação de "já usado".
6. **Organização interna** — calendário de lançamentos de produtos, quadro Kanban de tarefas da equipe, e integração de leitura com ClickUp (demandas atribuídas à pessoa).
7. **Utilidades** — encurtador de link com métricas de clique, post-its flutuantes para anotações da equipe (inclusive compartilháveis com o Ivan em modo leitura).

O sistema é **multiusuário e multi-perfil**: existe um papel "Editor" (equipe interna, acesso total de escrita) e um papel "Colaborador/guest" (o Ivan, acesso restrito a aprovar/comentar, sem ver áreas internas como Organização, Post-it, avisos de armazenamento etc.).

---

## 2. Arquitetura geral (como está hoje vs. o que precisa existir)

| Camada hoje (Claude Artifacts) | Equivalente a construir |
|---|---|
| HTML/CSS/JS único (~13 mil linhas), raiz `index.html` + scripts auxiliares (`novo-expert.js`, `tiktok-mateus.js`, `tiktok-felipe.js`) | SPA ou app com backend próprio (React/Vue + API, ou mesmo Next.js) |
| `claude.use('db')` — coleções tipo Firestore, com `onSnapshot` (realtime) | Banco relacional/documento com realtime (Postgres+Supabase Realtime, ou Firestore de verdade, ou Mongo+websocket) |
| `claude.use('user')` — login, papéis (`canEdit`, `guest`, `id`, `profiles`) | Auth própria (ex.: Supabase Auth) + tabela de papéis/permissões |
| `claude.use('mcp')` — chama ferramentas de conectores (mLabs, Drive, Gmail, ClickUp) já autenticados | Integrações diretas via API REST de cada serviço, com OAuth/token geridos pelo backend |
| `claude.use('sample')` — gera texto (+imagens) via Claude | Chamadas diretas à API da Anthropic (Messages API) a partir do backend |
| `claude.use('dictation')` / `MediaRecorder` | Web Speech API / gravação de áudio nativa do navegador (sem mudança necessária, é API de navegador) |
| Armazenamento de assets (upload de imagem/vídeo) com cota de 1GB/5000 arquivos | Storage próprio (S3, Supabase Storage, Cloudinary etc.), sem essa cota artificial |
| Link-encurtador via Edge Function Supabase (`.../functions/v1/go/<slug>`) | Já é Supabase — pode ser mantido como está ou portado para rota própria |

O restante deste documento assume que cada coleção listada abaixo vira uma tabela (ou coleção) no novo banco, e cada "capacidade" (`claude.use(...)`) vira uma chamada de API do seu backend.

---

## 3. Modelo de dados (coleções e campos)

### 3.1 Calendário / planejamento editorial

- **`textos/{key}`** — texto do post. `key` é um identificador de "slot" de calendário (dia+sequência dentro do projeto/mês). Campo principal: o texto editado inline.
- **`status/{key}`** — adesivos de status do post. `{s, l[], at}`: `s` = texto do status atual, `l[]` = lista de até 3 "selos" aplicados, `at` = timestamp.
- **`ocultos/{key}`** — soft-delete do post (post "escondido"/removido do calendário, recuperável).
- **`moves/{key}`** — registro de post movido de data. Formato `DD/MM` quando move dentro do mesmo mês, ISO completo quando cruza mês.
- **`materiais`** — anexos de cada post (artes, stickers, arquivos). Campos: `type` (`arte`/`sticker`/`arquivo`), `assetId`, `ordem`, `pastas` (agrupamento em pastas), `shared` (quando o material vem de uma peça aprovada e é reaproveitado sem duplicar armazenamento).
- **`pastas`** — pastas de organização de materiais/artes.
- **`links`** — links encurtados (ver §7).
- **`pedidos` / `aprovacoes` / `reversoes`** — fluxo legado de "pedido de alteração" por post (anterior ao sistema `ap_*` de Aprovação completo). Máquina de estados `p`(pendente)/`d`(decidido)/`a`(aprovado)/`x`(executado)/`r`(reaberto)/`v`(reversão).
- **`edi_datas`** — datas específicas da Brabo Editora (cascata de datas).
- **`plano_extra`** — posts inseridos manualmente no calendário além do plano-base (inclui os que vêm da Aprovação quando uma peça aprovada é "colocada no calendário").
- **`ref_usadas/{id}`** — marca de "já usei essa referência" na aba Referências. `id` = shortcode do Instagram ou chave derivada da URL do TikTok. `{u:true, at}`.
- **`snap/{tjsp|editora}`** — snapshot (JSON serializado em string no campo `json`) com as métricas de funil/Instagram mais recentes, por projeto. Sobrescreve o dataset hardcoded (`SEED`) quando mais novo.
- **`sm_metricas/{net}_{contaKey}`** — cache de métricas por tema do Instagram, atualizado ao vivo via mLabs.
- **`yt_metricas/{canal}`** — cache de métricas do YouTube por canal (também existem arquivos estáticos `yt/<canal>.json` e `yt/subs.json`).

Datasets de conteúdo **hardcoded no código** (não são "dados do usuário" — são calendários editoriais já fechados, cada um cobrindo um período específico): `DIAS` (lançamento Nov/2026), `SET` (plano Set/2026), `PLANOS.dez/jan/fev` (calendários editoriais), `EDI.feed`/`EDI.sto` (conteúdo da Brabo Editora), `ADAPT` (cards de referência de concorrentes), `CAL_DEF` (registro mestre: mapeia cada "chave de calendário" para `{proj, ns, y, m, ini, seq, edi, vazio}`).

### 3.2 Aprovação de peças (`ap_*`) — o maior subsistema

- **`ap_envios/{id}`** — a peça enviada para aprovação. Só o Editor grava.
  `{titulo, tipo, perfil, data, refLink, refNota, refs[], arqLink, obs, v (versão atual), vers[] (histórico: cada item {v, at, nome, uid, nota, legenda, arqs[]}), por, uid, at, usado?, lixeira? {at, nome, uid}}`
- **`ap_decisoes/{sub}_{v}`** — decisão do Ivan sobre uma versão específica.
  `{sub, v, st: 'aprovado'|'edicao'|'reprovado', texto, audio?, nome, uid, at, imgs?, textoOriginal?, editado?, equipe?, reab?, reabAt?, reabNome?, reabMotivo?}` — `equipe:true` indica que foi a própria equipe que devolveu a peça (não o Ivan).
- **`ap_aprovacoes/{itemId}`** — a equipe aprova um pedido de edição para o robô executar.
- **`ap_auto/{itemId}`** — status da automação/robô: `etapa` ∈ `em_execucao, concluido, feito_manual, precisa_humano, erro, reverter_erro, revertendo, revertido`. Doc especial `_robo` = heartbeat (timestamp de vida do robô).
- **`ap_reversoes/{itemId}`** — pedido de desfazer a última edição automatizada.
- **`ap_pedidos/{pid}`** — itens do quadro "Pedidos de alteração" (diferente da decisão do Ivan — é a equipe pedindo ajuste na peça).
- **`ap_anexos/{itemId}`** — anexos (imagens/arquivos) adicionados pelo Editor em cima de um pedido/decisão.
- **`ap_msgs/{mid}`** — mensagens equipe→Ivan. `{estado: 'pendente'|'enviado'|'falhou'|'incerto'|'nao', at, motivo}` quando há envio por e-mail (Gmail); `devolve:true` reabre a peça como "Aguardando aprovação".
- **`ap_msg_lidas/{mid_uid}`** — recibo de leitura de mensagem.
- **`ap_v1/{id}`** — link para a versão "V1" original no Google Drive + nota `lembrete` opcional em destaque.
- **`ap_config/ivan`** — e-mail do Ivan (só Editor vê/edita).
- **`ap_config/bloqueios`** — `{semAvisoEspaco: [contaId, ...]}` — contas excluídas do aviso de cota de armazenamento.
- **`ap_config/video_conteudo`** — `{itens: {subId: {texto, v, fonte}}}` — transcrição/leitura do conteúdo falado/escrito em vídeos, para a legenda nunca ser gerada só a partir do nome do arquivo.
- **`ap_config/trilha_scan`** — resultado (gerado por varredura externa, não pelo app) de detecção de trilha sonora ausente em vídeos: `{itens: {subId: {s: 'falta'|'inicio'|'mudo'|'duvida'|'postagem', m0, mx, v}}, at}`. Só o Editor vê a marcação "precisa de trilha" nos cards.
- **`ap_config/org_lancamentos`** — dados do calendário de lançamentos da aba Organização.
- **`ap_config/postit_<uid>`**, **`ap_config/postit2_<uid>`** — nota privada do Editor (sincronizada na nuvem, 2 post-its distintos).
- **`ap_postit/nota`**, **`ap_postit/nota2`** — cópia somente-leitura do post-it, visível para o Ivan quando o Editor ativa "Ivan vê".
- **`org_tarefas/{id}`** — tarefa do quadro Kanban interno (Organização → Tarefas). `{titulo, obs, tags[], cu, cuUrl, orig?{titulo,obs}, prazo, status: 'fazer'|'andamento'|'aguardando'|'feita', criada, criadaPor, upd, statusAt, feitaEm, arquivada, hist[]}`.

### 3.3 Permissões / identidade

- `canEdit` — é da equipe (Editor), acesso total.
- `canWrite` (`data.write`) — pode gravar decisões/mensagens (o Ivan tem isso).
- `guest` — conta externa (Ivan): esconde cota de armazenamento, gerador de legenda, post-its, Organização.
- `isOwner`, `id()`, `me()` (nome), `profiles([uid])` — dados de perfil.

---

## 4. Estrutura de telas/abas

O app é uma página só, trocando entre "projetos" (abas no menu lateral `#projsw`) e "modos" full-screen (overlays acionados por hash na URL, ex. `#aprovacao`, `#organizacao`, `#tiktok`, `#novo-expert`):

1. **Calendário** (padrão) — grade mensal por projeto (`stories`=Brabo Concursos, `mateus`=Mateus Andrade, `editora`=Brabo Editora), com post-its de cada dia.
2. **Semana** — checklist operacional dos próximos dias + atrasados dos últimos 7 dias.
3. **Métricas** — overview de desempenho do Instagram por projeto (gráfico de seguidores).
4. **Funil** — detalhamento por camada TOFU/MOFU/BOFU (tier T/M/B) dos posts recentes.
5. **Artes** — biblioteca de assets por pasta, independente dos materiais por post.
6. **Perfil** — (dados de configuração do perfil do projeto).
7. **Referências** — banco de posts de concorrentes/grupo WhatsApp.
8. **Links** — gerenciamento dos links encurtados e suas métricas.
9. **Aprovação** (`#tab-apr`, modo full-screen via `aprMode(true)`) — fluxo de aprovação de peças.
10. **Volume de posts** — view agregada sem projeto específico.
11. **Organização** (`#organizacao`, full-screen, só Editor) — 3 sub-áreas: calendário de lançamentos, Tarefas (Kanban), ClickUp (somente leitura).
12. **YouTube** (`#tab-yt` / painel próprio) — métricas por tema, 3 canais.
13. **Instagram por tema** (`smp`) — mesmo padrão do YouTube, mas ao vivo via mLabs.
14. **TikTok** (`#tiktok`, `#novo-expert` renomeado "Matheus Diniz", e os módulos irmãos `tiktok-mateus.js`/`tiktok-felipe.js`) — relatório estático de desempenho de 365 dias por conta.
15. No menu lateral, os itens "Volume de posts / YouTube / Instagram / TikTok" são agrupados visualmente num bloco recolhível "Métricas" (`mtgrp-js`), puramente cosmético.

---

## 5. Funcionalidades detalhadas

### 5.1 Calendário de conteúdo

- **Engine de datas**: cada "calendário" (mês+projeto) é identificado por uma chave (`keyFor`/`kidOf`/`nsOf`). `CAL_DEF` mapeia a chave para seus metadados (`proj`, namespace, ano, mês, dia inicial, sequência, se é editora, se está vazio).
- **Merge de dias**: `planToDays`/`ediDays`/`calBaseOf`/`mergeDays` combinam o plano-base hardcoded com overrides do Firestore (textos editados, status, posts movidos, ocultos, extras).
- **Render**: `renderCalendario`/`drawCal` desenham a grade.
- **Edição de texto inline**: clique no texto do post → edita direto → grava em `textos/{key}`.
- **Adesivos de status**: até 3 selos por post, grava em `status/{key}`.
- **Esconder/restaurar post**: soft-delete em `ocultos/{key}`, recuperável.
- **Arrastar-e-soltar**: reposiciona post para outro dia, grava em `moves/{key}` (formato `DD/MM` no mesmo mês, ISO completo entre meses).
- **Materiais por post**: upload de arte/sticker/arquivo, agrupamento em pastas, lightbox (`#lb`) para visualizar, download.
- **Cascata de datas da Brabo Editora**: ao mudar uma data, `ediCascade` propaga a mudança para os posts seguintes da sequência; banner de desfazer (`EDI_UNDO`/`ediBanner`).
- **Pedido de alteração legado**: botão "Pedir alteração" em cada post, workflow `reqBlock`/`rqKind` com os estados pendente→decidido→aprovado→executado→(reaberto/revertido).
- **Marca "precisa de trilha" (`trilha-js`)**: se existe `ap_config/trilha_scan` com a peça ligada a este card do calendário (via `plano_extra.apSub`), mostra selo (`🎵 Sem trilha`, `Início sem trilha`, `Sem áudio`, `Conferir trilha`, `Trilha na postagem`), só para o Editor. Filtro "só mostrar quem precisa de trilha".
- **Gerador de legenda no "+ Adicionar postagem" (`pxgen-js`)**: botão "✨ Gerar legenda com o Claude" que usa as imagens anexadas ao formulário + as mesmas regras de legenda do Ivan (reaproveita o módulo `LEG_CORE` da aba Aprovação) quando o projeto é Brabo Concursos; para outros projetos, usa um prompt genérico mais simples. Valida que há imagens/conteúdo de vídeo antes de gerar; para vídeo sem transcrição, pede que o usuário cole o conteúdo falado primeiro.

### 5.2 Encurtador de link (`links`)

- Toda URL pode virar um link curto do domínio próprio, redirecionando via **Supabase Edge Function**: `https://bjfapsvlhojiouarbzap.supabase.co/functions/v1/go/<slug>` — **esta é a única dependência externa de Supabase confirmada no sistema inteiro**.
- `ALLOWED_HOSTS` — allowlist de domínios de destino aceitos.
- Ativação por comando de chat "ativa os links" (feature flag `ativo`).
- Contadores de clique/resultado alimentam a aba Métricas/Links.
- **Para a migração**: pode manter exatamente essa mesma Edge Function Supabase (independe do Claude Artifacts), ou portar para uma rota própria (`/go/:slug` no seu backend) com a mesma lógica de allowlist + contador.

### 5.3 Semana (`sem-js`)

- `collect()` varre todos os dias do calendário do projeto atual via `CAL_DEF`/`calCfg`.
- `info(it, ig)` calcula prontidão de cada item: tem texto? quantas artes? status no mLabs? já foi publicado? cruza com o snapshot do Instagram (`ig()`) para confirmar publicação real.
- Render dia-a-dia com avisos de lacuna; para a Brabo Editora, valida a regra fixa de dias de publicação (feed seg/qua/sex; stories ter/qui/sáb).
- Seção "passou da data sem publicar" cobre os últimos 7 dias.

### 5.4 Funil e Métricas (`dados-js`)

- `SEED` — dataset hardcoded (dois projetos: `tjsp`, `editora`) com handle, `updatedAt`, texto de leads, KPIs, linha do tempo de seguidores (`seg`), itens individuais (reels/posts) com alcance/interações/tier (T=TOFU/M=MOFU/B=BOFU), stories, insights em HTML.
- Sobrescrito ao vivo por `snap/{tjsp,editora}` quando o timestamp do documento é mais novo que o do SEED.
- `paint()` renderiza a aba Funil (quebra por tier) e a aba Métricas (gráfico SVG inline de seguidores, reativo à troca de projeto).

### 5.5 Referências (`rf-js`)

- `R` — array hardcoded de ~100 posts de referência do grupo de WhatsApp: `[data, hora, remetente, formato, código do Instagram, nome do criador, texto do gancho, categoria, nota]`.
- `NEWR` — 16 referências novas enviadas direto pelo Ivan à Jhenifer (07–08/12/2026), cada uma com a instrução literal dele ("Sem texto do Ivan: fazer igual à referência." ou um roteiro completo).
- `N` — notas livres "Combinados do grupo".
- Filtros por mês/categoria/formato/remetente/criador, busca, ordenação, agrupamento por mês em estilo pasta.
- "Marcar como usada" → grava em `ref_usadas/{id}` (id = shortcode do Instagram ou chave derivada da URL do TikTok).
- Miniaturas carregadas de arquivos estáticos (`thumbs.json`/`thumbs2.json`), não do banco.

### 5.6 Artes

- Biblioteca de assets em pastas, separada dos materiais por post. Ordenação por data, por nome, ou manual (arrastar), agrupamento por nome-base de arquivo.

### 5.7 Publicação via mLabs (`mlx-js` + `mlp-js`/`mlp-met`)

**Modal "Enviar ao mLabs" (por post):**
- `uploadOne` — envia a mídia para o mLabs (`upload_media`/`get_media_upload`); vídeo grande vai por URL pública hospedada no Drive ou upload direto sem limite de tamanho (`attach_media`/`get_media_upload` com polling); imagem é comprimida para JPEG <700KB.
- `genCaption()` — gera legenda com `claude.use('sample')` já enxergando as imagens.
- `computeChecks()`/`renderChecks()` — validações pré-publicação: contagem de hashtags, tamanho da legenda, placeholders `[ENTRE COLCHETES]` esquecidos, aviso de perfil incompatível.
- `run()` — cria o post como rascunho, agendado ou "publicar agora" (`create_post`).
- `approve()` — publica um rascunho já existente.
- `finishScheduled()` — finaliza um agendamento.
- `readback()` — confere status/ordem real do post (`get_post`).

**Painel "mLabs · agendados e desempenho" (por calendário):**
- `build`/`loadList` — lista posts agendados/publicados (`list_scheduled_posts`).
- `autoMark` — quando o mLabs confirma publicação, marca automaticamente o status do card no calendário como "publicado".
- `missingCards` — avisa quando faltam posts programados nos próximos 7 dias.
- `loadPerf`/`spark()` — painel de desempenho com `get_aggregated_metrics`/`get_follower_growth`/`list_published_posts`, gráfico SVG inline.

**Para a migração**: todas as chamadas `claude.use('mcp')` → `Mlabs.*` viram chamadas diretas à API REST do mLabs a partir do seu backend, usando um token OAuth do mLabs gerido por você (hoje a autenticação é feita pela conta Claude do usuário — você precisará implementar o fluxo OAuth do mLabs você mesmo, ou usar a API key/token que o mLabs oferecer).

### 5.8 Aprovação de peças (`apr-js`) — fluxo completo

Esta é a maior funcionalidade do sistema. Modo full-screen dedicado (esconde as outras abas) acessível por `#aprovacao` ou pelo botão de menu.

**Papéis:**
- **Editor** (equipe): envia peças, edita, versiona, arquiva, responde mensagens, vê tudo.
- **Ivan** (Colaborador/guest): só vê o card, decide (aprovar/pedir edição/reprovar), manda mensagens, não vê cota de armazenamento nem gerador de legenda nem Organização/Post-it.

**Ciclo de vida de uma peça:**
1. **Envio** (`sendNew`) — Editor cria `ap_envios/{id}` com título, tipo (Carrossel/Post estático/Reels/Story), perfil, data prevista, referência (link/nota), arquivos (imagens/vídeo/PDF), observações. Primeira versão `v:1` entra em `vers[]`.
2. **Upload de mídia**:
   - Imagem/arquivo pequeno → vai para o storage de assets da própria página (ou seu storage próprio no app novo).
   - Vídeo grande → sobe para o **Google Drive** (`drvUpload`/`drvFolder`/`drvPre`/`upDrive`), numa pasta "Aprovação Brabo - vídeos" criada/cacheada automaticamente; só uma miniatura JPEG do primeiro frame (`drvPoster`/`drvCard`) fica salva no storage da página; opção de "compartilhar com qualquer pessoa com o link".
3. **Decisão do Ivan** (`sendDecision`): para cada versão, o Ivan aprova, pede edição ou reprova.
   - Texto + áudio (gravação no navegador via `MediaRecorder`, com popup `gravador.html` como fallback se o microfone for bloqueado) + ditado por voz (`claude.use('dictation')`) + anexo de imagem.
   - Grava em `ap_decisoes/{sub}_{v}`.
4. **Pedido de edição → quadro de automação**: quando o Ivan pede edição, isso pode virar um item no quadro "Pedidos de alteração" (`ap_pedidos`), que a equipe aprova (`ap_aprovacoes`) para o **robô de automação externo** (um agente Claude Code/VS Code) executar de fato a edição e escrever a nova versão de volta em `ap_envios`. O status da execução fica em `ap_auto` (`etapa`: em_execucao → concluido / feito_manual / precisa_humano / erro). Há um botão "Copiar comando para o VS Code" que gera o prompt exato referenciando um arquivo `automacao-pedidos/PROCEDIMENTO-APROVACAO.md` (procedimento do robô — não lido neste levantamento). Há também fluxo de reversão (`ap_reversoes`) para desfazer a última edição automatizada, com estados `revertendo`/`revertido`/`reverter_erro`.
5. **Nova versão** (`sendVersion`): Editor sobe v2, v3... cada uma preserva histórico completo (`histHTML`).
6. **Colocar no calendário** (`calPlace`/`calUnplace`/`calResync`): uma peça aprovada pode ser inserida diretamente no calendário principal, criando uma linha em `plano_extra` e copiando os materiais com `shared:true` (não duplica armazenamento). `calWipe`/`calCopy`/`calDropMats` tratam a limpeza/cópia dos materiais.
7. **Mensagens** (`ap_msgs`): equipe manda recado ao Ivan, com opção de também enviar por **e-mail via Gmail MCP** (`Gmail.send_message`), rastreando entrega (`estado: pendente/enviado/falhou/incerto/nao`). `devolve:true` reabre a peça.
8. **Lixeira**: soft-delete apenas (`ap_envios.lixeira`), nunca exclusão definitiva pela UI normal; restaurável a qualquer momento.
9. **"Retornar para edição"** (`retSend`) — atalho para reabrir rapidamente uma peça já decidida.
10. **"O que o Ivan solicitou"** (`ivanReqsHTML`) — histórico somente-leitura dos pedidos de versões anteriores.
11. **Reordenar slides** (`reorderSlides`) — drag-and-drop HTML5 na galeria de um carrossel.
12. **Trocar arquivo de um slide** (`swapFile`/`swapPick`) — substitui um slide sem recriar a peça inteira.
13. **Aviso de cota de armazenamento** (`spOK`/`spCheck`/`spFill`/`spQuotaHit`): popup quando o armazenamento da página (1GB/5000 arquivos) se aproxima de 85%/95%, soneca de 24h, dispara também na hora de uma falha real de upload. Nunca aparece para o Ivan.

**Gerador de legenda por IA (`leg-js`, módulo `LEG_CORE` + UI `__legRobo`)**:
- Regras exatas ditadas pelo Ivan via WhatsApp (07–16/12/2026), capturadas em código: legenda fixa para vídeos "de questão" (`questaoPadrao`), CTA fixo para carrosséis "concursos 2027" (`cta2027`), janela de CTA de captura de lead entre 1–15/fev/2027 (`leadDe`/`leadAte`), 13 roteiros nomeados cada um com CTA de fechamento obrigatório, conjuntos de hashtags por formato, 6 exemplos reais de legenda do Ivan como referência de estilo.
- `preClassify()` reconhece o formato pelo título/nome do arquivo sem chamar IA.
- `buildPrompt()` monta o prompt completo (até N imagens de slide via `claude.use('sample')`).
- `enforce()` força de volta o CTA/hashtags exatos por formato no texto gerado.
- `validate()` roda ~8 checagens de regra (palavra "concurso" perto do topo, 3–5 hashtags, no máx. 2 tipos de CTA, nada de linguagem meta-descritiva, sem vazar o título literal, sem placeholder `[PALAVRA]` sobrando, sem pontuação proibida, ≤2200 caracteres).
- UI em lote: gera legenda para todas as peças sem legenda que não sejam Story, pulando as que ainda não têm transcrição em `ap_config/video_conteudo`. Editor revisa/edita/copia/descarta/"usar esta legenda" — que grava de volta tanto na versão atual de `ap_envios` quanto (se vinculada) no `plano_extra` do calendário.
- Esse mesmo módulo é reaproveitado pelo gerador de legenda do "+ Adicionar postagem" do calendário (§5.1) e por um bridge `window.aprTrilhaApi`/`window.__legApi`/`data-calgen` que permite disparar a geração direto de um card do calendário.

**Post-it widget (`pit-js`/`pit2-js`)**: nota flutuante arrastável/redimensionável, minimizável, persistida em `localStorage` + espelhada em `ap_config/postit_<uid>` (ou `postit2_<uid>` para o segundo post-it); alternância "👁 Ivan vê" espelha (somente leitura) em `ap_postit/nota` (ou `nota2`) para a conta convidada enxergar.

### 5.9 YouTube — painel de métricas por tema (`ytm-js`)

- Painel full-screen separado, cobrindo 3 canais: Ivan Neto/Brabo Concursos, Mateus Andrade/O Brabo dos Concursos, Felipe Graton/Brabo Concursos.
- Fonte de dados: arquivos estáticos por canal (`yt/ivan.json`, `yt/mateus.json`, `yt/felipe.json`, `yt/subs.json`) + coleção `yt_metricas` (cache ao vivo).
- Top-30 por views/ganho de inscritos/engajamento/histórico geral.
- "Fatores" — score de impacto de 16 temas de título (salário, vagas, edital, nível médio, iniciante, método de estudo, aula/questões, aprovação, motivação, alerta/polêmica, previsão do próximo concurso, "atualizado"/ano, humor, carreira, concurso citado, número no título, pergunta no título) comparando views do tema vs. mediana do canal.
- Análise de taxa de conversão views→inscritos por canal/tema.
- Blurbs narrativos de leitura curados manualmente.

### 5.10 Instagram por tema — painel ao vivo (`smp-js`)

- Mesma arquitetura do painel do YouTube, mas puxa **ao vivo do mLabs** (`list_published_reels`/`list_published_posts`) para 2 contas conectadas (Ivan, Mateus — Felipe ainda não conectado).
- 14 temas via regex, mesmo cálculo de impacto por tema e top-30 (mais visto/mais compartilhado/mais salvo/mais comentado/mais ganho de seguidores).
- Cacheia resultado em `sm_metricas/{net}_{contaKey}`, atualiza a cada 6h ou 6 dias dependendo da "frescura" do dado.
- Mensagens de erro específicas por código de falha do conector mLabs (`server_not_connected`, `needs_reauth`, `not_in_manifest`/`approval_required`).

### 5.11 TikTok (`tk-sec` + `tiktok-mateus.js`/`tiktok-felipe.js`)

- Subpágina acionada por hash `#tiktok` — overlay próprio (mesmo padrão do "Novo expert"), sem usar o roteador principal.
- Dados **100% estáticos no código** (sem conexão a banco): rankings hardcoded de vídeos do @braboconcursos nos últimos 365 dias (até 18/12/2026) — `VIEWS` (top por visualizações), `SEGS` (top por novos seguidores), `ACHADOS` (6 insights redigidos), `TEMAS` (segmentação por tema: método de estudo, oportunidade/vagas/salário, prova social).
- Fonte dos números citada no rodapé: TikTok Studio (views/seguidores) + mLabs (curtidas/comentários/compartilhamentos, coleta encerrada em 17/09/2026).
- Dois módulos irmãos carregados por `<script src="tiktok-mateus/tiktok-mateus.js">` e `tiktok-felipe/tiktok-felipe.js"` — arquivos externos não lidos neste levantamento (mesma função, outra conta).

### 5.12 Organização (`org-js`, `org-tk-js`, `org-cu-js`) — só Editor

Três sub-áreas dentro do modo full-screen `#organizacao` (`orgMode(true)`), alternadas por `#org-sub` (`setSub('cal'|'tar'|'cu')`):

**a) Calendário de lançamentos (`#org-box`)**
- Dados em `ap_config/org_lancamentos`: `{titulo, ano, produtos:[{id,nome,bg,fg}], lancs:[{p,d}], notas:[]}`.
- Renderiza grade mês×produto + lista cronológica plana com badges "próximo"/data relativa.

**b) Tarefas — Kanban (`#org-tk`)**
- Coleção `org_tarefas` (ver §3.2), nunca lida pelo Ivan.
- 4 colunas de status: A fazer / Em andamento / Aguardando / Feita.
- Tags fixas coloridas: Perpétuo, Distribuição Ivan, Distribuição Mateus, Distribuição Felipe.
- Duas visões: **Quadro** (drag-and-drop entre colunas, HTML5 DnD) e **Lista** (seções por status + "Feitas" recolhível).
- Prazo (`date`), marcação automática de atraso (vermelho) e "vence hoje/amanhã".
- Histórico de mudança de status por tarefa (`hist[]`, até 30 entradas).
- Arquivamento (soft, reversível) com filtro "mostrar arquivadas".
- Filtro por tag e "só atrasadas".
- Modal de detalhe (`openView`) ao clicar num card.
- **"✨ Deixar título e descrição em linguagem profissional"**: reescreve, via `claude.use('sample')`, o título/descrição digitados para um tom corporativo, preservando nomes próprios/siglas; guarda o texto original do usuário (`orig`) com botão "Voltar ao meu texto".
- **Integração com ClickUp**: `window.orgTkApi.addCu(c)` permite "Copiar para Tarefas" uma demanda vinda do painel ClickUp (próxima sub-área), criando uma tarefa com `cu`/`cuUrl` vinculando de volta à tarefa original do ClickUp (evita duplicar: `hasCu(id)` checa antes).

**c) ClickUp — somente leitura (`#org-cu`)**
- Lê (nunca grava) demandas do ClickUp atribuídas a uma pessoa fixa (`assignees: ['118069929']`) via `claude.use('mcp')` → `ClickUp.clickup_filter_tasks`, filtrando por vencimento até hoje, ordenado por prazo.
- Agrupa em: Atrasadas / Hoje / Próximos 7 dias / Mais adiante / Sem prazo.
- Busca por texto, paginação ("Carregar mais"), botão "Atualizar".
- Cada card mostra link direto para a tarefa no ClickUp, status, prazo, lista de origem, e o botão "Copiar para Tarefas" (ver acima) se ainda não copiada.
- Mensagens de erro específicas quando o conector ClickUp não está disponível/conectado.

### 5.13 "Matheus Diniz" / Novo expert (`mdiniz-js` + `novo-expert/novo-expert.js`)

- O item de menu originalmente "Novo expert" é renomeado via JS para "Matheus Diniz" e reposicionado logo abaixo de "Mateus Andrade" no menu — puramente cosmético/organizacional, não altera a lógica.
- O conteúdo real desse painel está em um arquivo externo separado (`novo-expert/novo-expert.js`), carregado sob demanda pelo hash `#novo-expert`; esse arquivo **não foi lido neste levantamento** (não fazia parte do `index.html`) — ao migrar, será preciso localizá-lo e inspecioná-lo separadamente (via `list_files`/`read_file` no artifact, já que você é dono dele).

### 5.14 Agrupamento de menu (`mtgrp-js`)

- Função puramente visual: agrupa os botões "Volume de posts / YouTube / Instagram / TikTok" dentro de um bloco recolhível "Métricas" no menu lateral, usando um `MutationObserver` para se manter aplicado mesmo se o menu for re-renderizado. Não precisa ser replicado com a mesma técnica num app novo — basta desenhar o menu já agrupado.

---

## 6. Temas visuais (CSS)

Existem múltiplos temas CSS alternativos no código (`tema-brabo` — o ativo, vermelho/preto; `tema-pro`, `tema-clean`, e um tema escuro original "emo 2000" — mortos/não usados). Puramente cosmético, pode ser ignorado na reconstrução (recriar a identidade visual "Brabo": preto/vermelho, fonte Anton/Impact para títulos nos painéis TikTok/YouTube).

---

## 7. Integrações externas — o que precisa ser recriado fora do Claude Artifacts

| Integração | Uso no sistema atual | O que fazer no app novo |
|---|---|---|
| **mLabs** | Upload de mídia, criar/agendar/publicar post, ler posts agendados/publicados, métricas agregadas, crescimento de seguidores, reels/posts publicados | Integrar via API REST do mLabs direto, com autenticação própria (OAuth ou API key da agência) |
| **Google Drive** | Upload de vídeos grandes da Aprovação, pasta dedicada, geração de thumbnail, compartilhamento por link | Google Drive API v3 com uma conta de serviço ou OAuth da conta da equipe |
| **Gmail** | Envio de e-mail de notificação ao Ivan quando chega mensagem/decisão | Gmail API (ou qualquer serviço de e-mail transacional, ex. SendGrid/Resend) |
| **ClickUp** | Leitura de demandas atribuídas, somente leitura | ClickUp API (token pessoal ou OAuth) |
| **Claude (Anthropic)** | Geração de legenda, geração de caption no post, reescrita de tarefas em "linguagem profissional" | Chamadas diretas à Anthropic Messages API a partir do seu backend, incluindo suporte a imagens quando necessário |
| **Supabase Edge Function** | Encurtador de link (`/functions/v1/go/<slug>`) | Já é Supabase — pode manter a function como está, ou portar a lógica para uma rota do seu próprio backend |
| **Ditado de voz / gravação de áudio** | `claude.use('dictation')`, `MediaRecorder` | APIs nativas do navegador (Web Speech API, MediaRecorder) — não dependem do Claude Artifacts |

---

## 8. Prioridades sugeridas para a reconstrução

Dado o tamanho do sistema, uma ordem razoável de migração (cada etapa é utilizável sozinha):

1. **Fundação**: auth + papéis (Editor/Colaborador), banco com realtime, storage de arquivos.
2. **Calendário de conteúdo** (core do dia a dia) + materiais + link-encurtador.
3. **Aprovação de peças** (maior módulo, mas isolável: pode rodar como uma seção própria da aplicação).
4. **Publicação via mLabs** (depende de 2 e 3 para os assets).
5. **Métricas/Funil/Semana** (consomem dados já existentes, menor esforço relativo).
6. **Legenda por IA** (módulo autocontido `LEG_CORE`, pode ser portado quase 1:1 para Node/backend).
7. **Organização** (Kanban + calendário de lançamentos + leitura ClickUp) — independente do resto.
8. **YouTube/Instagram-por-tema/TikTok** — painéis de leitura, menor prioridade/baixo acoplamento.
9. **Post-its, agrupamento de menu, temas visuais** — últimos, puramente de conveniência/estética.

---

## 9. Observações finais sobre os dados "hardcoded"

Vários datasets (`DIAS`, `SET`, `PLANOS`, `EDI`, `SEED`, `R`, `NEWR`, `N`, `RULES.roteiros`, os arrays do painel TikTok) são **conteúdo editorial fechado**, não lógica de aplicação — calendários de meses específicos, referências reais de WhatsApp, rankings reais de vídeos. Ao reconstruir, o mais prático é não tentar "generalizar" esses dados: copiá-los como estão (como seed inicial do banco novo) e passar a alimentar o banco via a própria UI daqui para frente, já que são artefatos de um determinado momento (novembro/dezembro de 2026) e não precisam de uma modelagem genérica além do que já foi descrito acima.
