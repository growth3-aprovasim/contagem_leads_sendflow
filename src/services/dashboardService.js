import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { getSupabaseClient } from '../supabase.js';
import { fetchActiveReleases } from './sendflowSyncService.js';
import { getBrasiliaDateTimeParts } from '../utils/dateTime.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const startDatesFilePath = path.resolve(__dirname, '../../data/launchStartDates.json');
const courseCoversFilePath = path.resolve(__dirname, '../../data/courseCovers.json');
const archivedCacheFilePath = path.resolve(__dirname, '../../data/archivedDashboardCache.json');
let sharedStartDatesCache = null;
let courseCoversCache = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DASHBOARD_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos (campanhas ativas)
const ARCHIVED_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 dias / 1 semana (campanhas encerradas)
const MANUAL_REFRESH_COOLDOWN_MS = 30 * 1000; // 30 segundos entre atualizações manuais

let cache = {
  fetchedAtMs: 0,
  data: null
};
let inflightPromise = null;
const campaignStatsCache = new Map(); // nome_campanha -> { fetchedAtMs, todayBr, campaign }
const campaignDetailCache = new Map(); // nome_campanha -> { fetchedAtMs, data }
const dailyUniquesCache = new Map(); // nome_campanha -> { fetchedAtMs, data }
const dailyUniquesInflight = new Map(); // nome_campanha -> Promise

// Carrega cache semanal em disco ao iniciar (evita reconsultar campanhas antigas após restart)
(function loadArchivedDiskCache() {
  try {
    if (!fs.existsSync(archivedCacheFilePath)) return;
    const raw = JSON.parse(fs.readFileSync(archivedCacheFilePath, 'utf8') || '{}');
    if (raw.stats && typeof raw.stats === 'object') {
      for (const [k, v] of Object.entries(raw.stats)) {
        if (v && v.campaign) campaignStatsCache.set(k, v);
      }
    }
    if (raw.uniques && typeof raw.uniques === 'object') {
      for (const [k, v] of Object.entries(raw.uniques)) {
        if (v && v.data) dailyUniquesCache.set(k, v);
      }
    }
  } catch (err) {
    console.warn('[DASHBOARD] ⚠️ Falha ao ler cache em disco:', err.message);
  }
})();

function persistArchivedDiskCache() {
  try {
    fs.mkdirSync(path.dirname(archivedCacheFilePath), { recursive: true });
    const stats = {};
    for (const [k, v] of campaignStatsCache.entries()) {
      if (v?.campaign && !v.campaign.activeInSendflow) {
        stats[k] = v;
      }
    }
    const uniques = {};
    for (const [k, v] of dailyUniquesCache.entries()) {
      const campStats = campaignStatsCache.get(k);
      if (campStats?.campaign && !campStats.campaign.activeInSendflow) {
        uniques[k] = v;
      }
    }
    fs.writeFileSync(archivedCacheFilePath, JSON.stringify({ stats, uniques }), 'utf8');
  } catch (err) {
    console.warn('[DASHBOARD] ⚠️ Falha ao gravar cache em disco:', err.message);
  }
}

function isArchivedCacheValid(fetchedAtMs) {
  if (!fetchedAtMs) return false;
  if ((Date.now() - fetchedAtMs) >= ARCHIVED_CACHE_TTL_MS) return false;

  // No domingo (dia 0 em BRT) após 03:00, renova uma vez se o cache for de antes de hoje
  const brNow = getBrasiliaDateTimeParts();
  const isSunday = new Date(`${brNow.dateStr}T12:00:00Z`).getUTCDay() === 0;
  if (isSunday && brNow.hour >= '03') {
    const cachedDateBr = getBrasiliaDateTimeParts(new Date(fetchedAtMs)).dateStr;
    if (cachedDateBr !== brNow.dateStr) {
      return false;
    }
  }
  return true;
}

function getCampaignCacheTtlMs(campaignName) {
  const found = cache.data?.campaigns?.find((c) => c.name === campaignName);
  if (found && !found.activeInSendflow) {
    return ARCHIVED_CACHE_TTL_MS;
  }
  return DASHBOARD_CACHE_TTL_MS;
}

// Campanhas conhecidas para garantir visibilidade histórica completa por curso
const KNOWN_RECENT_CAMPAIGNS = [
  'Projeto INSS [PI-JAN-27]',
  'Grupo VIP [PI-JAN-27]',
  'Projeto INSS [PI-NOV-26]',
  'Grupo VIP [PI-NOV-26]',
  'Projeto INSS [PI-AGO-26]',
  'Grupo VIP [PI-AGO-26]',
  'Projeto INSS [PI-ABR-26]',
  'Grupo VIP [PI-ABR-26]',
  'Projeto INSS [PI-JAN-26]',
  'Projeto TJ-SP Pós-Edital [PES-PPE-26]',
  'Grupo VIP Pós Edital [PES-PPE-26]',
  'Projeto TJ-SP [PES-SET-26]',
  'Grupo VIP [PES-SET-26]',
  'Grupo VIP [PES-SET-26] ',
  'Projeto TJ-SP [PES-MAI-26]',
  'Grupo VIP [PES-MAI-26]',
  'Grupo VIP [PES-MAI-26] ',
  'Projeto TJ-SP [PES-MAR-26]',
  'Grupo VIP [PES-MAR-26]',
  'Projeto TJ-SP [PES-JAN-26]',
  'Projeto Bancário [PBC-JAN-27] ',
  'Grupo VIP [PBC-JAN-27]',
  'Projeto Banco do Brasil [PBB-AGO-26]',
  'Grupo VIP [PBB-AGO-26]',
  'Projeto Banco do Brasil [PBB-JUN-26]',
  'Grupo VIP [PBB-JUN-26]',
  'Projeto Banco do Brasil [PBB-ABR-26]',
  'Grupo VIP [PBB-ABR-26]',
  'Projeto Banco do Brasil [PBB-FEV-26]',
  'Black Vitalícia [BV-26]',
  'Vitalícia Pós Edital TJSP',
  'Base Forte 2026',
  'Lanç. Livro Felipe Graton'
];

/**
 * Classifica o curso, lançamento e tipo (VIP/Normal) a partir do nome da campanha.
 */
export function classifyCampaign(name) {
  const upper = String(name || '').toUpperCase();
  const isVip = upper.includes('VIP');

  let courseKey = 'OUTROS';
  let courseLabel = 'Outros';

  if (upper.includes('BLACK') || upper.includes('BV-') || upper.includes('VITALÍCIA') || upper.includes('VITALICIA')) {
    courseKey = 'BLACK';
    courseLabel = 'Black / Vitalícia';
  } else if (upper.includes('PI-') || upper.includes('INSS')) {
    courseKey = 'PI';
    courseLabel = 'INSS (PI)';
  } else if (upper.includes('PES-') || upper.includes('TJ-SP') || upper.includes('TJSP')) {
    courseKey = 'PES';
    courseLabel = 'TJ-SP (PES)';
  } else if (
    upper.includes('PBB-') ||
    upper.includes('PBC-') ||
    upper.includes('BANCÁRIO') ||
    upper.includes('BANCARIO') ||
    upper.includes('BANCO DO BRASIL')
  ) {
    courseKey = 'PBC';
    courseLabel = 'Bancário (PBB/PBC)';
  }

  const bracketMatch = String(name || '').match(/\[([^\]]+)\]/);
  const launchCode = bracketMatch ? bracketMatch[1].trim() : String(name || '').trim();

  return {
    courseKey,
    courseLabel,
    launchCode,
    type: isVip ? 'VIP' : 'Normal'
  };
}

async function discoverCampaigns() {
  const map = new Map();

  if (config.sendflowApiKey) {
    try {
      const active = await fetchActiveReleases();
      for (const r of active) {
        map.set(r.name, {
          name: r.name,
          activeInSendflow: true,
          releaseId: r.id,
          groupLimit: r.groupLimit || 900,
          image: r.image || null
        });
      }
    } catch (err) {
      console.warn('[DASHBOARD] ⚠️ Falha ao consultar /releases:', err.message);
    }
  }

  const supabase = getSupabaseClient();
  const { data: recentRows, error } = await supabase
    .from(config.supabaseTableEvents)
    .select('nome_campanha, id_campanha')
    .order('id', { ascending: false })
    .limit(500);

  if (!error && Array.isArray(recentRows)) {
    for (const row of recentRows) {
      if (row.nome_campanha && !map.has(row.nome_campanha)) {
        map.set(row.nome_campanha, {
          name: row.nome_campanha,
          activeInSendflow: false,
          releaseId: row.id_campanha || null,
          groupLimit: 900,
          image: null
        });
      }
    }
  }

  for (const name of KNOWN_RECENT_CAMPAIGNS) {
    if (!map.has(name)) {
      map.set(name, {
        name,
        activeInSendflow: false,
        releaseId: null,
        groupLimit: 900,
        image: null
      });
    }
  }

  return [...map.values()].filter((c) => !c.name.toUpperCase().includes('TESTE'));
}

async function fetchActiveCampaignGroupsSummary(supabase, campaignName) {
  const [groupsRes, latestRes] = await Promise.all([
    supabase
      .from('vw_leads_ativos_por_grupo')
      .select('nome_grupo, total_leads_ativos')
      .eq('nome_campanha', campaignName),
    supabase
      .from(config.supabaseTableEvents)
      .select('nome_grupo, timestamp')
      .eq('nome_campanha', campaignName)
      .eq('ent_sai', 'Entrou')
      .order('timestamp', { ascending: false })
      .limit(1)
      .maybeSingle()
  ]);

  const groups = Array.isArray(groupsRes.data)
    ? groupsRes.data.map((g) => ({
        nome_grupo: g.nome_grupo,
        total_leads_ativos: Number(g.total_leads_ativos || 0)
      }))
    : [];

  groups.sort((a, b) => b.total_leads_ativos - a.total_leads_ativos);

  const latestGroupName = latestRes.data?.nome_grupo || groups[0]?.nome_grupo || null;
  const latestGroupObj = groups.find((g) => g.nome_grupo === latestGroupName) || groups[0] || null;

  return {
    currentGroup: latestGroupObj?.nome_grupo || latestGroupName || 'Sem grupo ativo',
    currentGroupCount: latestGroupObj?.total_leads_ativos || 0,
    groupsCount: groups.length,
    groups
  };
}

async function fetchDashboardSnapshot() {
  const supabase = getSupabaseClient();
  const campaignsMeta = await discoverCampaigns();
  const todayBr = getBrasiliaDateTimeParts().dateStr;

  const campaigns = [];
  const nowMs = Date.now();

  for (const meta of campaignsMeta) {
    // Campanhas encerradas ficam em cache por 1 semana (renovando no domingo)
    if (!meta.activeInSendflow) {
      const cachedCamp = campaignStatsCache.get(meta.name);
      if (cachedCamp && isArchivedCacheValid(cachedCamp.fetchedAtMs)) {
        campaigns.push(cachedCamp.campaign);
        continue;
      }
    }

    try {
      const [activeRes, dailyRes] = await Promise.all([
        supabase
          .from('vw_leads_ativos_grupos')
          .select('quantidade_de_leads')
          .eq('nome_campanha', meta.name)
          .maybeSingle(),
        supabase
          .from('vw_movimentacao_diaria_grupos')
          .select('dia, entradas, saidas, saldo_dia')
          .eq('nome_campanha', meta.name)
          .order('dia', { ascending: false })
          .limit(90)
      ]);

      if (activeRes.error) {
        console.warn(`[DASHBOARD] ⚠️ Erro em vw_leads_ativos_grupos (${meta.name}):`, activeRes.error.message);
        continue;
      }

      const activeLeads = Number(activeRes.data?.quantidade_de_leads || 0);
      const dailyRows = Array.isArray(dailyRes.data)
        ? dailyRes.data
            .map((d) => ({
              dia: String(d.dia),
              entradas: Number(d.entradas || 0),
              saidas: Number(d.saidas || 0),
              saldo_dia: Number(d.saldo_dia || 0)
            }))
            .sort((a, b) => a.dia.localeCompare(b.dia))
        : [];

      if (activeLeads === 0 && dailyRows.length === 0) {
        continue;
      }

      let groupSummary = { currentGroup: null, currentGroupCount: 0, groupsCount: 0, groups: [] };
      if (meta.activeInSendflow) {
        groupSummary = await fetchActiveCampaignGroupsSummary(supabase, meta.name);
        campaignDetailCache.set(meta.name, {
          fetchedAtMs: Date.now(),
          data: { groups: groupSummary.groups }
        });
      }

      const todayRow = dailyRows.find((d) => d.dia === todayBr) || { entradas: 0, saidas: 0, saldo_dia: 0 };
      const last7Rows = dailyRows.slice(-7);
      const entries7d = last7Rows.reduce((acc, d) => acc + d.entradas, 0);
      const classification = classifyCampaign(meta.name);

      const campaignObj = {
        name: meta.name,
        displayName: meta.name.trim(),
        releaseId: meta.releaseId,
        activeInSendflow: meta.activeInSendflow,
        groupLimit: meta.groupLimit,
        image: meta.image,
        ...classification,
        activeLeads,
        todayEntries: todayRow.entradas,
        todayExits: todayRow.saidas,
        todayNet: todayRow.saldo_dia,
        entries7d,
        currentGroup: groupSummary.currentGroup,
        currentGroupCount: groupSummary.currentGroupCount,
        groupsCount: groupSummary.groupsCount,
        groups: groupSummary.groups,
        daily: dailyRows
      };

      campaignStatsCache.set(meta.name, {
        fetchedAtMs: Date.now(),
        todayBr,
        campaign: campaignObj
      });

      campaigns.push(campaignObj);
    } catch (err) {
      console.warn(`[DASHBOARD] ⚠️ Falha ao carregar "${meta.name}":`, err.message);
    }

    await sleep(40);
  }

  campaigns.sort((a, b) => {
    if (a.activeInSendflow !== b.activeInSendflow) return a.activeInSendflow ? -1 : 1;
    return b.activeLeads - a.activeLeads;
  });

  const brNow = getBrasiliaDateTimeParts();
  persistArchivedDiskCache();
  return {
    updatedAtBr: brNow.fullStr,
    todayBr: brNow.dateStr,
    cacheTtlSeconds: Math.round(DASHBOARD_CACHE_TTL_MS / 1000),
    campaigns
  };
}

function attachCachedDailyUniques(snapshot) {
  const now = Date.now();
  return {
    ...snapshot,
    campaigns: (snapshot.campaigns || []).map((c) => {
      const cachedUniques = dailyUniquesCache.get(c.name);
      if (!cachedUniques || !cachedUniques.data?.rows) return c;

      const isValid = c.activeInSendflow
        ? (now - cachedUniques.fetchedAtMs) < DASHBOARD_CACHE_TTL_MS
        : isArchivedCacheValid(cachedUniques.fetchedAtMs);

      if (isValid) {
        return {
          ...c,
          dailyUniques: cachedUniques.data.rows,
          dailyUniquesLoaded: true
        };
      }
      return c;
    })
  };
}

export async function getDashboardData({ forceRefresh = false } = {}) {
  const now = Date.now();
  const ageMs = now - cache.fetchedAtMs;

  if (cache.data && !forceRefresh && ageMs < DASHBOARD_CACHE_TTL_MS) {
    const startDates = await getSharedStartDates();
    return {
      ...attachCachedDailyUniques(cache.data),
      startDates,
      courseCovers: await getCourseCovers(),
      fromCache: true,
      nextRefreshInSec: Math.max(0, Math.ceil((DASHBOARD_CACHE_TTL_MS - ageMs) / 1000))
    };
  }

  if (cache.data && forceRefresh && ageMs < MANUAL_REFRESH_COOLDOWN_MS) {
    const startDates = await getSharedStartDates();
    return {
      ...attachCachedDailyUniques(cache.data),
      startDates,
      courseCovers: await getCourseCovers(),
      fromCache: true,
      cooldownActive: true,
      nextRefreshInSec: Math.max(0, Math.ceil((DASHBOARD_CACHE_TTL_MS - ageMs) / 1000))
    };
  }

  if (!inflightPromise) {
    inflightPromise = fetchDashboardSnapshot()
      .then((snapshot) => {
        cache = { fetchedAtMs: Date.now(), data: snapshot };
        return snapshot;
      })
      .finally(() => {
        inflightPromise = null;
      });
  }

  const snapshot = await inflightPromise;
  const startDates = await getSharedStartDates();
  return {
    ...attachCachedDailyUniques(snapshot),
    startDates,
    courseCovers: await getCourseCovers(),
    fromCache: false,
    nextRefreshInSec: Math.round(DASHBOARD_CACHE_TTL_MS / 1000)
  };
}

/**
 * Busca detalhamento de grupos de uma campanha específica (com cache de 5 minutos).
 */
export async function getCampaignGroupsDetail(campaignName) {
  const now = Date.now();
  const ttlMs = getCampaignCacheTtlMs(campaignName);
  const cached = campaignDetailCache.get(campaignName);
  if (cached && (now - cached.fetchedAtMs) < ttlMs) {
    return { ...cached.data, fromCache: true };
  }

  const supabase = getSupabaseClient();
  const summary = await fetchActiveCampaignGroupsSummary(supabase, campaignName);
  const payload = {
    currentGroup: summary.currentGroup,
    currentGroupCount: summary.currentGroupCount,
    groupsCount: summary.groupsCount,
    groups: summary.groups
  };

  campaignDetailCache.set(campaignName, { fetchedAtMs: now, data: payload });
  return { ...payload, fromCache: false };
}

function computeDailyUniquesInMemory(events) {
  const pairEndOfDay = new Map(); // `${dia}|${numero}|${grupo}` -> is_in
  for (const ev of events) {
    if (!ev.numero_lead || !ev.timestamp) continue;
    const dia = String(ev.timestamp).slice(0, 10);
    const key = `${dia}|${ev.numero_lead}|${ev.nome_grupo || ''}`;
    const prev = pairEndOfDay.get(key);
    const curTime = new Date(ev.timestamp).getTime();
    if (!prev || curTime > prev.t || (curTime === prev.t && ev.id > prev.id)) {
      pairEndOfDay.set(key, {
        dia,
        numero: ev.numero_lead,
        grupo: ev.nome_grupo || '',
        isIn: ev.ent_sai === 'Entrou' ? 1 : 0,
        t: curTime,
        id: ev.id
      });
    }
  }

  // Ordena por dia para calcular transições por par
  const byPair = new Map();
  const sortedEntries = [...pairEndOfDay.values()].sort((a, b) => a.dia.localeCompare(b.dia));
  const deltaLeadDay = new Map(); // `${dia}|${numero}` -> delta

  for (const item of sortedEntries) {
    const pairKey = `${item.numero}|${item.grupo}`;
    const prevIn = byPair.get(pairKey) || 0;
    const delta = item.isIn - prevIn;
    byPair.set(pairKey, item.isIn);
    if (delta !== 0) {
      const ldKey = `${item.dia}|${item.numero}`;
      deltaLeadDay.set(ldKey, (deltaLeadDay.get(ldKey) || 0) + delta);
    }
  }

  // Agrupa por lead ordenado por dia para contar entrada/saída de único ativo
  const leadEvents = new Map();
  for (const [ldKey, delta] of deltaLeadDay.entries()) {
    const sep = ldKey.indexOf('|');
    const dia = ldKey.slice(0, sep);
    const numero = ldKey.slice(sep + 1);
    if (!leadEvents.has(numero)) leadEvents.set(numero, []);
    leadEvents.get(numero).push({ dia, delta });
  }

  const deltaUniquesByDay = new Map();
  for (const arr of leadEvents.values()) {
    arr.sort((a, b) => a.dia.localeCompare(b.dia));
    let activeGroups = 0;
    for (const { dia, delta } of arr) {
      const before = activeGroups;
      activeGroups += delta;
      if (before <= 0 && activeGroups > 0) {
        deltaUniquesByDay.set(dia, (deltaUniquesByDay.get(dia) || 0) + 1);
      } else if (before > 0 && activeGroups <= 0) {
        deltaUniquesByDay.set(dia, (deltaUniquesByDay.get(dia) || 0) - 1);
      }
    }
  }

  const days = [...deltaUniquesByDay.keys()].sort();
  let total = 0;
  return days.map((dia) => {
    total += deltaUniquesByDay.get(dia);
    return { dia, leads_unicos: total };
  });
}

/**
 * Retorna a série histórica de leads únicos ativos ao final de cada dia para a campanha.
 * Usa a RPC `get_campanha_leads_unicos_por_dia` no Postgres quando disponível e faz fallback
 * em memória para campanhas menores caso a função SQL ainda não tenha sido aplicada.
 */
export async function getCampaignDailyUniques(campaignName) {
  const now = Date.now();
  const found = cache.data?.campaigns?.find((c) => c.name === campaignName);
  const isArchived = Boolean(found && !found.activeInSendflow);
  const cached = dailyUniquesCache.get(campaignName);
  const cacheValid = cached && (isArchived ? isArchivedCacheValid(cached.fetchedAtMs) : (now - cached.fetchedAtMs) < DASHBOARD_CACHE_TTL_MS);

  if (cacheValid) {
    return { ...cached.data, fromCache: true };
  }

  if (dailyUniquesInflight.has(campaignName)) {
    return dailyUniquesInflight.get(campaignName);
  }

  const job = (async () => {
    const supabase = getSupabaseClient();
    let rpcData = null;
    let rpcErr = null;

    // Tenta até 2 vezes a RPC no Postgres
    for (let attempt = 1; attempt <= 2; attempt++) {
      const res = await supabase.rpc('get_campanha_leads_unicos_por_dia', {
        p_nome_campanha: campaignName
      });
      rpcData = res.data;
      rpcErr = res.error;
      if (!rpcErr && Array.isArray(rpcData)) break;

      const isMissingFn = rpcErr?.code === 'PGRST202' || rpcErr?.code === '42883';
      if (isMissingFn) break;
      console.warn(`[DASHBOARD] ⚠️ Tentativa ${attempt} RPC únicos (${campaignName}):`, rpcErr?.message);
      if (attempt < 2) await sleep(500);
    }

    if (!rpcErr && Array.isArray(rpcData)) {
      const rows = rpcData.map((r) => ({
        dia: String(r.dia),
        leads_unicos: Number(r.leads_unicos || 0)
      }));
      const payload = { source: 'rpc', rows };
      dailyUniquesCache.set(campaignName, { fetchedAtMs: Date.now(), data: payload });
      persistArchivedDiskCache();
      return { ...payload, fromCache: false };
    }

    const isMissingFn = rpcErr?.code === 'PGRST202' || rpcErr?.code === '42883';

    // Fallback seguro apenas se a função SQL ainda não existe e a campanha tiver até 50.000 eventos
    const { count, error: cntErr } = await supabase
      .from(config.supabaseTableEvents)
      .select('id', { count: 'exact', head: true })
      .eq('nome_campanha', campaignName);

    if (cntErr) {
      throw new Error(rpcErr?.message || cntErr.message);
    }

    if ((count || 0) > 50000) {
      if (isMissingFn) {
        return {
          source: 'pending_sql',
          needsMigration: true,
          message: 'Execute o item 5 de supabase_migration_fix.sql no Supabase.',
          rows: [],
          fromCache: false
        };
      }
      throw new Error(rpcErr?.message || 'Timeout ao calcular leads únicos no banco.');
    }

    const events = [];
    let from = 0;
    while (true) {
      const { data, error } = await supabase
        .from(config.supabaseTableEvents)
        .select('id, numero_lead, nome_grupo, ent_sai, timestamp')
        .eq('nome_campanha', campaignName)
        .order('id', { ascending: true })
        .range(from, from + 999);
      if (error) throw error;
      if (!data || data.length === 0) break;
      events.push(...data);
      if (data.length < 1000) break;
      from += 1000;
      await sleep(30);
    }

    const adminSet = await getAdminNumbersSet();
    const filteredEvents = adminSet.size > 0
      ? events.filter((ev) => !adminSet.has(String(ev.numero_lead)))
      : events;

    const rows = computeDailyUniquesInMemory(filteredEvents);
    const payload = { source: 'memory', rows };
    dailyUniquesCache.set(campaignName, { fetchedAtMs: Date.now(), data: payload });
    return { ...payload, fromCache: false };
  })().finally(() => {
    dailyUniquesInflight.delete(campaignName);
  });

  dailyUniquesInflight.set(campaignName, job);
  return job;
}

/* ==================== FILTRO DE ADMs ==================== */

const ADMIN_SET_TTL_MS = 10 * 60 * 1000;
let adminNumbersCache = { fetchedAtMs: 0, set: null };

function isMissingAdminsTable(error) {
  const msg = String(error?.message || '');
  return msg.includes('numeros_admins') || error?.code === 'PGRST202' || error?.code === '42883' || error?.code === '42P01';
}

/**
 * Limpa todos os caches do dashboard (memória e disco). Usado após detectar/alterar ADMs,
 * já que todas as contagens mudam.
 */
export function clearDashboardCaches() {
  cache = { fetchedAtMs: 0, data: null };
  campaignStatsCache.clear();
  campaignDetailCache.clear();
  dailyUniquesCache.clear();
  adminNumbersCache = { fetchedAtMs: 0, set: null };
  persistArchivedDiskCache();
}

/**
 * Conjunto de números de ADM (cache de 10 min) para filtrar cálculos em memória.
 */
async function getAdminNumbersSet() {
  const now = Date.now();
  if (adminNumbersCache.set && (now - adminNumbersCache.fetchedAtMs) < ADMIN_SET_TTL_MS) {
    return adminNumbersCache.set;
  }

  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('numeros_admins')
    .select('numero_lead');

  const set = new Set();
  if (!error && Array.isArray(data)) {
    for (const row of data) {
      if (row.numero_lead) set.add(String(row.numero_lead));
    }
  }
  adminNumbersCache = { fetchedAtMs: now, set };
  return set;
}

export async function listAdmins() {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('numeros_admins')
    .select('numero_lead, grupos_detectados, origem, detectado_em')
    .order('grupos_detectados', { ascending: false });

  if (error) {
    if (isMissingAdminsTable(error)) {
      return { admins: [], needsMigration: true };
    }
    throw new Error(error.message);
  }

  return {
    admins: (data || []).map((r) => ({
      numero: String(r.numero_lead),
      grupos: Number(r.grupos_detectados || 0),
      origem: r.origem || 'auto',
      detectadoEm: r.detectado_em || null
    })),
    needsMigration: false
  };
}

/**
 * Roda a detecção de ADMs no banco (número com 'Entrou' em mais de minGroups grupos distintos).
 * Operação pesada: deve ser executada raramente, sob demanda.
 */
export async function detectAdmins(minGroups = 15) {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('detectar_admins', {
    p_min_grupos: minGroups
  });

  if (error) {
    if (isMissingAdminsTable(error)) {
      return {
        needsMigration: true,
        message: 'Execute o item 8 de supabase_migration_fix.sql no SQL Editor do Supabase.'
      };
    }
    throw new Error(error.message);
  }

  clearDashboardCaches();

  const detected = Array.isArray(data)
    ? data.map((r) => ({ numero: String(r.numero_lead), grupos: Number(r.grupos_detectados || 0) }))
    : [];

  const { admins } = await listAdmins();
  console.log(`[ADMIN] 🛡️ Detecção concluída (>${minGroups} grupos): ${detected.length} detectados nesta rodada, ${admins.length} no total.`);
  return { needsMigration: false, detected, admins };
}

/**
 * Marca manualmente um número como ADM.
 */
export async function addAdminManual(numero) {
  const clean = String(numero).replace(/\D/g, '');
  if (!clean) throw new Error('Número inválido.');

  const supabase = getSupabaseClient();
  const { error } = await supabase
    .from('numeros_admins')
    .upsert(
      { numero_lead: clean, origem: 'manual', detectado_em: new Date().toISOString() },
      { onConflict: 'numero_lead' }
    );

  if (error) {
    if (isMissingAdminsTable(error)) {
      return { needsMigration: true };
    }
    throw new Error(error.message);
  }

  clearDashboardCaches();
  return { needsMigration: false, ...(await listAdmins()) };
}

/**
 * Remove um número da lista de ADMs (volta a contar como lead).
 */
export async function removeAdmin(numero) {
  const clean = String(numero).replace(/\D/g, '');
  if (!clean) throw new Error('Número inválido.');

  const supabase = getSupabaseClient();
  const { error } = await supabase
    .from('numeros_admins')
    .delete()
    .eq('numero_lead', clean);

  if (error && !isMissingAdminsTable(error)) {
    throw new Error(error.message);
  }

  clearDashboardCaches();
  return await listAdmins();
}

function readLocalCourseCovers() {
  try {
    if (!fs.existsSync(courseCoversFilePath)) return {};
    return JSON.parse(fs.readFileSync(courseCoversFilePath, 'utf8') || '{}');
  } catch {
    return {};
  }
}

function writeLocalCourseCovers(mapObj) {
  try {
    fs.mkdirSync(path.dirname(courseCoversFilePath), { recursive: true });
    fs.writeFileSync(courseCoversFilePath, JSON.stringify(mapObj), 'utf8');
  } catch (err) {
    console.warn('[DASHBOARD] ⚠️ Falha ao salvar arquivo local de capas:', err.message);
  }
}

export async function getCourseCovers() {
  if (courseCoversCache) {
    return courseCoversCache;
  }

  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('cursos_config')
    .select('curso_key, capa');

  if (!error && Array.isArray(data)) {
    const mapObj = {};
    for (const row of data) {
      if (row.curso_key && row.capa) {
        mapObj[row.curso_key] = row.capa;
      }
    }
    courseCoversCache = mapObj;
    return mapObj;
  }

  // Fallback para arquivo local se a tabela cursos_config ainda não existir
  courseCoversCache = readLocalCourseCovers();
  return courseCoversCache;
}

export async function saveCourseCover(courseKey, image) {
  const current = { ...(await getCourseCovers()) };

  if (image) {
    current[courseKey] = image;
  } else {
    delete current[courseKey];
  }

  courseCoversCache = current;
  writeLocalCourseCovers(current);

  const supabase = getSupabaseClient();
  if (image) {
    const { error } = await supabase
      .from('cursos_config')
      .upsert(
        {
          curso_key: courseKey,
          capa: image,
          updated_at: new Date().toISOString()
        },
        { onConflict: 'curso_key' }
      );
    if (error && !String(error.message || '').includes('cursos_config')) {
      console.warn('[DASHBOARD] ⚠️ Erro ao salvar capa no Supabase:', error.message);
    }
  } else {
    const { error } = await supabase
      .from('cursos_config')
      .delete()
      .eq('curso_key', courseKey);
    if (error && !String(error.message || '').includes('cursos_config')) {
      console.warn('[DASHBOARD] ⚠️ Erro ao remover capa no Supabase:', error.message);
    }
  }

  return current;
}

function readLocalStartDates() {
  try {
    if (!fs.existsSync(startDatesFilePath)) return {};
    return JSON.parse(fs.readFileSync(startDatesFilePath, 'utf8') || '{}');
  } catch {
    return {};
  }
}

function writeLocalStartDates(mapObj) {
  try {
    fs.mkdirSync(path.dirname(startDatesFilePath), { recursive: true });
    fs.writeFileSync(startDatesFilePath, JSON.stringify(mapObj, null, 2), 'utf8');
  } catch (err) {
    console.warn('[DASHBOARD] ⚠️ Falha ao salvar arquivo local de datas:', err.message);
  }
}

export async function getSharedStartDates() {
  if (sharedStartDatesCache) {
    return sharedStartDatesCache;
  }

  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('campanhas_config')
    .select('nome_campanha, data_inicio');

  if (!error && Array.isArray(data)) {
    const mapObj = {};
    for (const row of data) {
      if (row.nome_campanha && row.data_inicio) {
        mapObj[row.nome_campanha] = String(row.data_inicio).slice(0, 10);
      }
    }
    sharedStartDatesCache = mapObj;
    return mapObj;
  }

  // Fallback para arquivo local se a tabela campanhas_config ainda não existir
  sharedStartDatesCache = readLocalStartDates();
  return sharedStartDatesCache;
}

export async function saveSharedStartDate(campaignName, startDate) {
  const current = { ...(await getSharedStartDates()) };
  const cleanDate = startDate ? String(startDate).slice(0, 10) : null;

  if (cleanDate) {
    current[campaignName] = cleanDate;
  } else {
    delete current[campaignName];
  }

  sharedStartDatesCache = current;
  writeLocalStartDates(current);

  const supabase = getSupabaseClient();
  if (cleanDate) {
    const { error } = await supabase
      .from('campanhas_config')
      .upsert(
        {
          nome_campanha: campaignName,
          data_inicio: cleanDate,
          updated_at: new Date().toISOString()
        },
        { onConflict: 'nome_campanha' }
      );
    if (error && !String(error.message || '').includes('campanhas_config')) {
      console.warn('[DASHBOARD] ⚠️ Erro ao salvar data no Supabase:', error.message);
    }
  } else {
    const { error } = await supabase
      .from('campanhas_config')
      .delete()
      .eq('nome_campanha', campaignName);
    if (error && !String(error.message || '').includes('campanhas_config')) {
      console.warn('[DASHBOARD] ⚠️ Erro ao remover data no Supabase:', error.message);
    }
  }

  return current;
}
