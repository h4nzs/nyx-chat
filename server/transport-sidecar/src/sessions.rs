// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

use dashmap::DashMap;
use std::collections::hash_map::DefaultHasher;
use std::collections::HashSet;
use std::hash::{Hash, Hasher};
use std::sync::Mutex;

// AUTH is rare, so 64 shards avoid contention without a growing lock table.
const LOCK_SHARDS: usize = 64;

// find+remove+insert under one per-user lock; two concurrent AUTHs would otherwise both survive.
pub struct SessionTable<V> {
    sessions: DashMap<String, V>,
    locks: Vec<Mutex<()>>,
}

impl<V> SessionTable<V> {
    pub fn new() -> Self {
        Self {
            sessions: DashMap::new(),
            locks: (0..LOCK_SHARDS).map(|_| Mutex::new(())).collect(),
        }
    }

    fn lock_for(&self, user_id: &str) -> &Mutex<()> {
        let mut hasher = DefaultHasher::new();
        user_id.hash(&mut hasher);
        let shard = (hasher.finish() as usize) % LOCK_SHARDS;
        &self.locks[shard]
    }

    pub fn len(&self) -> usize {
        self.sessions.len()
    }

    pub fn is_empty(&self) -> bool {
        self.sessions.is_empty()
    }
}

impl<V> Default for SessionTable<V> {
    fn default() -> Self {
        Self::new()
    }
}

impl<V: Clone> SessionTable<V> {
    // The caller closes the kicked connections after the lock is released, because close() does I/O.
    pub fn replace_user(&self, user_id: &str, new_key: String, new_value: V) -> Vec<(String, V)> {
        let prefix = format!("{user_id}:");
        let guard = self
            .lock_for(user_id)
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let stale: Vec<String> = self
            .sessions
            .iter()
            .filter(|entry| entry.key().starts_with(&prefix))
            .map(|entry| entry.key().clone())
            .collect();

        let mut kicked = Vec::with_capacity(stale.len());
        for key in stale {
            if let Some((key, value)) = self.sessions.remove(&key) {
                kicked.push((key, value));
            }
        }

        self.sessions.insert(new_key, new_value);
        drop(guard);
        kicked
    }

    pub fn remove(&self, key: &str) -> Option<V> {
        self.sessions.remove(key).map(|(_, value)| value)
    }

    pub fn get(&self, key: &str) -> Option<V> {
        self.sessions.get(key).map(|entry| entry.value().clone())
    }

    // One DashMap pass for the whole recipient list, and a Vec so callers never hold a shard lock while sending.
    pub fn matching_users(&self, user_ids: &[String], device_id: Option<&str>) -> Vec<(String, V)> {
        let wanted: HashSet<&str> = user_ids
            .iter()
            .map(String::as_str)
            .filter(|id| !id.is_empty())
            .collect();
        if wanted.is_empty() {
            return Vec::new();
        }
        let device = device_id.filter(|id| !id.is_empty());

        self.sessions
            .iter()
            .filter(|entry| {
                let mut parts = entry.key().splitn(3, ':');
                let Some(user) = parts.next() else {
                    return false;
                };
                if !wanted.contains(user) {
                    return false;
                }
                match device {
                    Some(want) => parts.next() == Some(want),
                    None => true,
                }
            })
            .map(|entry| (entry.key().clone(), entry.value().clone()))
            .collect()
    }
}

#[derive(Default)]
struct TagSubscriptionState {
    tags_by_session: std::collections::HashMap<String, HashSet<String>>,
    sessions_by_tag: std::collections::HashMap<String, HashSet<String>>,
}

// In-memory only: a tag subscription must never be persisted or linked to an account.
#[derive(Default)]
pub struct TagSubscriptions {
    inner: Mutex<TagSubscriptionState>,
}

impl TagSubscriptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn replace_session(&self, session_key: &str, tags: Vec<String>) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Self::remove_locked(&mut guard, session_key);
        let unique: HashSet<String> = tags.into_iter().collect();
        if unique.is_empty() {
            return;
        }
        for tag in &unique {
            guard
                .sessions_by_tag
                .entry(tag.clone())
                .or_default()
                .insert(session_key.to_string());
        }
        guard
            .tags_by_session
            .insert(session_key.to_string(), unique);
    }

    pub fn remove_session(&self, session_key: &str) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Self::remove_locked(&mut guard, session_key);
    }

    fn remove_locked(guard: &mut TagSubscriptionState, session_key: &str) {
        let Some(previous) = guard.tags_by_session.remove(session_key) else {
            return;
        };
        for tag in previous {
            if let Some(sessions) = guard.sessions_by_tag.get_mut(&tag) {
                sessions.remove(session_key);
                if sessions.is_empty() {
                    guard.sessions_by_tag.remove(&tag);
                }
            }
        }
    }

    pub fn matching_sessions(&self, tags: &[String]) -> Vec<String> {
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut matches = HashSet::new();
        for tag in tags {
            if let Some(sessions) = guard.sessions_by_tag.get(tag) {
                matches.extend(sessions.iter().cloned());
            }
        }
        matches.into_iter().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};
    use std::thread;

    #[test]
    fn replace_user_kicks_previous_session_and_keeps_one() {
        let table: SessionTable<&str> = SessionTable::new();

        assert!(table
            .replace_user("u1", "u1:a:1".into(), "conn-a")
            .is_empty());
        let kicked = table.replace_user("u1", "u1:b:2".into(), "conn-b");

        assert_eq!(kicked, vec![("u1:a:1".to_string(), "conn-a")]);
        assert_eq!(table.len(), 1);
        assert!(
            table.remove("u1:a:1").is_none(),
            "old session already dropped"
        );
        assert_eq!(table.remove("u1:b:2"), Some("conn-b"));
        assert!(table.is_empty());
    }

    #[test]
    fn replace_user_does_not_touch_other_users() {
        let table: SessionTable<&str> = SessionTable::new();
        table.replace_user("u1", "u1:a:1".into(), "conn-a1");
        table.replace_user("u2", "u2:a:1".into(), "conn-b1");

        let kicked = table.replace_user("u1", "u1:a:2".into(), "conn-a2");

        assert_eq!(kicked, vec![("u1:a:1".to_string(), "conn-a1")]);
        assert_eq!(table.len(), 2);
        assert_eq!(table.matching_users(&["u2".to_string()], None).len(), 1);
    }

    #[test]
    fn matching_users_distinguishes_device_and_prefix_collisions() {
        let table: SessionTable<u8> = SessionTable::new();
        table.replace_user("u1", "u1:d1:1".into(), 1);
        table.replace_user("u10", "u10:d1:1".into(), 2);

        assert_eq!(table.matching_users(&["u1".to_string()], None).len(), 1);
        assert_eq!(
            table.matching_users(&["u1".to_string()], Some("d1")).len(),
            1
        );
        assert_eq!(
            table.matching_users(&["u1".to_string()], Some("d2")).len(),
            0
        );
        assert_eq!(
            table
                .matching_users(&["u1".to_string(), "u10".to_string()], None)
                .len(),
            2,
            "a single iteration still finds both users"
        );
    }

    #[test]
    fn tag_subscriptions_fan_out_by_tag_and_clean_up_sessions() {
        let subs = TagSubscriptions::new();
        let tag_a = "A".repeat(43);
        let tag_b = "B".repeat(43);
        subs.replace_session("u1:d1:1", vec![tag_a.clone()]);
        subs.replace_session("u2:d2:2", vec![tag_a.clone(), tag_b.clone()]);

        let mut matched = subs.matching_sessions(std::slice::from_ref(&tag_a));
        matched.sort();
        assert_eq!(matched, vec!["u1:d1:1".to_string(), "u2:d2:2".to_string()]);
        assert_eq!(
            subs.matching_sessions(std::slice::from_ref(&tag_b)).len(),
            1
        );

        subs.replace_session("u1:d1:1", vec![tag_b.clone()]);
        assert_eq!(subs.matching_sessions(&[tag_a]).len(), 1);
        assert_eq!(
            subs.matching_sessions(std::slice::from_ref(&tag_b)).len(),
            2
        );

        subs.remove_session("u1:d1:1");
        assert_eq!(subs.matching_sessions(&[tag_b]).len(), 1);
    }

    #[test]
    fn concurrent_auth_leaves_exactly_one_session_per_user() {
        const THREADS: usize = 16;
        const ROUNDS: usize = 50;

        for round in 0..ROUNDS {
            let table: Arc<SessionTable<usize>> = Arc::new(SessionTable::new());
            let barrier = Arc::new(Barrier::new(THREADS));
            let mut handles = Vec::with_capacity(THREADS);

            for device in 0..THREADS {
                let table = table.clone();
                let barrier = barrier.clone();
                handles.push(thread::spawn(move || {
                    barrier.wait();
                    table
                        .replace_user("u1", format!("u1:d{device}:{round}"), device)
                        .len()
                }));
            }

            let kicked: usize = handles
                .into_iter()
                .map(|handle| handle.join().unwrap())
                .sum();

            assert_eq!(
                table.len(),
                1,
                "round {round}: exactly one session must remain"
            );
            assert_eq!(
                kicked,
                THREADS - 1,
                "round {round}: every AUTH after the first must drop exactly one session"
            );
        }
    }
}
