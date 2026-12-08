import { Router } from 'express';
import { authenticateAdmin } from '../middleware/auth';
import { checkPaymentGateway, getPaymentGatewaySettings, putPaymentGatewaySettings } from '../controllers/paymentGatewayController';
import { checkTest, getTest, listTests, startTest } from '../controllers/gatewayTestController';
import { getTestCharge, listTestCharges, refundTestCharge, startTestCharge, submitTestOtp } from '../controllers/paystackTestController';

// Which gateway sends prompts for web and app payments. Super admin only,
// checked in the controller.
const router = Router();
router.use(authenticateAdmin);
router.get('/', getPaymentGatewaySettings);
router.put('/', putPaymentGatewaySettings);
router.post('/check', checkPaymentGateway);
// The Paystack test page: a small real charge tied to no contract.
router.get('/test', listTestCharges);
router.post('/test/charge', startTestCharge);
router.get('/test/:reference', getTestCharge);
router.post('/test/:reference/otp', submitTestOtp);
router.post('/test/:reference/refund', refundTestCharge);
// Hubtel collection tests and payout tests through either gateway.
router.get('/tests', listTests);
router.post('/tests', startTest);
router.get('/tests/:reference', getTest);
router.post('/tests/:reference/check', checkTest);
export default router;
