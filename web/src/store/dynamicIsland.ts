// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { create } from 'zustand';
const uuidv4 = () => crypto.randomUUID();
import type { User } from './auth';

export interface NotificationActivity {
  type: 'notification';
  id: string;
  sender: Partial<User>;
  message: string;
  link: string;
}

export interface UploadActivity {
  type: 'upload';
  id: string;
  fileName: string;
  progress: number;
}

export type Activity = NotificationActivity | UploadActivity;

interface DynamicIslandState {
  activities: Activity[];
  addActivity: (activityData: Omit<NotificationActivity, 'id'> | Omit<UploadActivity, 'id'>, timeout?: number) => string;
  updateActivity: (id: string, updates: Partial<Activity>) => void;
  removeActivity: (id: string) => void;
}

const useDynamicIslandStore = create<DynamicIslandState>((set, get) => ({
  activities: [],

  addActivity: (activityData, timeout) => {
    const id = uuidv4();
    const newActivity = { ...activityData, id } as Activity;

    set(state => ({ activities: [newActivity, ...state.activities] }));

    if (timeout) {
      setTimeout(() => {
        get().removeActivity(id);
      }, timeout);
    }

    return id;
  },

  updateActivity: (id, updates) => {
    set(state => ({
      activities: state.activities.map(activity =>
        activity.id === id ? { ...activity, ...updates } as Activity : activity
      ),
    }));
  },

  removeActivity: (id) => {
    set(state => ({ activities: state.activities.filter(activity => activity.id !== id) }));
  },
}));

export default useDynamicIslandStore;
