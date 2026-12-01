import { Router } from 'express';
import { authenticateAdmin, requireAnyPermission } from '../middleware/auth';
import { PERMISSIONS } from '../constants/permissions';
import { getMyEarnings, getMyEarningsMonth } from '../controllers/earningsController';

const router = Router();
router.get('/mine', authenticateAdmin, requireAnyPermission(PERMISSIONS.VIEW_AGENT_COMMISSIONS), getMyEarnings);
router.get('/mine/month/:month', authenticateAdmin, requireAnyPermission(PERMISSIONS.VIEW_AGENT_COMMISSIONS), getMyEarningsMonth);
export default router;
