use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::sync::{watch, RwLock};

use crate::models::{ChordChartData, LyricsData, SheetMusicData, Track};
use crate::providers::{new_stream_cache, StreamCache};

/// RAII single-flight leader token; releases the inflight slot and wakes all followers on drop
/// (including normal return, early error, panic, or Tokio task cancellation).
pub struct FlightGuard {
    inflight: Arc<StdMutex<HashMap<String, watch::Sender<bool>>>>,
    key: String,
    tx: watch::Sender<bool>,
}

impl Drop for FlightGuard {
    fn drop(&mut self) {
        let mut g = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
        g.remove(&self.key);
        let _ = self.tx.send(true);
    }
}

pub enum FlightSlot {
    Leader(FlightGuard),
    Follower(watch::Receiver<bool>),
}

/// Level-triggered single-flight coalescer backed by a `tokio::sync::watch` channel per active key.
#[derive(Clone, Default)]
pub struct SingleFlight {
    inflight: Arc<StdMutex<HashMap<String, watch::Sender<bool>>>>,
}

impl SingleFlight {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn enter(&self, key: &str) -> FlightSlot {
        let mut g = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = g.get(key) {
            return FlightSlot::Follower(tx.subscribe());
        }
        let (tx, _rx) = watch::channel(false);
        g.insert(key.to_string(), tx.clone());
        FlightSlot::Leader(FlightGuard {
            inflight: Arc::clone(&self.inflight),
            key: key.to_string(),
            tx,
        })
    }

    pub async fn wait_done(mut rx: watch::Receiver<bool>) {
        if *rx.borrow() {
            return;
        }
        let _ = rx.wait_for(|&done| done).await;
    }
}

/// Bounded TTL cache with built-in single-flight coalescing and leader-failure handoff.
pub struct SingleFlightCache<V> {
    entries: RwLock<HashMap<String, (Instant, V)>>,
    flight: SingleFlight,
    ttl: Duration,
    max_entries: usize,
}

impl<V: Clone> SingleFlightCache<V> {
    pub fn new(ttl: Duration, max_entries: usize) -> Self {
        Self {
            entries: RwLock::new(HashMap::with_capacity(max_entries.min(128))),
            flight: SingleFlight::new(),
            ttl,
            max_entries: max_entries.max(1),
        }
    }

    pub async fn get(&self, key: &str) -> Option<V> {
        let guard = self.entries.read().await;
        guard
            .get(key)
            .filter(|(ts, _)| ts.elapsed() < self.ttl)
            .map(|(_, v)| v.clone())
    }

    pub async fn insert(&self, key: String, value: V) {
        let mut guard = self.entries.write().await;
        guard.retain(|_, (ts, _)| ts.elapsed() < self.ttl);
        if !guard.contains_key(&key) {
            while guard.len() >= self.max_entries {
                let Some(oldest) = guard
                    .iter()
                    .min_by_key(|(_, (ts, _))| *ts)
                    .map(|(k, _)| k.clone())
                else {
                    break;
                };
                guard.remove(&oldest);
            }
        }
        guard.insert(key, (Instant::now(), value));
    }

    pub async fn find_fresh<R>(&self, pred: impl Fn(&V) -> Option<R>) -> Option<R> {
        let guard = self.entries.read().await;
        for (ts, v) in guard.values() {
            if ts.elapsed() < self.ttl {
                if let Some(found) = pred(v) {
                    return Some(found);
                }
            }
        }
        None
    }

    pub async fn purge(&self) {
        let mut guard = self.entries.write().await;
        guard.clear();
        guard.shrink_to_fit();
    }

    /// Returns a fresh cached value or coalesces concurrent misses behind one leader.
    /// If the leader fails or cancels without populating the cache, a waiting follower
    /// re-enters single-flight rather than stampeding upstream concurrently.
    pub async fn get_or_try_load<E, F, Fut>(
        &self,
        key: &str,
        wait_timeout: Duration,
        loader: F,
    ) -> Result<V, E>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<V, E>>,
    {
        if let Some(hit) = self.get(key).await {
            return Ok(hit);
        }
        let mut follower_rounds = 0u8;
        loop {
            match self.flight.enter(key) {
                FlightSlot::Leader(_guard) => {
                    if let Some(hit) = self.get(key).await {
                        return Ok(hit);
                    }
                    let res = loader().await;
                    if let Ok(ref val) = res {
                        self.insert(key.to_string(), val.clone()).await;
                    }
                    return res;
                }
                FlightSlot::Follower(rx) => {
                    let _ = tokio::time::timeout(wait_timeout, SingleFlight::wait_done(rx)).await;
                    if let Some(hit) = self.get(key).await {
                        return Ok(hit);
                    }
                    follower_rounds += 1;
                    if follower_rounds >= 2 {
                        let res = loader().await;
                        if let Ok(ref val) = res {
                            self.insert(key.to_string(), val.clone()).await;
                        }
                        return res;
                    }
                }
            }
        }
    }
}

/// All runtime-owned feature caches, replacing process-global `LazyLock` statics.
pub struct RuntimeCaches {
    pub search: SingleFlightCache<Vec<Track>>,
    pub lyrics: SingleFlightCache<LyricsData>,
    pub chords: SingleFlightCache<ChordChartData>,
    pub sheet: SingleFlightCache<SheetMusicData>,
    pub streams: StreamCache,
    pub resolve_flight: SingleFlight,
}

impl Default for RuntimeCaches {
    fn default() -> Self {
        Self::new()
    }
}

impl RuntimeCaches {
    pub fn new() -> Self {
        Self {
            search: SingleFlightCache::new(Duration::from_secs(180), 64),
            lyrics: SingleFlightCache::new(Duration::from_secs(30 * 60), 64),
            chords: SingleFlightCache::new(Duration::from_secs(30 * 60), 64),
            sheet: SingleFlightCache::new(Duration::from_secs(60 * 60 * 24 * 7), 24),
            streams: new_stream_cache(),
            resolve_flight: SingleFlight::new(),
        }
    }

    pub async fn purge_all(&self) {
        self.search.purge().await;
        self.lyrics.purge().await;
        self.chords.purge().await;
        self.sheet.purge().await;
        crate::providers::purge_stream_cache(&self.streams).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn single_flight_coalesces_concurrent_callers() {
        let cache: Arc<SingleFlightCache<String>> = Arc::new(SingleFlightCache::new(Duration::from_secs(60), 8));
        let calls = Arc::new(AtomicUsize::new(0));
        let mut tasks = Vec::new();
        for _ in 0..8 {
            let c = Arc::clone(&cache);
            let n = Arc::clone(&calls);
            tasks.push(tokio::spawn(async move {
                c.get_or_try_load("k1", Duration::from_secs(5), || {
                    let n = Arc::clone(&n);
                    async move {
                        n.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(35)).await;
                        Ok::<String, &'static str>("resolved".into())
                    }
                })
                .await
            }));
        }
        for t in tasks {
            assert_eq!(t.await.unwrap().unwrap(), "resolved");
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn cancelled_leader_releases_slot_and_follower_recovers() {
        let cache: Arc<SingleFlightCache<u32>> = Arc::new(SingleFlightCache::new(Duration::from_secs(60), 8));
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let c1 = Arc::clone(&cache);
        let leader = tokio::spawn(async move {
            let _ = c1
                .get_or_try_load("k-cancel", Duration::from_secs(5), || async {
                    let _ = started_tx.send(());
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    Ok::<u32, &'static str>(1)
                })
                .await;
        });
        let _ = started_rx.await;

        let c2 = Arc::clone(&cache);
        let follower = tokio::spawn(async move {
            c2.get_or_try_load("k-cancel", Duration::from_secs(5), || async {
                Ok::<u32, &'static str>(42)
            })
            .await
        });
        tokio::time::sleep(Duration::from_millis(15)).await;
        leader.abort();
        let _ = leader.await;

        let val = tokio::time::timeout(Duration::from_millis(400), follower)
            .await
            .expect("follower must wake promptly")
            .unwrap()
            .unwrap();
        assert_eq!(val, 42);
    }

    #[tokio::test]
    async fn leader_failure_hands_off_without_thundering_herd() {
        let cache: Arc<SingleFlightCache<u32>> = Arc::new(SingleFlightCache::new(Duration::from_secs(60), 8));
        let attempts = Arc::new(AtomicUsize::new(0));
        let mut tasks = Vec::new();
        for _ in 0..4 {
            let c = Arc::clone(&cache);
            let a = Arc::clone(&attempts);
            tasks.push(tokio::spawn(async move {
                c.get_or_try_load("k-fail", Duration::from_secs(5), || {
                    let a = Arc::clone(&a);
                    async move {
                        let idx = a.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(25)).await;
                        if idx == 0 {
                            Err("first leader failed")
                        } else {
                            Ok(99u32)
                        }
                    }
                })
                .await
            }));
        }
        let mut ok_count = 0;
        for t in tasks {
            if let Ok(99) = t.await.unwrap() {
                ok_count += 1;
            }
        }
        // 1 leader fails, 1 follower takes over and populates cache for the remaining followers.
        assert_eq!(ok_count, 3);
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn bounded_eviction_and_ttl_and_purge() {
        let cache: SingleFlightCache<u32> = SingleFlightCache::new(Duration::from_millis(80), 2);
        cache.insert("a".into(), 1).await;
        tokio::time::sleep(Duration::from_millis(5)).await;
        cache.insert("b".into(), 2).await;
        tokio::time::sleep(Duration::from_millis(5)).await;
        cache.insert("c".into(), 3).await;
        assert_eq!(cache.get("a").await, None);
        assert_eq!(cache.get("b").await, Some(2));
        assert_eq!(cache.get("c").await, Some(3));
        cache.purge().await;
        assert_eq!(cache.get("b").await, None);

        cache.insert("ttl".into(), 7).await;
        assert_eq!(cache.get("ttl").await, Some(7));
        tokio::time::sleep(Duration::from_millis(95)).await;
        assert_eq!(cache.get("ttl").await, None);
    }
}
