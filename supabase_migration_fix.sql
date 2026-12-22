-- ========================================================================
-- MIGRATION: Idempotência + Índices de Performance + View vw_leads_ativos_grupos
-- Execute no SQL Editor do Supabase (em horário de baixo tráfego, se possível)
-- ========================================================================

-- 1. Coluna e índice único de idempotência para evitar webhooks duplicados do Sendflow
ALTER TABLE public.leads_grupos_eventos
  ADD COLUMN IF NOT EXISTS event_id TEXT;

DROP INDEX IF EXISTS public.idx_leads_grupos_eventos_event_id_unique;
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_grupos_eventos_event_id_unique
  ON public.leads_grupos_eventos (event_id);

-- 2. Índice composto para acelerar a consulta do último status por (campanha, lead, grupo)
CREATE INDEX IF NOT EXISTS idx_leads_grupos_eventos_camp_lead_grp_ts
  ON public.leads_grupos_eventos (nome_campanha, numero_lead, nome_grupo, timestamp DESC, id DESC);

-- 3. Recria a view vw_leads_ativos_grupos usando DISTINCT ON indexado
CREATE OR REPLACE VIEW public.vw_leads_ativos_grupos AS
WITH ultimo_evento AS (
  SELECT DISTINCT ON (nome_campanha, numero_lead, nome_grupo)
    nome_campanha,
    numero_lead,
    ent_sai
  FROM public.leads_grupos_eventos
  WHERE nome_campanha IS NOT NULL
    AND numero_lead IS NOT NULL
  ORDER BY nome_campanha, numero_lead, nome_grupo, timestamp DESC, id DESC
)
SELECT
  nome_campanha,
  COUNT(DISTINCT numero_lead) AS quantidade_de_leads
FROM ultimo_evento
WHERE ent_sai = 'Entrou'
GROUP BY nome_campanha;

-- 4. Recria a view vw_leads_ativos_por_grupo usando o mesmo DISTINCT ON indexado
CREATE OR REPLACE VIEW public.vw_leads_ativos_por_grupo AS
WITH ultimo_evento AS (
  SELECT DISTINCT ON (nome_campanha, numero_lead, nome_grupo)
    nome_campanha,
    nome_grupo,
    numero_lead,
    ent_sai
  FROM public.leads_grupos_eventos
  WHERE nome_campanha IS NOT NULL
    AND numero_lead IS NOT NULL
    AND nome_grupo IS NOT NULL
  ORDER BY nome_campanha, numero_lead, nome_grupo, timestamp DESC, id DESC
)
SELECT
  nome_campanha,
  nome_grupo,
  COUNT(DISTINCT numero_lead) AS total_leads_ativos
FROM ultimo_evento
WHERE ent_sai = 'Entrou'
GROUP BY nome_campanha, nome_grupo;

-- 5. Função RPC para calcular a quantidade exata de leads únicos ativos ao final de cada dia
CREATE OR REPLACE FUNCTION public.get_campanha_leads_unicos_por_dia(p_nome_campanha TEXT)
RETURNS TABLE (
  dia DATE,
  leads_unicos BIGINT
)
LANGUAGE sql
STABLE
SET statement_timeout = '30s'
AS $$
  WITH eventos_ord AS (
    SELECT
      timestamp::date AS dia,
      numero_lead,
      COALESCE(nome_grupo, '') AS nome_grupo,
      CASE WHEN ent_sai = 'Entrou' THEN 1 ELSE 0 END AS is_in,
      timestamp,
      id
    FROM public.leads_grupos_eventos
    WHERE nome_campanha = p_nome_campanha
      AND numero_lead IS NOT NULL
  ),
  fim_dia_par AS (
    SELECT DISTINCT ON (dia, numero_lead, nome_grupo)
      dia,
      numero_lead,
      nome_grupo,
      is_in
    FROM eventos_ord
    ORDER BY dia, numero_lead, nome_grupo, timestamp DESC, id DESC
  ),
  delta_par AS (
    SELECT
      dia,
      numero_lead,
      is_in - COALESCE(LAG(is_in) OVER (PARTITION BY numero_lead, nome_grupo ORDER BY dia), 0) AS delta_grupo
    FROM fim_dia_par
  ),
  delta_lead_dia AS (
    SELECT
      dia,
      numero_lead,
      SUM(delta_grupo) AS delta_grupos_no_dia
    FROM delta_par
    WHERE delta_grupo <> 0
    GROUP BY dia, numero_lead
  ),
  lead_grupos_acum AS (
    SELECT
      dia,
      numero_lead,
      SUM(delta_grupos_no_dia) OVER (PARTITION BY numero_lead ORDER BY dia) AS grupos_ativos
    FROM delta_lead_dia
  ),
  lead_com_anterior AS (
    SELECT
      dia,
      grupos_ativos,
      LAG(grupos_ativos, 1, 0) OVER (PARTITION BY numero_lead ORDER BY dia) AS grupos_antes
    FROM lead_grupos_acum
  ),
  delta_unicos_dia AS (
    SELECT
      dia,
      SUM(
        CASE
          WHEN grupos_antes <= 0 AND grupos_ativos > 0 THEN 1
          WHEN grupos_antes > 0 AND grupos_ativos <= 0 THEN -1
          ELSE 0
        END
      ) AS delta_unicos
    FROM lead_com_anterior
    GROUP BY dia
  )
  SELECT
    dia,
    SUM(delta_unicos) OVER (ORDER BY dia)::BIGINT AS leads_unicos
  FROM delta_unicos_dia
  ORDER BY dia;
$$;

-- 6. Tabela compartilhada para salvar a data de início (Dia 1) de cada campanha para toda a equipe
CREATE TABLE IF NOT EXISTS public.campanhas_config (
  nome_campanha TEXT PRIMARY KEY,
  data_inicio DATE,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 7. Tabela compartilhada para salvar a capa (imagem) de cada curso do painel
CREATE TABLE IF NOT EXISTS public.cursos_config (
  curso_key TEXT PRIMARY KEY,
  capa TEXT,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ========================================================================
-- 8. FILTRO DE ADMs: tabela de números de administradores + detecção sob demanda
--    Um número que já entrou em mais de N grupos distintos (padrão 15) é ADM.
--    As views e a RPC passam a EXCLUIR esses números de todas as contagens.
-- ========================================================================

-- 8.1 Tabela de números marcados como ADM
CREATE TABLE IF NOT EXISTS public.numeros_admins (
  numero_lead TEXT PRIMARY KEY,
  grupos_detectados INTEGER DEFAULT 0,
  origem TEXT DEFAULT 'auto',          -- 'auto' (detecção) ou 'manual'
  detectado_em TIMESTAMPTZ DEFAULT NOW()
);

-- 8.2 Função de detecção sob demanda (rodar raramente, via painel):
--     marca como ADM todo número com evento 'Entrou' em mais de p_min_grupos grupos distintos.
CREATE OR REPLACE FUNCTION public.detectar_admins(p_min_grupos INTEGER DEFAULT 15)
RETURNS TABLE (numero_lead TEXT, grupos_detectados INTEGER)
LANGUAGE sql
VOLATILE
SET statement_timeout = '120s'
AS $$
  WITH contagem AS (
    SELECT
      e.numero_lead,
      COUNT(DISTINCT e.nome_grupo)::INTEGER AS grupos
    FROM public.leads_grupos_eventos e
    WHERE e.numero_lead IS NOT NULL
      AND e.nome_grupo IS NOT NULL
      AND e.ent_sai = 'Entrou'
    GROUP BY e.numero_lead
    HAVING COUNT(DISTINCT e.nome_grupo) > p_min_grupos
  ),
  gravados AS (
    INSERT INTO public.numeros_admins (numero_lead, grupos_detectados, origem, detectado_em)
    SELECT numero_lead, grupos, 'auto', NOW() FROM contagem
    ON CONFLICT (numero_lead) DO UPDATE
      SET grupos_detectados = EXCLUDED.grupos_detectados,
          detectado_em = NOW()
    RETURNING numero_lead, grupos_detectados
  )
  SELECT * FROM gravados;
$$;

-- 8.3 Views de contagem passam a excluir os números de ADM
CREATE OR REPLACE VIEW public.vw_leads_ativos_grupos AS
WITH ultimo_evento AS (
  SELECT DISTINCT ON (nome_campanha, numero_lead, nome_grupo)
    nome_campanha,
    numero_lead,
    ent_sai
  FROM public.leads_grupos_eventos e
  WHERE nome_campanha IS NOT NULL
    AND numero_lead IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.numeros_admins a WHERE a.numero_lead = e.numero_lead)
  ORDER BY nome_campanha, numero_lead, nome_grupo, timestamp DESC, id DESC
)
SELECT
  nome_campanha,
  COUNT(DISTINCT numero_lead) AS quantidade_de_leads
FROM ultimo_evento
WHERE ent_sai = 'Entrou'
GROUP BY nome_campanha;

CREATE OR REPLACE VIEW public.vw_leads_ativos_por_grupo AS
WITH ultimo_evento AS (
  SELECT DISTINCT ON (nome_campanha, numero_lead, nome_grupo)
    nome_campanha,
    nome_grupo,
    numero_lead,
    ent_sai
  FROM public.leads_grupos_eventos e
  WHERE nome_campanha IS NOT NULL
    AND numero_lead IS NOT NULL
    AND nome_grupo IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.numeros_admins a WHERE a.numero_lead = e.numero_lead)
  ORDER BY nome_campanha, numero_lead, nome_grupo, timestamp DESC, id DESC
)
SELECT
  nome_campanha,
  nome_grupo,
  COUNT(DISTINCT numero_lead) AS total_leads_ativos
FROM ultimo_evento
WHERE ent_sai = 'Entrou'
GROUP BY nome_campanha, nome_grupo;

-- 8.4 Movimentação diária também sem ADMs
--     (DROP + CREATE porque a view pode ter sido criada com outra definição)
DROP VIEW IF EXISTS public.vw_movimentacao_diaria_grupos;
CREATE VIEW public.vw_movimentacao_diaria_grupos AS
SELECT
  nome_campanha,
  timestamp::date AS dia,
  COUNT(*) FILTER (WHERE ent_sai = 'Entrou') AS entradas,
  COUNT(*) FILTER (WHERE ent_sai = 'Saiu') AS saidas,
  COUNT(*) FILTER (WHERE ent_sai = 'Entrou') - COUNT(*) FILTER (WHERE ent_sai = 'Saiu') AS saldo_dia
FROM public.leads_grupos_eventos e
WHERE nome_campanha IS NOT NULL
  AND numero_lead IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.numeros_admins a WHERE a.numero_lead = e.numero_lead)
GROUP BY nome_campanha, timestamp::date;

-- 8.5 RPC de leads únicos por dia também sem ADMs
CREATE OR REPLACE FUNCTION public.get_campanha_leads_unicos_por_dia(p_nome_campanha TEXT)
RETURNS TABLE (
  dia DATE,
  leads_unicos BIGINT
)
LANGUAGE sql
STABLE
SET statement_timeout = '30s'
AS $$
  WITH eventos_ord AS (
    SELECT
      timestamp::date AS dia,
      numero_lead,
      COALESCE(nome_grupo, '') AS nome_grupo,
      CASE WHEN ent_sai = 'Entrou' THEN 1 ELSE 0 END AS is_in,
      timestamp,
      id
    FROM public.leads_grupos_eventos e
    WHERE nome_campanha = p_nome_campanha
      AND numero_lead IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.numeros_admins a WHERE a.numero_lead = e.numero_lead)
  ),
  fim_dia_par AS (
    SELECT DISTINCT ON (dia, numero_lead, nome_grupo)
      dia,
      numero_lead,
      nome_grupo,
      is_in
    FROM eventos_ord
    ORDER BY dia, numero_lead, nome_grupo, timestamp DESC, id DESC
  ),
  delta_par AS (
    SELECT
      dia,
      numero_lead,
      is_in - COALESCE(LAG(is_in) OVER (PARTITION BY numero_lead, nome_grupo ORDER BY dia), 0) AS delta_grupo
    FROM fim_dia_par
  ),
  delta_lead_dia AS (
    SELECT
      dia,
      numero_lead,
      SUM(delta_grupo) AS delta_grupos_no_dia
    FROM delta_par
    WHERE delta_grupo <> 0
    GROUP BY dia, numero_lead
  ),
  lead_grupos_acum AS (
    SELECT
      dia,
      numero_lead,
      SUM(delta_grupos_no_dia) OVER (PARTITION BY numero_lead ORDER BY dia) AS grupos_ativos
    FROM delta_lead_dia
  ),
  lead_com_anterior AS (
    SELECT
      dia,
      grupos_ativos,
      LAG(grupos_ativos, 1, 0) OVER (PARTITION BY numero_lead ORDER BY dia) AS grupos_antes
    FROM lead_grupos_acum
  ),
  delta_unicos_dia AS (
    SELECT
      dia,
      SUM(
        CASE
          WHEN grupos_antes <= 0 AND grupos_ativos > 0 THEN 1
          WHEN grupos_antes > 0 AND grupos_ativos <= 0 THEN -1
          ELSE 0
        END
      ) AS delta_unicos
    FROM lead_com_anterior
    GROUP BY dia
  )
  SELECT
    dia,
    SUM(delta_unicos) OVER (ORDER BY dia)::BIGINT AS leads_unicos
  FROM delta_unicos_dia
  ORDER BY dia;
$$;
