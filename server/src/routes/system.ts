// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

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
        type: "info",
      }
    };

    const status = statusData ? JSON.parse(statusData) : defaultStatus;
    res.json(status);
  } catch {
    res.json({ maintenance: false, banner: { active: false } });
  }
});

export default router;
