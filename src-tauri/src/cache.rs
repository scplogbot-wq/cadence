use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::sync::{watch, RwLock};

use crate::models::{ChordChartData, LyricsData, SheetMusicData, Track};
use crate::providers::{new_stream_cache, StreamCache};

pub struct FlightGuard {
    inflight: Arc<StdMutex<HashMap<String, watch::Sender<bool>>>>,
    key: String,
    tx: watch::Sender<bool>,
}
impl Drop for FlightGuard {
    fn drop(&mut self) {
        self.inflight.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.key);
        let _ = self.tx.send(true);
    }
}

pub enum FlightSlot { Leader(FlightGuard), Follower(watch::Receiver<bool>) }

#[derive(Clone, Default)]
pub struct SingleFlight { inflight: Arc<StdMutex<HashMap<String, watch::Sender<bool>>>> }
impl SingleFlight {
    pub fn new() -> Self { Self::default() }
    pub fn enter(&self, key: &str) -> FlightSlot {
        let mut g = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = g.get(key) { return FlightSlot::Follower(tx.subscribe()); }
        let (tx, _rx) = watch::channel(false);
        g.insert(key.to_string(), tx.clone());
        FlightSlot::Leader(FlightGuard { inflight: Arc::clone(&self.inflight), key: key.to_string(), tx })
    }
    pub async fn wait_done(mut rx: watch::Receiver<bool>) {
        if !*rx.borrow() { let _ = rx.wait_for(|&done| done).await; }
    }
}

pub struct SingleFlightCache<V> {
    entries: RwLock<HashMap<String, (Instant, Arc<V>)>>,
    flight: SingleFlight,
    ttl: Duration,
    max_entries: usize,
}
impl<V: Clone> SingleFlightCache<V> {
    pub fn new(ttl: Duration, max_entries: usize) -> Self {
        Self { entries: RwLock::new(HashMap::with_capacity(max_entries.min(128))), flight: SingleFlight::new(), ttl, max_entries: max_entries.max(1) }
    }
    pub async fn get(&self, key: &str) -> Option<V> {
        let hit = self.entries.read().await.get(key).filter(|(ts, _)| ts.elapsed() < self.ttl).map(|(_, v)| Arc::clone(v));
        hit.map(|v| (*v).clone())
    }
    pub async fn insert(&self, key: String, value: V) {
        let mut g = self.entries.write().await;
        g.retain(|_, (ts, _)| ts.elapsed() < self.ttl);
        if !g.contains_key(&key) {
            while g.len() >= self.max_entries {
                let Some(oldest) = g.iter().min_by_key(|(_, (ts, _))| *ts).map(|(k, _)| k.clone()) else { break; };
                g.remove(&oldest);
            }
        }
        g.insert(key, (Instant::now(), Arc::new(value)));
    }
    pub async fn find_fresh<R>(&self, pred: impl Fn(&V) -> Option<R>) -> Option<R> {
        for (ts, v) in self.entries.read().await.values() {
            if ts.elapsed() < self.ttl { if let Some(found) = pred(v) { return Some(found); } }
        }
        None
    }
    pub async fn purge(&self) { let mut g = self.entries.write().await; g.clear(); g.shrink_to_fit(); }
    pub async fn get_or_try_load<E, F, Fut>(&self, key: &str, wait_timeout: Duration, loader: F) -> Result<V, E>
    where F: FnOnce() -> Fut, Fut: std::future::Future<Output = Result<V, E>> {
        if let Some(hit) = self.get(key).await { return Ok(hit); }
        loop {
            match self.flight.enter(key) {
                FlightSlot::Leader(_guard) => {
                    if let Some(hit) = self.get(key).await { return Ok(hit); }
                    let res = loader().await;
                    if let Ok(ref val) = res { self.insert(key.to_string(), val.clone()).await; }
                    return res;
                }
                FlightSlot::Follower(rx) => {
                    let _ = tokio::time::timeout(wait_timeout, SingleFlight::wait_done(rx)).await;
                    if let Some(hit) = self.get(key).await { return Ok(hit); }
                }
            }
        }
    }
}

pub struct RuntimeCaches {
    pub search: SingleFlightCache<Vec<Track>>,
    pub lyrics: SingleFlightCache<LyricsData>,
    pub chords: SingleFlightCache<ChordChartData>,
    pub sheet: SingleFlightCache<SheetMusicData>,
    pub streams: StreamCache,
    pub resolve_flight: SingleFlight,
}
impl Default for RuntimeCaches { fn default() -> Self { Self::new() } }
impl RuntimeCaches {
    pub fn new() -> Self {
        Self {
            search: SingleFlightCache::new(Duration::from_secs(180), 64),
            lyrics: SingleFlightCache::new(Duration::from_secs(1800), 64),
            chords: SingleFlightCache::new(Duration::from_secs(1800), 64),
            sheet: SingleFlightCache::new(Duration::from_secs(86400 * 7), 8),
            streams: new_stream_cache(), resolve_flight: SingleFlight::new(),
        }
    }
    pub async fn purge_all(&self) {
        self.search.purge().await; self.lyrics.purge().await; self.chords.purge().await; self.sheet.purge().await;
        crate::providers::purge_stream_cache(&self.streams).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    #[tokio::test]
    async fn single_flight_coalesce_cancel_handoff_and_ttl() {
        let cache = Arc::new(SingleFlightCache::<u32>::new(Duration::from_secs(60), 8));
        let calls = Arc::new(AtomicUsize::new(0));
        let tasks: Vec<_> = (0..6).map(|_| {
            let (c, n) = (Arc::clone(&cache), Arc::clone(&calls));
            tokio::spawn(async move {
                c.get_or_try_load("k1", Duration::from_secs(5), || async move {
                    n.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    Ok::<u32, &'static str>(7)
                }).await
            })
        }).collect();
        for t in tasks { assert_eq!(t.await.unwrap().unwrap(), 7); }
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let (tx, rx) = tokio::sync::oneshot::channel();
        let c1 = Arc::clone(&cache);
        let leader = tokio::spawn(async move {
            let _ = c1.get_or_try_load("kc", Duration::from_secs(5), || async { let _ = tx.send(()); tokio::time::sleep(Duration::from_secs(10)).await; Ok::<u32, &str>(1) }).await;
        });
        let _ = rx.await;
        let c2 = Arc::clone(&cache);
        let follower = tokio::spawn(async move { c2.get_or_try_load("kc", Duration::from_secs(5), || async { Ok::<u32, &str>(42) }).await });
        tokio::time::sleep(Duration::from_millis(10)).await;
        leader.abort(); let _ = leader.await;
        assert_eq!(tokio::time::timeout(Duration::from_millis(400), follower).await.unwrap().unwrap().unwrap(), 42);

        let attempts = Arc::new(AtomicUsize::new(0));
        let hs: Vec<_> = (0..4).map(|_| {
            let (c, a) = (Arc::clone(&cache), Arc::clone(&attempts));
            tokio::spawn(async move {
                c.get_or_try_load("kf", Duration::from_secs(5), || async move {
                    let i = a.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    if i == 0 { Err("fail") } else { Ok(99u32) }
                }).await
            })
        }).collect();
        let mut oks = 0;
        for t in hs { if let Ok(99) = t.await.unwrap() { oks += 1; } }
        assert_eq!((oks, attempts.load(Ordering::SeqCst)), (3, 2));

        let c_ev = SingleFlightCache::<u32>::new(Duration::from_millis(70), 2);
        c_ev.insert("a".into(), 1).await; tokio::time::sleep(Duration::from_millis(5)).await;
        c_ev.insert("b".into(), 2).await; tokio::time::sleep(Duration::from_millis(5)).await;
        c_ev.insert("c".into(), 3).await;
        assert_eq!((c_ev.get("a").await, c_ev.get("b").await, c_ev.get("c").await), (None, Some(2), Some(3)));
        c_ev.purge().await; assert_eq!(c_ev.get("b").await, None);
        c_ev.insert("t".into(), 5).await; tokio::time::sleep(Duration::from_millis(85)).await;
        assert_eq!(c_ev.get("t").await, None);
    }
}
