// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Navigate, Outlet } from 'react-router-dom';
import { useAuthStore } from '@store/auth';

const ProtectedRoute = () => {
  const { user, hasRestoredKeys } = useAuthStore(state => ({
    user: state.user,
    hasRestoredKeys: state.hasRestoredKeys
  }));

  if (user === null) {
    return <Navigate to="/login" replace />;
  }

  if (!hasRestoredKeys) {
    return <Navigate to="/login" replace />;
  }
  
  return <Outlet />;
};

export default ProtectedRoute;
