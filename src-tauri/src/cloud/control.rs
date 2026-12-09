//! Flow control for uploads: speed limit (token bucket), global pause,
//! pause-while-gaming, and per-upload cancellation. Every byte sent by a
//! provider first goes through [`UploadControl::acquire`], so changes apply
//! immediately, even in the middle of a large file.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

// tokio's clock, so refills stay consistent with the limiter's own sleeps.
use tokio::time::Instant;

use anyhow::{Result, bail};

/// Bytes per acquire; also the granularity of pause/cancel reaction.
pub const SLICE: usize = 256 * 1024;
const PAUSE_POLL: Duration = Duration::from_millis(500);

/// Why an upload is currently waiting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hold {
    None,
    /// Paused by the user.
    User,
    /// Paused because a game is being recorded.
    Game,
}

pub struct Bandwidth {
    /// Bytes per second; 0 = unlimited.
    limit: AtomicU64,
    paused: AtomicBool,
    bucket: std::sync::Mutex<(f64, Instant)>,
    /// True while uploads should wait for a game to end.
    gaming: Box<dyn Fn() -> bool + Send + Sync>,
}

impl Bandwidth {
    pub fn new(limit_mbps: f64, gaming: impl Fn() -> bool + Send + Sync + 'static) -> Arc<Self> {
        let b = Arc::new(Self {
            limit: AtomicU64::new(0),
            paused: AtomicBool::new(false),
            bucket: std::sync::Mutex::new((0.0, Instant::now())),
            gaming: Box::new(gaming),
        });
        b.set_limit_mbps(limit_mbps);
        b
    }

    pub fn set_limit_mbps(&self, mbps: f64) {
        let bytes = if mbps > 0.0 { (mbps * 1_000_000.0 / 8.0) as u64 } else { 0 };
        self.limit.store(bytes, Ordering::Relaxed);
    }

    pub fn limit_mbps(&self) -> f64 {
        self.limit.load(Ordering::Relaxed) as f64 * 8.0 / 1_000_000.0
    }

    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::Relaxed);
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::Relaxed)
    }

    pub fn hold(&self) -> Hold {
        if self.is_paused() {
            Hold::User
        } else if (self.gaming)() {
            Hold::Game
        } else {
            Hold::None
        }
    }

    /// How long to wait before `n` bytes may be sent (0 = now, tokens taken).
    fn take(&self, n: usize) -> Duration {
        let limit = self.limit.load(Ordering::Relaxed) as f64;
        if limit <= 0.0 {
            return Duration::ZERO;
        }
        let mut bucket = self.bucket.lock().unwrap();
        let (tokens, last) = &mut *bucket;
        let now = Instant::now();
        // Allow at most ~1 s of burst (but always enough for one slice).
        let capacity = limit.max(n as f64);
        *tokens = (*tokens + now.duration_since(*last).as_secs_f64() * limit).min(capacity);
        *last = now;
        if *tokens >= n as f64 {
            *tokens -= n as f64;
            Duration::ZERO
        } else {
            Duration::from_secs_f64(((n as f64 - *tokens) / limit).max(0.01))
        }
    }
}

/// Control handle for one upload.
#[derive(Clone)]
pub struct UploadControl {
    pub bandwidth: Arc<Bandwidth>,
    pub cancel: Arc<AtomicBool>,
    /// Told when the upload starts/stops waiting on a pause.
    pub on_hold: Arc<dyn Fn(Hold) + Send + Sync>,
}

impl UploadControl {
    pub fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    /// Wait until `n` bytes may be sent: honours pause, game pause, speed
    /// limit and cancellation.
    pub async fn acquire(&self, n: usize) -> Result<()> {
        let mut held = Hold::None;
        loop {
            if self.is_cancelled() {
                bail!(Cancelled);
            }
            let hold = self.bandwidth.hold();
            if hold != held {
                (self.on_hold)(hold);
                held = hold;
            }
            if hold != Hold::None {
                tokio::time::sleep(PAUSE_POLL).await;
                continue;
            }
            let wait = self.bandwidth.take(n);
            if wait.is_zero() {
                return Ok(());
            }
            tokio::time::sleep(wait.min(PAUSE_POLL)).await;
        }
    }
}

impl UploadControl {
    /// Like [`acquire`](Self::acquire), but fails with [`Held`] instead of
    /// waiting while paused, so the caller can close its connection rather
    /// than keep a request open for a whole game.
    pub async fn acquire_or_hold(&self, n: usize) -> Result<()> {
        loop {
            if self.is_cancelled() {
                bail!(Cancelled);
            }
            if self.bandwidth.hold() != Hold::None {
                bail!(Held);
            }
            let wait = self.bandwidth.take(n);
            if wait.is_zero() {
                return Ok(());
            }
            tokio::time::sleep(wait.min(PAUSE_POLL)).await;
        }
    }

    /// Wait, with nothing in flight, until uploads may run again.
    pub async fn wait_while_held(&self) -> Result<()> {
        let mut held = Hold::None;
        loop {
            if self.is_cancelled() {
                bail!(Cancelled);
            }
            let hold = self.bandwidth.hold();
            if hold != held {
                (self.on_hold)(hold);
                held = hold;
            }
            if hold == Hold::None {
                return Ok(());
            }
            tokio::time::sleep(PAUSE_POLL).await;
        }
    }

    /// Paused right now (by the user or a game).
    pub fn is_held(&self) -> bool {
        self.bandwidth.hold() != Hold::None
    }
}

/// Error marker: the transfer stopped for a pause and continues afterwards.
#[derive(Debug)]
pub struct Held;

impl std::fmt::Display for Held {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("transfer paused")
    }
}

impl std::error::Error for Held {}

/// Error marker for a user-cancelled upload.
#[derive(Debug)]
pub struct Cancelled;

impl std::fmt::Display for Cancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("transfer stopped")
    }
}

impl std::error::Error for Cancelled {}

pub fn is_cancelled(err: &anyhow::Error) -> bool {
    err.chain().any(|e| e.is::<Cancelled>())
}

#[cfg(test)]
pub fn test_control() -> UploadControl {
    UploadControl {
        bandwidth: Bandwidth::new(0.0, || false),
        cancel: Arc::new(AtomicBool::new(false)),
        on_hold: Arc::new(|_| {}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn limit_spaces_out_sends() {
        let control = test_control();
        control.bandwidth.set_limit_mbps(8.0); // 1 MB/s
        let start = tokio::time::Instant::now();
        for _ in 0..12 {
            control.acquire(SLICE).await.unwrap(); // 12 × 256 KiB ≈ 3.1 MB
        }
        let elapsed = start.elapsed().as_secs_f64();
        assert!((1.5..4.0).contains(&elapsed), "took {elapsed}s");
    }

    #[tokio::test]
    async fn unlimited_is_immediate_and_cancel_stops() {
        let control = test_control();
        control.acquire(SLICE).await.unwrap();
        control.cancel.store(true, Ordering::Relaxed);
        let err = control.acquire(SLICE).await.unwrap_err();
        assert!(is_cancelled(&err));
    }

    #[tokio::test(start_paused = true)]
    async fn hold_fails_fast_then_waits_without_sending() {
        let control = test_control();
        let holds = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = holds.clone();
        let control = UploadControl { on_hold: Arc::new(move |h| seen.lock().unwrap().push(h)), ..control };
        control.bandwidth.set_paused(true);
        let err = control.acquire_or_hold(SLICE).await.unwrap_err();
        assert!(err.is::<Held>());
        let bw = control.bandwidth.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            bw.set_paused(false);
        });
        control.wait_while_held().await.unwrap();
        control.acquire_or_hold(SLICE).await.unwrap();
        assert_eq!(*holds.lock().unwrap(), [Hold::User, Hold::None]);
    }

    #[tokio::test(start_paused = true)]
    async fn pause_holds_until_resumed() {
        let control = test_control();
        let holds = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = holds.clone();
        let control = UploadControl { on_hold: Arc::new(move |h| seen.lock().unwrap().push(h)), ..control };
        control.bandwidth.set_paused(true);
        let bw = control.bandwidth.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            bw.set_paused(false);
        });
        control.acquire(SLICE).await.unwrap();
        assert_eq!(*holds.lock().unwrap(), [Hold::User, Hold::None]);
    }
}
