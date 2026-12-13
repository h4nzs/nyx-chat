import { Router } from 'express';
import { redisClient } from '../lib/redis.js';

const router = Router();

router.get('/status', async (req, res) => {
  try {
    const statusData = await redisClient.get('nyx:system:status');

    const defaultStatus = {
      maintenance: false,
      banner: {
        active: false,
        message: "",
        type: "info", // 'info' | 'warning' | 'error'
      }
    };

    const status = statusData ? JSON.parse(statusData) : defaultStatus;
    res.json(status);
  } catch {
    res.json({ maintenance: false, banner: { active: false } });
  }
});

export default router;
