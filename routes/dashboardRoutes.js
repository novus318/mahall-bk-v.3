import express from 'express';
import { getDashboardStats, getRecentActivity, getInventoryStats } from '../controllers/dashboardController.js';
import { protect } from '../middleware/authMiddleware.js';

const router = express.Router();

// Dashboard data must never be cached (prevents stale 304 responses)
router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    next();
});

router.get('/stats', protect, getDashboardStats);
router.get('/recent', protect, getRecentActivity);
router.get('/inventory', protect, getInventoryStats);

export default router;
