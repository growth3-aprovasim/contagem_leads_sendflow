import { Router } from 'express';
import {
  handleWebhook,
  handleHealth,
  handleStats,
  handleSync,
  handleSyncStatus,
  handleDashboardPage,
  handleDashboardApi,
  handleCampaignDetailApi,
  handleCampaignDailyUniquesApi,
  handleSaveStartDateApi,
  handleSaveCourseCoverApi,
  handleListAdminsApi,
  handleDetectAdminsApi,
  handleAddAdminApi,
  handleRemoveAdminApi
} from '../controllers/webhookController.js';
import { validateSendtok } from '../middlewares/authMiddleware.js';

const router = Router();

// Painel visual de monitoramento (GET / e GET /dashboard) e API em cache de 5 min
router.get('/', handleDashboardPage);
router.get('/dashboard', handleDashboardPage);
router.get('/api/dashboard', handleDashboardApi);
router.get('/api/dashboard/campaign', handleCampaignDetailApi);
router.get('/api/dashboard/daily-uniques', handleCampaignDailyUniquesApi);
router.post('/api/dashboard/start-date', handleSaveStartDateApi);
router.post('/api/dashboard/course-cover', handleSaveCourseCoverApi);
router.get('/api/dashboard/admins', handleListAdminsApi);
router.post('/api/dashboard/admins/detect', handleDetectAdminsApi);
router.post('/api/dashboard/admins/add', handleAddAdminApi);
router.post('/api/dashboard/admins/remove', handleRemoveAdminApi);

// Endpoint de saúde para checagem rápida
router.get('/health', handleHealth);

// Endpoint de estatísticas de contagem
router.get('/stats', handleStats);

// Endpoints de reconciliação com o SendFlow
router.get('/sync/status', handleSyncStatus);
router.post('/sync', validateSendtok, handleSync);

// Endpoints principais para receber o webhook do Sendflow
// Suporta tanto /webhook quanto / para flexibilidade total
router.post('/webhook', validateSendtok, handleWebhook);
router.post('/', validateSendtok, handleWebhook);

export default router;
