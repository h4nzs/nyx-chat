// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { parseUsernameHashSegment } from '@utils/usernameLink';

export default function UsernameLinkPage() {
  const { hashId } = useParams<{ hashId: string }>();
  const navigate = useNavigate();
  const { t } = useTranslation(['common']);

  const valid = parseUsernameHashSegment(hashId);

  useEffect(() => {
    if (!valid) {
      toast.error(t('common:connect.invalid_link', 'Invalid connection link'));
      navigate('/chat', { replace: true });
    }
  }, [valid, navigate, t]);

  if (!valid) return null;
  return <Navigate to={`/connect?u=${encodeURIComponent(valid)}`} replace />;
}
