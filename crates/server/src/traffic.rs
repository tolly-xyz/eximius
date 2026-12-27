//! Chromium writes a single NetLog without tab IDs. Join those events with
//! webRequest claims from the extension on one worker, in either arrival order.
mod frames;
use crate::{
    bridge::Writer,
    capture::{Data, Entry, Store},
};
use anyhow::Result;
use axum::{body::Body, response::Response};
use base64::{Engine, prelude::BASE64_STANDARD};
use frames::{Http2, Message, Reader};
use rustix::fs::{Mode, OFlags, fcntl_setfl, open};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, BufReader},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering::SeqCst},
    },
    time::{Duration, Instant},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};

const LIMIT: usize = 32 * 1024 * 1024;

#[derive(Clone, Default)]
pub struct Push {
    pub path: String,
    mark: Arc<AtomicU64>,
    active: Arc<AtomicBool>,
    wake: Arc<tokio::sync::Notify>,
}

impl Push {
    /// NetLog buffers events. Send a numbered marker and enough subsequent
    /// chunks for Chromium to flush it. Only run when a client needs progress.
    pub fn response(&self) -> Response {
        let push = self.clone();
        let stream = async_stream::stream! {
            loop {
                while !push.active.load(SeqCst) { push.wake.notified().await }
                let id = push.mark.fetch_add(1, SeqCst) + 1;
                yield Ok::<_,std::io::Error>(format!("{id}\n"));
                for _ in 0..5 {
                    tokio::time::sleep(Duration::from_millis(1)).await;
                    yield Ok("\n".into());
                }
                tokio::time::sleep(Duration::from_millis(45)).await;
            }
        };
        Response::builder()
            .header("content-type", "application/octet-stream")
            .header("cache-control", "no-store")
            .header("x-content-type-options", "nosniff")
            .body(Body::from_stream(stream))
            .unwrap()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
enum Event {
    UrlRequestStartJob,
    HttpTransactionReadResponseHeaders,
    UrlRequestDelegateResponseStarted,
    UrlRequestJobFilteredBytesRead,
    Cancelled,
    RequestAlive,
    Http2SessionInitialized,
    Http2SessionSendHeaders,
    Http2Session,
    SocketAlive,
    SocketBytesSent,
    SocketBytesReceived,
    SslSocketBytesSent,
    SslSocketBytesReceived,
    #[serde(other)]
    Ignored,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Order {
    Sync(u64),
    Mode {
        recording: bool,
        following: bool,
    },
    Want {
        id: u64,
        targets: HashMap<u32, u64>,
    },
    End {
        id: u32,
        status: u16,
        reason: Option<String>,
    },
    Lost {
        target: u32,
        r#type: String,
        url: String,
        reason: String,
    },
    Claim(Claim),
}

#[derive(Deserialize)]
pub struct Claim {
    id: u64,
    url: String,
    method: String,
    status: i64,
    headers: Vec<(String, String)>,
    #[serde(default)]
    cached: bool,
    r#type: String,
    #[serde(default)]
    mime: String,
    targets: HashMap<u32, u64>,
}

#[derive(Deserialize)]
struct Source {
    id: i64,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Params {
    url: String,
    method: String,
    headers: Vec<String>,
    source_dependency: Option<Source>,
    stream_id: Option<u32>,
    net_error: Option<i64>,
    bytes: Option<String>,
}

#[derive(Deserialize)]
struct LogEvent {
    #[serde(default)]
    r#type: u64,
    #[serde(default)]
    phase: u64,
    source: Source,
    #[serde(default)]
    params: Params,
}

enum Input {
    Order(Order, OwnedSemaphorePermit),
    Event(Event, LogEvent),
    Ended,
    Overloaded,
}

// A single page load can send hundreds of claims while NetLog drains.
// Bound both the number of messages and their combined native wire size.
const ORDER_CAPACITY: usize = 4096;
const ORDER_BYTES: u32 = 32 * 1024 * 1024;

pub struct Traffic {
    pub push: Push,
    orders: Option<mpsc::Sender<Input>>,
    budget: Arc<Semaphore>,
}

impl Traffic {
    pub fn start(dir: &Path, out: Writer, captures: Store) -> Result<Self> {
        let pipe = dir.join("traffic-log");
        if dir.join("traffic/log").try_exists()? {
            fs::rename(dir.join("traffic/log"), &pipe)?;
            let _ = fs::remove_dir(dir.join("traffic"));
        }
        // The launcher keeps the FIFO open until startup. On a host restart
        // there may be no writer left, so don't block in open or mask EOF.
        let file = File::from(open(
            pipe,
            OFlags::RDONLY | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )?);
        fcntl_setfl(&file, OFlags::empty())?;
        let (tx, mut rx) = mpsc::channel(32);
        let push = Push {
            path: format!("/{}", zatypota_common::random()?),
            ..Default::default()
        };
        let mut log = Log::new(out, push.clone(), captures);
        std::thread::spawn(move || {
            while let Some(input) = rx.blocking_recv() {
                match input {
                    Input::Order(o, _bytes) => log.order(o),
                    Input::Event(name, e) => log.event(name, &e),
                    Input::Ended => log.ended(),
                    Input::Overloaded => {
                        log.overloaded();
                        return;
                    }
                }
                log.wake();
            }
        });
        let events = tx.clone();
        let names = dir.join("traffic-names.json");
        std::thread::spawn(move || {
            if let Err(e) = read(file, &names, &events) {
                eprintln!("NetLog ended: {e}")
            }
            let _ = events.blocking_send(Input::Ended);
        });
        Ok(Self::with_inbox(push, tx))
    }

    fn with_inbox(push: Push, tx: mpsc::Sender<Input>) -> Self {
        // Only this relay waits behind NetLog events. Keep native orders in
        // FIFO order, including the syncs that acknowledge earlier claims.
        let (orders, mut inbox) = mpsc::channel(ORDER_CAPACITY + 1);
        tokio::spawn(async move {
            while let Some(input) = inbox.recv().await {
                if tx.send(input).await.is_err() {
                    return;
                }
            }
        });
        Self {
            push,
            orders: Some(orders),
            budget: Arc::new(Semaphore::new(ORDER_BYTES as usize)),
        }
    }

    pub fn order(&mut self, order: Order, bytes: u32) {
        let Some(tx) = &self.orders else { return };
        // We are the sole producer. Reserve the final slot to signal overload
        // in order, without confusing a normal native disconnect with failure.
        // Skipping a claim could attach a later response to the wrong tab.
        if tx.capacity() > 1
            && let Ok(permit) = self.budget.clone().try_acquire_many_owned(bytes)
        {
            if tx.try_send(Input::Order(order, permit)).is_err() {
                self.orders = None;
            }
        } else {
            let _ = tx.try_send(Input::Overloaded);
            self.orders = None;
        }
    }
}

fn event_names(raw: &str) -> Result<HashMap<u64, Event>> {
    #[derive(serde::Deserialize)]
    struct Constants {
        #[serde(rename = "logEventTypes")]
        types: HashMap<Event, u64>,
    }
    // Read just the constants object. The events array can start on either line.
    let header = Constants::deserialize(&mut serde_json::Deserializer::from_str(raw))?;
    Ok(header
        .types
        .into_iter()
        .filter(|(name, _)| *name != Event::Ignored)
        .map(|(name, id)| (id, name))
        .collect())
}

fn parse_event(raw: &str, names: &HashMap<u64, Event>) -> Option<Input> {
    // Chromium normally writes the numeric event type last. Skip irrelevant
    // events before allocating their params. Fall back for reordered fields.
    if let Some((_, tail)) = raw.rsplit_once("\"type\":")
        && let Ok(id) = tail.strip_suffix('}')?.trim().parse::<u64>()
        && !names.contains_key(&id)
    {
        return None;
    }
    let e: LogEvent = serde_json::from_str(raw).ok()?;
    let name = names.get(&e.r#type)?;
    Some(Input::Event(*name, e))
}

fn read(file: File, path: &Path, tx: &mpsc::Sender<Input>) -> Result<()> {
    let mut names: HashMap<u64, Event> = fs::read(path)
        .ok()
        .and_then(|v| serde_json::from_slice(&v).ok())
        .unwrap_or_default();
    names.retain(|_, event| *event != Event::Ignored);
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        let raw = line.trim().trim_end_matches(',').trim_end();
        if let Some(constants) = raw.strip_prefix("{\"constants\":") {
            names = event_names(constants)?;
            zatypota_common::atomic(path, serde_json::to_vec(&names)?)?;
            continue;
        }
        if raw.len() <= 8 * 1024 * 1024
            && let Some(event) = parse_event(raw, &names)
            && tx.blocking_send(event).is_err()
        {
            // Never leave Chromium blocked on a full FIFO after capture fails.
            std::io::copy(&mut reader, &mut std::io::sink())?;
            break;
        }
    }
    Ok(())
}

#[derive(Serialize)]
struct Synced {
    synced: u64,
    line: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    problem: Option<&'static str>,
}

// Only lifetime notifications about persistent connections go back to Chrome.
#[derive(Serialize)]
struct Closed {
    of: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    lost: Option<&'static str>,
}

struct Sink {
    port: Writer,
    captures: Store,
}

impl Claim {
    fn lasting(&self) -> bool {
        matches!(self.r#type.as_str(), "websocket" | "eventsource")
    }

    fn filter(&mut self, captures: &Store) {
        self.targets
            .retain(|id, _| captures.matches(*id, &self.r#type, &self.url));
    }

    fn after(&self) -> u64 {
        if self.lasting() {
            0
        } else {
            self.targets.values().copied().min().unwrap_or_default()
        }
    }

    fn entry(&self) -> Entry {
        let mut entry = Entry {
            r#type: self.r#type.clone(),
            url: self.url.clone(),
            ..Default::default()
        };
        if !self.lasting() {
            entry.method = Some(self.method.clone());
            entry.status = Some(self.status);
            entry.mime = Some(self.mime.clone());
        }
        entry
    }

    fn close(&self, out: &Sink, lost: Option<&'static str>) {
        if let Some(why) = lost {
            let mut entry = self.entry();
            entry.missing = Some(if self.lasting() {
                format!("messages of this connection can't be recorded: {why}")
            } else {
                why.into()
            });
            out.captures.publish(self.targets.keys(), entry);
        }
        if self.lasting() {
            send(&out.port, Closed { of: self.id, lost });
        }
    }
}

fn send(out: &Writer, traffic: impl Serialize) {
    #[derive(Serialize)]
    struct Envelope<T> {
        traffic: T,
    }

    let bytes = serde_json::to_vec(&Envelope { traffic }).expect("serializable traffic message");
    if bytes.len() <= 1024 * 1024 {
        let _ = out.blocking_send(bytes);
    }
}

#[derive(Default)]
struct Job {
    url: String,
    method: String,
    began: u64,
    started: u64,
    status: u64,
    headers: Vec<(String, String)>,
    ended: Option<Instant>,
    cancelled: bool,
    too_big: bool,
    claim: Option<Claim>,
    data: Vec<u8>,
    sse: bool,
    ws: bool,
    early: Vec<Message>,
    early_size: usize,
    readers: [Reader; 2],
    lost: Option<&'static str>,
}

impl Job {
    fn header(&self, k: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(k))
            .map(|(_, v)| v.as_str())
    }

    fn score(&self, claim: &Claim, settle: bool) -> Option<usize> {
        if self.started == 0
            || self.claim.is_some()
            || self.began <= claim.after()
            || self.url != without_hash(&claim.url)
            || self.method != claim.method
        {
            return None;
        }
        let found = claim
            .headers
            .iter()
            .filter(|(key, value)| {
                self.headers
                    .iter()
                    .any(|(name, actual)| name.eq_ignore_ascii_case(key) && actual == value.trim())
            })
            .count();
        let exact = if claim.cached {
            matches!(self.status, 0 | 304)
        } else {
            u64::try_from(claim.status) == Ok(self.status) && found == claim.headers.len()
        };
        (settle || exact).then_some(found)
    }

    fn message(&mut self, out: &Sink, m: Message) {
        if let Some(claim) = &self.claim {
            if !claim.targets.is_empty() {
                let mut entry = claim.entry();
                entry.direction = Some(if m.sent { "sent" } else { "received" });
                entry.event = m.event;
                entry.data = Some(if m.text {
                    Data::decode(m.data, "", None)
                } else {
                    Data::Binary(m.data)
                });
                out.captures.publish(claim.targets.keys(), entry);
            }
        } else if self.early_size + m.data.len() + 64 <= LIMIT {
            self.early_size += m.data.len() + 64;
            self.early.push(m)
        }
    }

    fn bytes(&mut self, out: &Sink, bytes: &[u8]) {
        if self.too_big || self.ws {
            return;
        }
        if self.data.len() + bytes.len() > LIMIT {
            self.data = vec![];
            self.too_big = true;
            return;
        }
        self.data.extend_from_slice(bytes);
        if self.sse {
            for msg in frames::events(&mut self.data) {
                self.message(out, msg)
            }
        }
    }

    fn socket(&mut self, out: &Sink, sent: bool, bytes: &[u8]) {
        if self.lost.is_some() {
            return;
        }
        match self.readers[sent as usize].feed(sent, bytes) {
            Ok(messages) => {
                for m in messages {
                    self.message(out, m)
                }
            }
            Err(_) => {
                self.lost = Some("could not decode WebSocket frames");
                self.ended = Some(Instant::now());
            }
        }
        if self.readers.iter().all(|r| r.closed) {
            self.ended = Some(Instant::now())
        }
    }

    fn finish(self, out: &Sink) {
        let Some(mut claim) = self.claim else { return };
        if claim.lasting() || self.lost.is_some() {
            claim.close(out, self.lost);
        } else if !self.cancelled {
            claim.targets.retain(|_, after| self.began > *after);
            if claim.targets.is_empty() {
                return;
            }
            let mut entry = claim.entry();
            if self.too_big {
                entry.missing = Some("the body was too big to keep".into());
            } else {
                let charset = claim
                    .headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
                    .and_then(|(_, v)| {
                        v.split(';').skip(1).find_map(|p| {
                            let (k, v) = p.split_once('=')?;
                            k.trim()
                                .eq_ignore_ascii_case("charset")
                                .then(|| v.trim().trim_matches('"'))
                        })
                    });
                entry.data = Some(Data::decode(self.data, &claim.mime, charset));
            }
            out.captures.publish(claim.targets.keys(), entry);
        }
    }
}

fn without_hash(url: &str) -> &str {
    url.split_once('#').map_or(url, |(base, _)| base)
}

#[derive(Default)]
struct Socket {
    secure: bool,
    head: Vec<u8>,
    accept: Option<String>,
    request: Option<i64>,
    early: [Vec<u8>; 2],
    h2: Option<Http2>,
}

struct Log {
    push: Push,
    out: Sink,
    line: u64,
    ended: bool,
    recording: bool,
    following: bool,
    jobs: HashMap<i64, Job>,
    claims: Vec<(u64, Claim)>,
    syncs: Vec<(u64, u64)>,
    sockets: HashMap<i64, Socket>,
    sessions: HashMap<i64, i64>,
}

impl Log {
    fn new(out: Writer, push: Push, captures: Store) -> Self {
        Self {
            push,
            out: Sink {
                port: out,
                captures,
            },
            line: 0,
            ended: false,
            recording: false,
            following: false,
            jobs: HashMap::new(),
            claims: vec![],
            syncs: vec![],
            sockets: HashMap::new(),
            sessions: HashMap::new(),
        }
    }

    fn wake(&self) {
        let needed = !self.syncs.is_empty()
            || self.following
                && (!self.claims.is_empty()
                    || self
                        .jobs
                        .values()
                        .any(|j| j.claim.as_ref().is_some_and(|c| !c.targets.is_empty())));
        if !self.push.active.swap(needed, SeqCst) && needed {
            self.push.wake.notify_one()
        }
    }

    fn failed_sync(&self, id: u64) {
        send(
            &self.out.port,
            Synced {
                synced: id,
                line: self.line,
                problem: Some(
                    "the browser stopped writing its traffic log. Run `zaty open --network --restart` to resume recording",
                ),
            },
        );
    }

    fn overloaded(&mut self) {
        const REASON: &str =
            "network capture overloaded. Run `zaty open --network --restart` to resume recording";
        self.push.active.store(false, SeqCst);
        self.out.captures.end_all(503, REASON);
        send(&self.out.port, serde_json::json!({"failed": REASON}));
    }

    fn ended(&mut self) {
        self.ended = true;
        self.following = false;
        for (_, id) in std::mem::take(&mut self.syncs) {
            self.failed_sync(id);
        }
        self.jobs.clear();
        self.claims.clear();
        self.sockets.clear();
        self.sessions.clear();
    }

    fn order(&mut self, order: Order) {
        let next = self.push.mark.load(SeqCst) + 1;
        match order {
            Order::End { id, status, reason } => self.out.captures.end(
                id,
                status,
                reason.unwrap_or_else(|| "recording ended".into()),
            ),
            Order::Sync(id) if self.ended => self.failed_sync(id),
            _ if self.ended => (),
            Order::Sync(id) => self.syncs.push((next, id)),
            Order::Mode {
                recording,
                following,
            } => {
                self.recording = recording;
                self.following = following;
                if !recording {
                    self.jobs.retain(|_, job| {
                        job.started == 0
                            || job.claim.is_some()
                            || job.ws
                            || job.sse
                            || job.url.ends_with(&self.push.path)
                    })
                }
            }
            Order::Lost {
                target,
                r#type,
                url,
                reason,
            } => {
                if !self.out.captures.matches(target, &r#type, &url) {
                    return;
                }
                self.out.captures.publish(
                    [&target],
                    Entry {
                        r#type,
                        url,
                        missing: Some(format!(
                            "messages of this connection can't be recorded: {reason}"
                        )),
                        ..Default::default()
                    },
                );
            }
            Order::Want { id, targets } => {
                if let Some(claim) = self
                    .jobs
                    .values_mut()
                    .filter_map(|j| j.claim.as_mut())
                    .chain(self.claims.iter_mut().map(|(_, c)| c))
                    .find(|c| c.id == id)
                {
                    claim.targets = targets;
                    claim.filter(&self.out.captures);
                }
            }
            Order::Claim(mut claim) => {
                claim.filter(&self.out.captures);
                self.claims.push((next, claim));
                self.settle(0);
            }
        }
    }

    fn settle(&mut self, mark: u64) {
        let mut pending = vec![];
        for (deadline, claim) in self.claims.drain(..) {
            let best = self
                .jobs
                .iter()
                .filter_map(|(id, j)| {
                    Some((
                        j.score(&claim, mark >= deadline)?,
                        std::cmp::Reverse(j.started),
                        *id,
                    ))
                })
                .max();
            if let Some((_, _, id)) = best {
                let j = self.jobs.get_mut(&id).unwrap();
                // Consume even an unobserved match. Otherwise an identical
                // request in the next tab can pick up this response.
                if !claim.lasting() && claim.targets.is_empty() {
                    self.jobs.remove(&id);
                    continue;
                }
                j.claim = Some(claim);
                for msg in std::mem::take(&mut j.early) {
                    j.message(&self.out, msg)
                }
                if j.ended.is_some() {
                    self.jobs.remove(&id).unwrap().finish(&self.out)
                }
            } else if mark >= deadline {
                claim.close(&self.out, Some("the browser's log doesn't have the body"));
            } else {
                pending.push((deadline, claim))
            }
        }
        self.claims = pending;
        self.syncs.retain(|&(need, id)| {
            if need > mark {
                return true;
            }
            send(
                &self.out.port,
                Synced {
                    synced: id,
                    line: self.line,
                    problem: None,
                },
            );
            false
        });
    }

    fn end(&mut self, id: i64) {
        if let Some(job) = self.jobs.get_mut(&id) {
            job.ended = Some(Instant::now());
            if job.claim.is_some() || job.started == 0 {
                self.jobs.remove(&id).unwrap().finish(&self.out)
            }
        }
    }

    fn event(&mut self, name: Event, event: &LogEvent) {
        self.line += 1;
        let id = event.source.id;
        let params = &event.params;
        let phase = event.phase;
        let dependency = params.source_dependency.as_ref().map(|source| source.id);
        match name {
            Event::UrlRequestStartJob if phase == 1 => {
                self.jobs
                    .retain(|_, j| j.ended.is_none_or(|t| t.elapsed() < Duration::from_secs(5)));
                let j = self.jobs.entry(id).or_insert_with(|| Job {
                    began: self.line,
                    ..Default::default()
                });
                j.url = without_hash(&params.url).into();
                j.method.clone_from(&params.method);
                j.status = 0;
                j.headers.clear();
            }
            Event::HttpTransactionReadResponseHeaders => {
                let Some(j) = self.jobs.get_mut(&id) else {
                    return;
                };
                let lines = &params.headers;
                j.status = lines
                    .first()
                    .and_then(|s| s.split_whitespace().nth(1)?.parse().ok())
                    .unwrap_or(0);
                j.headers = lines
                    .iter()
                    .skip(1)
                    .filter_map(|s| s.split_once(':'))
                    .map(|(k, v)| (k.into(), v.trim().into()))
                    .collect();
            }
            Event::UrlRequestDelegateResponseStarted if phase == 1 => {
                let Some(j) = self.jobs.get_mut(&id) else {
                    return;
                };
                if j.started != 0 {
                    return;
                }
                j.started = self.line;
                j.sse = j
                    .header("content-type")
                    .is_some_and(|s| s.to_ascii_lowercase().starts_with("text/event-stream"));
                j.ws = matches!(j.status, 101 | 200)
                    && (j.url.starts_with("ws:") || j.url.starts_with("wss:"));
                if j.ws {
                    let accept = j.header("sec-websocket-accept");
                    if let Some(socket) = self
                        .sockets
                        .values_mut()
                        .find(|s| accept.is_some() && s.accept.as_deref() == accept)
                    {
                        socket.request = Some(id);
                        for sent in [false, true] {
                            j.socket(
                                &self.out,
                                sent,
                                &std::mem::take(&mut socket.early[sent as usize]),
                            );
                        }
                    } else if !self.sockets.values().any(|s| {
                        s.h2.as_ref()
                            .is_some_and(|h| h.streams.values().any(|request| *request == id))
                    }) {
                        j.lost = Some("zaty can't find its data in the browser's log");
                        j.ended = Some(Instant::now());
                    }
                } else if !j.sse && !self.recording && !j.url.ends_with(&self.push.path) {
                    self.jobs.remove(&id);
                    return;
                }
                self.settle(0);
            }
            Event::UrlRequestJobFilteredBytesRead => {
                let Some(j) = self.jobs.get_mut(&id) else {
                    return;
                };
                let Some(bytes) = decode(params) else { return };
                if j.url.starts_with("http://127.0.0.1:") && j.url.ends_with(&self.push.path) {
                    if let Some(mark) = String::from_utf8_lossy(&bytes)
                        .lines()
                        .filter_map(|s| s.parse().ok())
                        .max()
                    {
                        self.settle(mark)
                    }
                } else {
                    j.bytes(&self.out, &bytes);
                    if j.claim.is_none() {
                        self.trim()
                    }
                }
            }
            Event::Cancelled => {
                if let Some(j) = self.jobs.get_mut(&id) {
                    j.cancelled = true
                }
            }
            Event::RequestAlive if phase == 2 => {
                if let Some(j) = self.jobs.get_mut(&id) {
                    if j.ws {
                        return;
                    }
                    j.cancelled |= params.net_error.is_some();
                }
                self.end(id);
            }
            Event::Http2SessionInitialized => {
                if let Some(socket) = dependency {
                    self.sessions.insert(id, socket);
                    self.sockets.insert(
                        socket,
                        Socket {
                            secure: true,
                            h2: Some(Http2::default()),
                            ..Default::default()
                        },
                    );
                }
            }
            Event::Http2SessionSendHeaders
                if params.headers.iter().any(|h| h == ":protocol: websocket") =>
            {
                if let (Some(stream), Some(request), Some(h2)) = (
                    params.stream_id,
                    dependency,
                    self.sessions
                        .get(&id)
                        .and_then(|i| self.sockets.get_mut(i))
                        .and_then(|s| s.h2.as_mut()),
                ) {
                    h2.streams.insert(stream, request);
                }
            }
            Event::Http2Session if phase == 2 => {
                if let Some(socket) = self.sessions.remove(&id) {
                    self.close(socket)
                }
            }
            Event::SocketAlive if phase == 2 => self.close(id),
            Event::SocketBytesSent
            | Event::SocketBytesReceived
            | Event::SslSocketBytesSent
            | Event::SslSocketBytesReceived => {
                if !self.sockets.contains_key(&id)
                    && !params
                        .bytes
                        .as_deref()
                        .is_some_and(|s| s.starts_with("SFRUUC8xLjEgMTAx"))
                {
                    return;
                }
                if let Some(bytes) = decode(params) {
                    self.socket(
                        id,
                        matches!(
                            name,
                            Event::SslSocketBytesReceived | Event::SslSocketBytesSent
                        ),
                        matches!(name, Event::SslSocketBytesSent | Event::SocketBytesSent),
                        &bytes,
                    );
                }
            }
            _ => {}
        }
    }

    fn trim(&mut self) {
        let mut size: usize = self
            .jobs
            .values()
            .filter(|j| j.claim.is_none())
            .map(|j| j.data.len())
            .sum();
        while size > 2 * LIMIT {
            let Some(j) = self
                .jobs
                .values_mut()
                .filter(|j| j.claim.is_none() && !j.data.is_empty())
                .min_by_key(|j| j.began)
            else {
                break;
            };
            size -= j.data.len();
            j.data = vec![];
            j.too_big = true;
        }
    }

    fn close(&mut self, id: i64) {
        if let Some(s) = self.sockets.remove(&id) {
            if let Some(request) = s.request {
                self.end(request)
            }
            if let Some(h) = s.h2 {
                self.sessions.retain(|_, socket| *socket != id);
                for request in h.streams.into_values() {
                    self.end(request)
                }
            }
        }
    }

    fn socket(&mut self, id: i64, secure: bool, sent: bool, bytes: &[u8]) {
        let socket = self.sockets.entry(id).or_insert_with(|| Socket {
            secure,
            ..Default::default()
        });
        if socket.secure != secure {
            return;
        }
        if let Some(h) = &mut socket.h2 {
            let Ok(frames) = h.feed(sent, bytes) else {
                self.close(id);
                return;
            };
            for frame in frames {
                if let Some(j) = self.jobs.get_mut(&frame.id) {
                    j.socket(&self.out, sent, &frame.bytes)
                }
                if frame.end {
                    self.end(frame.id)
                }
            }
            return;
        }
        let rest;
        let mut bytes = bytes;
        if socket.accept.is_none() {
            if sent {
                return;
            }
            socket.head.extend_from_slice(bytes);
            let Some(end) = socket.head.windows(4).position(|s| s == b"\r\n\r\n") else {
                if socket.head.len() > 256 * 1024 {
                    self.sockets.remove(&id);
                }
                return;
            };
            socket.accept = String::from_utf8_lossy(&socket.head[..end])
                .lines()
                .filter_map(|s| s.split_once(':'))
                .find(|(k, _)| k.eq_ignore_ascii_case("sec-websocket-accept"))
                .map(|(_, v)| v.trim().into());
            rest = socket.head.split_off(end + 4);
            socket.head = vec![];
            bytes = &rest;
        }
        if let Some(request) = socket.request {
            if let Some(j) = self.jobs.get_mut(&request) {
                j.socket(&self.out, sent, bytes);
                if j.ended.is_some() {
                    self.end(request)
                }
            }
        } else {
            let early = &mut socket.early[sent as usize];
            if early.len() + bytes.len() <= LIMIT {
                early.extend_from_slice(bytes)
            }
        }
    }
}

fn decode(params: &Params) -> Option<Vec<u8>> {
    BASE64_STANDARD.decode(params.bytes.as_deref()?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    impl Log {
        fn test_event(&mut self, name: Event, value: &Value) {
            self.event(name, &LogEvent::deserialize(value).unwrap());
        }
        fn test_order(&mut self, value: Value) {
            self.order(serde_json::from_value(value).unwrap());
        }
    }

    const URL: &str = "https://example.test/a";
    fn fixture() -> (Log, tokio::sync::mpsc::Receiver<Vec<u8>>) {
        let (tx, rx) = tokio::sync::mpsc::channel(16);
        let mut log = Log::new(
            tx,
            Push {
                path: "/push".into(),
                ..Default::default()
            },
            Store::default(),
        );
        log.out
            .captures
            .open(1, serde_json::from_value(json!({})).unwrap(), false);
        log.test_order(json!({"mode":{"recording":true,"following":false}}));
        (log, rx)
    }

    fn next(rx: &mut tokio::sync::mpsc::Receiver<Vec<u8>>) -> Value {
        let v: Value = serde_json::from_slice(&rx.try_recv().unwrap()).unwrap();
        v["traffic"].clone()
    }

    fn response(log: &mut Log, id: i64, tag: &str) {
        let mut event = |name, params| {
            log.test_event(name,&json!({"phase":if name==Event::RequestAlive{2}else{1},"source":{"id":id},"params":params}))
        };
        event(Event::UrlRequestStartJob, json!({"url":URL,"method":"GET"}));
        event(
            Event::HttpTransactionReadResponseHeaders,
            json!({"headers":["HTTP/1.1 200 OK",format!("Test: {tag}")]}),
        );
        event(Event::UrlRequestDelegateResponseStarted, json!({}));
        event(
            Event::UrlRequestJobFilteredBytesRead,
            json!({"bytes":BASE64_STANDARD.encode(tag)}),
        );
        event(Event::RequestAlive, json!({}));
    }

    fn claim(id: u64, tag: &str, after: u64) -> Value {
        json!({"claim":{"id":id,"url":format!("{URL}#hash"),"method":"GET","status":200,"headers":[["test",tag]],"targets":{"1":after},"type":"fetch"}})
    }

    #[test]
    fn constants_and_events_are_filtered_with_either_header_layout() {
        let constants = r#"{"logEventTypes":{"URL_REQUEST_START_JOB":1,"SOME_OTHER_EVENT":2,"HTTP2_SESSION_SEND_HEADERS":3,"DNS":4}}"#;
        for suffix in [",", r#","events":["#] {
            let names = event_names(&format!("{constants}{suffix}")).unwrap();
            assert_eq!(
                names,
                HashMap::from([
                    (1, Event::UrlRequestStartJob),
                    (3, Event::Http2SessionSendHeaders)
                ])
            );
            assert!(parse_event(r#"{"source":{"id":1,"type":1},"type":2}"#, &names).is_none());
            for raw in [
                r#"{"source":{"id":1,"type":2},"type":1}"#,
                r#"{"type":1,"source":{"id":1,"type":2}}"#,
            ] {
                assert!(matches!(
                    parse_event(raw, &names),
                    Some(Input::Event(Event::UrlRequestStartJob, _))
                ));
            }
        }
    }

    #[tokio::test]
    async fn saturated_worker_preserves_order_without_blocking_stdin() {
        let (tx, mut rx) = mpsc::channel(1);
        tx.try_send(Input::Ended).unwrap();
        let mut traffic = Traffic::with_inbox(Push::default(), tx);
        let count = ORDER_CAPACITY as u64;
        // The worker queue is full and the relay cannot run until we yield.
        for id in 0..count {
            traffic.order(Order::Sync(id), 64);
        }
        assert!(traffic.orders.is_some());
        traffic.order(Order::Sync(count), 64);
        assert!(traffic.orders.is_none());
        assert!(matches!(rx.recv().await, Some(Input::Ended)));
        for expected in 0..count {
            assert!(
                matches!(rx.recv().await, Some(Input::Order(Order::Sync(id), _)) if id == expected)
            );
        }
        assert!(matches!(rx.recv().await, Some(Input::Overloaded)));
        assert!(rx.recv().await.is_none());
    }

    #[tokio::test]
    async fn order_byte_budget_is_reusable_and_bounds_large_bursts() {
        let (tx, mut rx) = mpsc::channel(1);
        let mut traffic = Traffic::with_inbox(Push::default(), tx);
        traffic.order(Order::Sync(1), ORDER_BYTES);
        assert!(matches!(
            rx.recv().await,
            Some(Input::Order(Order::Sync(1), _))
        ));
        traffic.order(Order::Sync(2), ORDER_BYTES);
        traffic.order(Order::Sync(3), 1);
        assert!(matches!(
            rx.recv().await,
            Some(Input::Order(Order::Sync(2), _))
        ));
        assert!(matches!(rx.recv().await, Some(Input::Overloaded)));
        assert!(rx.recv().await.is_none());
    }

    #[test]
    fn overload_notifies_the_extension_and_ends_saved_and_live_captures() {
        let (mut log, mut rx) = fixture();
        let store = log.out.captures.clone();
        store.open(2, serde_json::from_value(json!({})).unwrap(), true);
        let body = store.get(2).unwrap().stream(());
        log.overloaded();
        assert!(store.get(1).is_err() && store.get(2).is_err());
        let failure = next(&mut rx);
        assert!(failure["failed"].as_str().unwrap().contains("overloaded"));
        let bytes = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(axum::body::to_bytes(body, 4096))
            .unwrap();
        let line: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(line["status"], 503);
        assert_eq!(line["error"], failure["failed"]);
    }

    #[test]
    fn end_of_log_fails_pending_and_future_syncs() {
        let (mut log, mut rx) = fixture();
        log.test_order(json!({"sync":5}));
        log.test_order(json!({"sync":6}));
        log.ended();
        log.test_order(json!({"sync":7}));
        for id in 5..=7 {
            let reply = next(&mut rx);
            assert_eq!(reply["synced"], id);
            assert!(reply["problem"].is_string());
        }
        assert!(log.syncs.is_empty());
    }

    #[test]
    fn websocket_needs_a_socket_or_an_extended_connect_stream() {
        for connected in [false, true] {
            let (mut log, mut rx) = fixture();
            let url = "wss://example.test/live";
            log.test_event(
                Event::UrlRequestStartJob,
                &json!({"phase":1,"source":{"id":9},"params":{"url":url,"method":"GET"}}),
            );
            log.test_event(
                Event::HttpTransactionReadResponseHeaders,
                &json!({"source":{"id":9},"params":{"headers":["HTTP/2 200 OK"]}}),
            );
            if connected {
                log.test_event(
                    Event::Http2SessionInitialized,
                    &json!({"source":{"id":2},"params":{"source_dependency":{"id":7}}}),
                );
                log.test_event(Event::Http2SessionSendHeaders, &json!({"source":{"id":2},"params":{"source_dependency":{"id":9},"stream_id":1,"headers":[":protocol: websocket"]}}));
            }
            log.test_event(
                Event::UrlRequestDelegateResponseStarted,
                &json!({"phase":1,"source":{"id":9}}),
            );
            log.test_order(json!({"claim":{"id":8,"url":url,"method":"GET","status":200,"headers":[],"targets":{"1":0},"type":"websocket"}}));
            if connected {
                assert!(rx.try_recv().is_err());
                log.close(7);
            }
            let reply = next(&mut rx);
            assert_eq!(reply["of"], 8);
            assert!(reply.get("body").is_none());
            assert_eq!(reply["lost"].is_string(), !connected);
        }
    }

    #[test]
    fn joins_in_both_orders_and_checks_headers() {
        let (mut log, mut rx) = fixture();
        response(&mut log, 1, "first");
        log.test_order(claim(11, "second", 0));
        assert!(rx.try_recv().is_err());
        response(&mut log, 2, "second");
        log.test_order(claim(12, "first", 0));
        assert_eq!(entry(&log, 1)["body"], "second");
        assert_eq!(entry(&log, 2)["body"], "first");
        assert!(rx.try_recv().is_err());
    }

    fn entry(log: &Log, id: u32) -> Value {
        let response = log
            .out
            .captures
            .get(1)
            .unwrap()
            .read(&zatypota_api::ReadNetwork {
                id: Some(id),
                after: None,
            })
            .unwrap();
        let bytes = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(axum::body::to_bytes(response.into_body(), usize::MAX))
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn sync_settles_old_claims_before_replying() {
        let (mut log, mut rx) = fixture();
        response(&mut log, 1, "old");
        log.test_order(claim(3, "old", 5));
        log.test_order(json!({"sync":4}));
        log.test_event(Event::UrlRequestStartJob,&json!({"source":{"id":2},"phase":1,"params":{"url":"http://127.0.0.1:42069/push","method":"GET"}}));
        log.test_event(
            Event::UrlRequestJobFilteredBytesRead,
            &json!({"source":{"id":2},"params":{"bytes":BASE64_STANDARD.encode("1\n")}}),
        );
        assert!(entry(&log, 1)["missing"].is_string());
        assert_eq!(next(&mut rx), json!({"synced":4,"line":7}));
    }

    #[test]
    fn large_body_stays_in_rust() {
        let (mut log, mut rx) = fixture();
        let body = "🕷".repeat(300_000);
        log.test_order(claim(11, "tag", 0));
        log.test_event(
            Event::UrlRequestStartJob,
            &json!({"source":{"id":1},"phase":1,"params":{"url":URL,"method":"GET"}}),
        );
        log.test_event(
            Event::HttpTransactionReadResponseHeaders,
            &json!({"source":{"id":1},"params":{"headers":["HTTP/1.1 200 OK","Test: tag"]}}),
        );
        log.test_event(
            Event::UrlRequestDelegateResponseStarted,
            &json!({"source":{"id":1},"phase":1}),
        );
        log.test_event(
            Event::UrlRequestJobFilteredBytesRead,
            &json!({"source":{"id":1},"params":{"bytes":BASE64_STANDARD.encode(&body)}}),
        );
        log.test_event(Event::RequestAlive, &json!({"source":{"id":1},"phase":2}));
        assert_eq!(entry(&log, 1)["body"], body);
        assert!(rx.try_recv().is_err());
    }
}
