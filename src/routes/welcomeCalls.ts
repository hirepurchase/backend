import { Router } from 'express';
import { getOfficerAgents, getOfficers, getTransferHistory, transferWelcomeCalls } from '../controllers/welcomeCallController';
import { assignBrokenPromiseFollowUps, getBrokenPromises, getOfficerDayCalls, getTodaysAllocations, moveTodaysCalls, reshareTodaysCalls } from '../controllers/callAllocationController';
import { authenticateAdmin, requireAnyPermission } from '../middleware/auth';
import { PERMISSIONS } from '../constants/permissions';

const router = Router();
const manage = [authenticateAdmin, requireAnyPermission(PERMISSIONS.MANAGE_CSO_ASSIGNMENTS)];
// Today's shared calls are also run by recovery-call supervisors.
const supervise = [authenticateAdmin, requireAnyPermission(PERMISSIONS.MANAGE_CSO_ASSIGNMENTS, PERMISSIONS.SUPERVISE_RECOVERY_CALLS)];

// Who makes welcome calls for which agents, and moving agents between them.
router.get('/officers', ...manage, getOfficers);
router.get('/officers/:id/agents', ...manage, getOfficerAgents);
router.post('/transfer', ...manage, transferWelcomeCalls);
router.get('/history', ...manage, getTransferHistory);

// Today's shared recovery and reminder calls for customer service.
router.get('/allocations/today', ...supervise, getTodaysAllocations);
router.get('/allocations/officer/:id', ...supervise, getOfficerDayCalls);
router.post('/allocations/reshare', ...supervise, reshareTodaysCalls);
router.post('/allocations/move', ...supervise, moveTodaysCalls);

// Promises to pay not kept: seen by supervisors and sent back to a caller.
router.get('/broken-promises', ...supervise, getBrokenPromises);
router.post('/broken-promises/assign', ...supervise, assignBrokenPromiseFollowUps);

export default router;
