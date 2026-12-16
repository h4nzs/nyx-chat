// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { AuthPayload } from './auth'
import { JwtPayload } from 'jsonwebtoken'

declare global {
  namespace Express {
    interface Request {
      user?: AuthPayload;
      deviceId?: string;
      jwtPayload?: JwtPayload;
      file?: {
        key?: string;
        path?: string;
        mimetype?: string;
        originalname?: string;
        size?: number;
      };
    }
  }
}
