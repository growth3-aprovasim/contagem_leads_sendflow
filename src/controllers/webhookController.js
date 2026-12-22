import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getLeadStats } from '../services/leadsService.js';
import { enqueueSendflowEvents, getQueueStats } from '../services/webhookQueue.js';
import { runSync, getSyncStatus } from '../services/sendflowSyncService.js';
import {
  getDashboardData,
  getCampaignGroupsDetail,
  getCampaignDailyUniques,
  saveSharedStartDate,
  saveCourseCover,
  listAdmins,
  detectAdmins,
  addAdminManual,
  removeAdmin
} from '../services/dashboardService.js';
import { getBrasiliaDateTimeParts } from '../utils/dateTime.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dashboardHtmlPath = path.resolve(__dirname, '../../public/index.html');

export async function handleWebhook(req, res) {
  try {
    const payload = req.body;

    if (
      !payload ||
      (Array.isArray(payload) && payload.length === 0) ||
      (!Array.isArray(payload) && (typeof payload !== 'object' || Object.keys(payload).length === 0))
    ) {
      return res.status(400).json({
        success: false,
        error: 'Payload vazio ou inválido recebido.'
      });
    }

    // Enfileira imediatamente e responde 200 OK sem bloquear no banco
    const { queued, deduped } = enqueueSendflowEvents(payload);

    // Log enxuto para acompanhamento sem saturar o stdout em picos
    const firstItem = Array.isArray(payload) ? payload[0] : payload;
    const event = String(firstItem?.event || '');
    const entSai = (event.includes('added') || event === 'group.updated.members.added') ? 'Entrou' : 'Saiu';
    const number = firstItem?.data?.number || 'N/A';
    const group = firstItem?.data?.groupName || 'N/A';
    const campaign = firstItem?.data?.campaignName || 'N/A';

    const icon = entSai === 'Entrou' ? '🟢 ➕' : '🔴 ➖';
    console.log(`[WEBHOOK] ${icon} [${entSai}] Lead: ${number} | Grupo: "${group}" | Campanha: "${campaign}" | Fila: +${queued} (dup: ${deduped})`);

    return res.status(200).json({
      success: true,
      message: 'Evento enfileirado para gravação com sucesso!',
      queued,
      deduped
    });
  } catch (error) {
    console.error('[WEBHOOK] ❌ Falha ao enfileirar evento:', error.message);

    const status = error.statusCode || 500;
    return res.status(status).json({
      success: false,
      error: 'Erro ao enfileirar evento do webhook.',
      details: error.message
    });
  }
}

export async function handleStats(req, res) {
  try {
    const stats = await getLeadStats();
    return res.status(200).json({
      success: true,
      total: stats?.length || 0,
      data: stats
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
}

export function handleHealth(req, res) {
  return res.status(200).json({
    status: 'online',
    service: 'Contagem Leads Sendflow Webhook Server',
    tabela: 'leads_grupos',
    queue: getQueueStats(),
    sync: getSyncStatus(),
    timestampBr: getBrasiliaDateTimeParts().fullStr,
    timestamp: new Date().toISOString()
  });
}

export function handleSyncStatus(req, res) {
  return res.status(200).json({
    success: true,
    ...getSyncStatus()
  });
}

export function handleDashboardPage(req, res) {
  return res.sendFile(dashboardHtmlPath);
}

export async function handleDashboardApi(req, res) {
  try {
    const forceRefresh = req.query?.refresh === 'true';
    const data = await getDashboardData({ forceRefresh });
    return res.status(200).json({
      success: true,
      ...data
    });
  } catch (error) {
    console.error('[DASHBOARD] ❌ Erro ao gerar painel:', error.message);
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
}

export async function handleCampaignDetailApi(req, res) {
  try {
    const name = req.query?.name;
    if (!name) {
      return res.status(400).json({ success: false, error: 'Parâmetro "name" é obrigatório.' });
    }
    const detail = await getCampaignGroupsDetail(String(name));
    return res.status(200).json({ success: true, ...detail });
  } catch (error) {
    console.error('[DASHBOARD] ❌ Erro ao carregar grupos da campanha:', error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
}

export async function handleCampaignDailyUniquesApi(req, res) {
  try {
    const name = req.query?.name;
    if (!name) {
      return res.status(400).json({ success: false, error: 'Parâmetro "name" é obrigatório.' });
    }
    const result = await getCampaignDailyUniques(String(name));
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    console.error('[DASHBOARD] ❌ Erro ao calcular leads únicos por dia:', error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
}

export async function handleSaveStartDateApi(req, res) {
  try {
    const { campaignName, startDate } = req.body || {};
    if (!campaignName) {
      return res.status(400).json({ success: false, error: 'Parâmetro "campaignName" é obrigatório.' });
    }
    const startDates = await saveSharedStartDate(String(campaignName), startDate || null);
    return res.status(200).json({ success: true, startDates });
  } catch (error) {
    console.error('[DASHBOARD] ❌ Erro ao salvar data de início:', error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
}

export async function handleSaveCourseCoverApi(req, res) {
  try {
    const { courseKey, image } = req.body || {};
    if (!courseKey) {
      return res.status(400).json({ success: false, error: 'Parâmetro "courseKey" é obrigatório.' });
    }
    if (image != null) {
      if (typeof image !== 'string' || !(image.startsWith('data:image/') || /^https?:\/\//.test(image))) {
        return res.status(400).json({ success: false, error: 'Imagem inválida: envie um data URL de imagem ou uma URL http(s).' });
      }
      if (image.length > 2_000_000) {
        return res.status(413).json({ success: false, error: 'Imagem muito grande (máx. ~1.5MB após compressão).' });
      }
    }
    const courseCovers = await saveCourseCover(String(courseKey), image || null);
    return res.status(200).json({ success: true, courseCovers });
  } catch (error) {
    console.error('[DASHBOARD] ❌ Erro ao salvar capa do curso:', error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
}

/* ==================== FILTRO DE ADMs ==================== */

let adminDetectionRunning = false;

export async function handleListAdminsApi(req, res) {
  try {
    const result = await listAdmins();
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    console.error('[ADMIN] ❌ Erro ao listar ADMs:', error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
}

export async function handleDetectAdminsApi(req, res) {
  if (adminDetectionRunning) {
    return res.status(409).json({
      success: false,
      error: 'Já existe uma detecção de ADMs em andamento. Aguarde terminar.'
    });
  }

  adminDetectionRunning = true;
  try {
    const raw = Number(req.body?.minGroups);
    const minGroups = Number.isFinite(raw) ? Math.min(500, Math.max(3, Math.round(raw))) : 15;
    const result = await detectAdmins(minGroups);
    return res.status(200).json({ success: true, minGroups, ...result });
  } catch (error) {
    console.error('[ADMIN] ❌ Erro na detecção de ADMs:', error.message);
    return res.status(500).json({ success: false, error: error.message });
  } finally {
    adminDetectionRunning = false;
  }
}

export async function handleAddAdminApi(req, res) {
  try {
    const { numero } = req.body || {};
    if (!numero) {
      return res.status(400).json({ success: false, error: 'Parâmetro "numero" é obrigatório.' });
    }
    const result = await addAdminManual(String(numero));
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    console.error('[ADMIN] ❌ Erro ao adicionar ADM:', error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
}

export async function handleRemoveAdminApi(req, res) {
  try {
    const { numero } = req.body || {};
    if (!numero) {
      return res.status(400).json({ success: false, error: 'Parâmetro "numero" é obrigatório.' });
    }
    const result = await removeAdmin(String(numero));
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    console.error('[ADMIN] ❌ Erro ao remover ADM:', error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
}

export async function handleSync(req, res) {
  try {
    const releaseId = req.body?.releaseId || req.query?.releaseId || null;
    const campaignName = req.body?.campaignName || req.query?.campaignName || null;
    const dryRun = Boolean(req.body?.dryRun ?? req.query?.dryRun === 'true');
    const wait = Boolean(req.body?.wait ?? req.query?.wait === 'true');

    if (wait) {
      const result = await runSync({ releaseId, campaignName, dryRun });
      return res.status(200).json({
        success: true,
        ...result
      });
    }

    runSync({ releaseId, campaignName, dryRun }).catch((err) => {
      console.error('[SYNC] ❌ Erro na execução em segundo plano:', err.message);
    });

    return res.status(202).json({
      success: true,
      message: 'Sincronização iniciada em segundo plano. Consulte GET /sync/status para acompanhar.',
      dryRun,
      releaseId,
      campaignName
    });
  } catch (error) {
    return res.status(409).json({
      success: false,
      error: error.message
    });
  }
}
