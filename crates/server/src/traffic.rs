//! Chromium writes a single NetLog without tab IDs. Join those events with
//! webRequest claims from the extension on one worker, in either arrival order.
mod frames;
use crate::bridge::Writer;
use anyhow::Result;
use axum::{body::Body, response::Response};
use base64::{Engine, prelude::BASE64_STANDARD};
use frames::{Http2, Message, Reader};
use rustix::fs::{Mode, OFlags, fcntl_setfl, open};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, BufReader},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering::SeqCst},
        mpsc::{SyncSender, sync_channel},
    },
    time::{Duration, Instant},
};
const LIMIT: usize = 32 * 1024 * 1024;
const PART: usize = 150 * 1024;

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
enum Input {
    Order(Value),
    Event(Event, Value),
    Ended,
}
pub struct Traffic {
    pub push: Push,
    tx: SyncSender<Input>,
}
impl Traffic {
    pub fn start(dir: &Path, out: Writer) -> Result<Self> {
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
        let (tx, rx) = sync_channel(32);
        let push = Push {
            path: format!("/{}", zatypota_common::random()?),
            ..Default::default()
        };
        let mut log = Log::new(out, push.clone());
        std::thread::spawn(move || {
            for input in rx {
                match input {
                    Input::Order(o) => log.order(o),
                    Input::Event(name, e) => log.event(name, &e),
                    Input::Ended => log.ended(),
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
            let _ = events.send(Input::Ended);
        });
        Ok(Self { tx, push })
    }
    pub fn order(&self, o: Value) {
        let _ = self.tx.send(Input::Order(o));
    }
}
fn event_names(raw: &str) -> Result<HashMap<u64, Event>> {
    #[derive(serde::Deserialize)]
    struct Constants {
        #[serde(rename = "logEventTypes")]
        types: HashMap<Event, u64>,
    }
    // Read just the constants object. The events array can start on either line.
    use serde::Deserialize;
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
    let e: Value = serde_json::from_str(raw).ok()?;
    let name = names.get(&e["type"].as_u64()?)?;
    Some(Input::Event(*name, e))
}
fn read(file: File, path: &Path, tx: &SyncSender<Input>) -> Result<()> {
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
            && tx.send(event).is_err()
        {
            break;
        }
    }
    Ok(())
}
fn send(out: &Writer, msg: Value) {
    let bytes = json!({"traffic":msg}).to_string().into_bytes();
    if bytes.len() <= 1024 * 1024 {
        let _ = out.blocking_send(bytes);
    }
}
fn body(out: &Writer, mut meta: Value, mut bytes: &[u8], text: bool) {
    let plain = text && std::str::from_utf8(bytes).is_ok();
    loop {
        let mut n = bytes.len().min(PART);
        if plain {
            while n < bytes.len() && bytes[n] & 192 == 128 {
                n -= 1
            }
        }
        let (chunk, rest) = bytes.split_at(n);
        if plain {
            meta["body"] = json!(std::str::from_utf8(chunk).unwrap())
        } else {
            meta["body"] = json!(BASE64_STANDARD.encode(chunk));
            meta["base64"] = json!(true)
        }
        if rest.is_empty() {
            send(out, meta);
            break;
        }
        let mut part = meta.clone();
        part["more"] = json!(true);
        part.as_object_mut().unwrap().remove("done");
        send(out, part);
        bytes = rest;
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
    claim: Option<u64>,
    wanted: bool,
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
    fn score(&self, c: &Value, settle: bool) -> Option<usize> {
        if self.started == 0
            || self.claim.is_some()
            || self.began <= c["after"].as_u64().unwrap_or(0)
            || self.url != without_hash(&c["url"])
            || self.method != c["method"]
        {
            return None;
        }
        let headers = c["headers"].as_array()?;
        let found = headers
            .iter()
            .filter(|h| {
                self.headers.iter().any(|(n, v)| {
                    n.eq_ignore_ascii_case(h[0].as_str().unwrap_or(""))
                        && v == h[1].as_str().unwrap_or("").trim()
                })
            })
            .count();
        let exact = if c["cached"] == true {
            matches!(self.status, 0 | 304)
        } else {
            c["status"] == self.status && found == headers.len()
        };
        (settle || exact).then_some(found)
    }
    fn message(&mut self, out: &Writer, m: Message) {
        if let Some(id) = self.claim {
            if self.wanted {
                let mut meta = json!({"of":id,"direction":if m.sent{"sent"}else{"received"}});
                if let Some(event) = m.event {
                    meta["event"] = json!(event);
                }
                body(out, meta, &m.data, m.text)
            }
        } else if self.early_size + m.data.len() + 64 <= LIMIT {
            self.early_size += m.data.len() + 64;
            self.early.push(m)
        }
    }
    fn bytes(&mut self, out: &Writer, bytes: &[u8]) {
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
    fn socket(&mut self, out: &Writer, sent: bool, bytes: &[u8]) {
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
    fn finish(self, out: &Writer) {
        let Some(id) = self.claim else { return };
        let meta = json!({"of":id,"began":self.began,"done":true});
        if let Some(reason) = self.lost {
            send(out, json!({"of":id,"lost":reason,"done":true}))
        } else if self.cancelled || self.sse || self.ws {
            send(out, meta)
        } else if self.too_big {
            send(
                out,
                json!({"of":id,"began":self.began,"missing":"the body was too big to keep","done":true}),
            )
        } else {
            body(out, meta, &self.data, true)
        }
    }
}
fn without_hash(v: &Value) -> &str {
    v.as_str().unwrap_or("").split('#').next().unwrap()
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
    out: Writer,
    line: u64,
    ended: bool,
    recording: bool,
    following: bool,
    jobs: HashMap<i64, Job>,
    claims: Vec<(u64, Value)>,
    syncs: Vec<(u64, u64)>,
    sockets: HashMap<i64, Socket>,
    sessions: HashMap<i64, i64>,
}
impl Log {
    fn new(out: Writer, push: Push) -> Self {
        Self {
            push,
            out,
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
            || self.following && (!self.claims.is_empty() || self.jobs.values().any(|j| j.wanted));
        if !self.push.active.swap(needed, SeqCst) && needed {
            self.push.wake.notify_one()
        }
    }
    fn failed_sync(&self, id: u64) {
        send(
            &self.out,
            json!({"synced":id,"line":self.line,"problem":"the browser stopped writing its traffic log. Run `zaty open --network --restart` to resume recording"}),
        );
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
    fn order(&mut self, o: Value) {
        if self.ended {
            if let Some(id) = o["sync"].as_u64() {
                self.failed_sync(id);
            }
            return;
        }
        let next = self.push.mark.load(SeqCst) + 1;
        if let Some(sync) = o["sync"].as_u64() {
            self.syncs.push((next, sync))
        }
        if let Some(recording) = o["mode"]["recording"].as_bool() {
            self.recording = recording;
            self.following = o["mode"]["following"] == true;
            if !recording {
                self.jobs.retain(|_, j| {
                    j.started == 0
                        || j.claim.is_some()
                        || j.ws
                        || j.sse
                        || j.url.ends_with(&self.push.path)
                })
            }
        }
        if let Some(id) = o["want"]["id"].as_u64() {
            for j in self.jobs.values_mut().filter(|j| j.claim == Some(id)) {
                j.wanted = o["want"]["on"] == true
            }
            for (_, c) in &mut self.claims {
                if c["id"] == id {
                    c["wanted"] = o["want"]["on"].clone()
                }
            }
        }
        if o["claim"].is_object() {
            self.claims.push((next, o["claim"].clone()));
            self.settle(0);
        }
    }
    fn settle(&mut self, mark: u64) {
        let mut pending = vec![];
        for (deadline, c) in self.claims.drain(..) {
            let best = self
                .jobs
                .iter()
                .filter_map(|(id, j)| {
                    Some((
                        j.score(&c, mark >= deadline)?,
                        std::cmp::Reverse(j.started),
                        *id,
                    ))
                })
                .max();
            if let Some((_, _, id)) = best {
                let j = self.jobs.get_mut(&id).unwrap();
                j.claim = c["id"].as_u64();
                j.wanted = c["wanted"] == true;
                for msg in std::mem::take(&mut j.early) {
                    j.message(&self.out, msg)
                }
                if j.ended.is_some() {
                    self.jobs.remove(&id).unwrap().finish(&self.out)
                }
            } else if mark >= deadline {
                send(
                    &self.out,
                    json!({"of":c["id"],"missing":"the browser's log doesn't have the body","done":true}),
                )
            } else {
                pending.push((deadline, c))
            }
        }
        self.claims = pending;
        self.syncs.retain(|&(need, id)| {
            if need > mark {
                return true;
            }
            send(&self.out, json!({"synced":id,"line":self.line}));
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
    fn event(&mut self, name: Event, e: &Value) {
        self.line += 1;
        let Some(id) = e["source"]["id"].as_i64() else {
            return;
        };
        let p = &e["params"];
        let phase = e["phase"].as_u64().unwrap_or(0);
        let dependency = p["source_dependency"]["id"].as_i64();
        match name {
            Event::UrlRequestStartJob if phase == 1 => {
                self.jobs
                    .retain(|_, j| j.ended.is_none_or(|t| t.elapsed() < Duration::from_secs(5)));
                let j = self.jobs.entry(id).or_insert_with(|| Job {
                    began: self.line,
                    ..Default::default()
                });
                j.url = without_hash(&p["url"]).into();
                j.method = p["method"].as_str().unwrap_or_default().into();
                j.status = 0;
                j.headers.clear();
            }
            Event::HttpTransactionReadResponseHeaders => {
                let Some(j) = self.jobs.get_mut(&id) else {
                    return;
                };
                let Some(lines) = p["headers"].as_array() else {
                    return;
                };
                j.status = lines
                    .first()
                    .and_then(Value::as_str)
                    .and_then(|s| s.split_whitespace().nth(1)?.parse().ok())
                    .unwrap_or(0);
                j.headers = lines
                    .iter()
                    .skip(1)
                    .filter_map(|s| s.as_str()?.split_once(':'))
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
                let Some(bytes) = decode(p) else { return };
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
                    j.cancelled |= p.get("net_error").is_some();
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
                if p["headers"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|h| h == ":protocol: websocket")) =>
            {
                if let (Some(stream), Some(request), Some(h2)) = (
                    p["stream_id"].as_u64(),
                    dependency,
                    self.sessions
                        .get(&id)
                        .and_then(|i| self.sockets.get_mut(i))
                        .and_then(|s| s.h2.as_mut()),
                ) {
                    h2.streams.insert(stream as u32, request);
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
                    && !p["bytes"]
                        .as_str()
                        .is_some_and(|s| s.starts_with("SFRUUC8xLjEgMTAx"))
                {
                    return;
                }
                if let Some(bytes) = decode(p) {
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
fn decode(p: &Value) -> Option<Vec<u8>> {
    BASE64_STANDARD.decode(p["bytes"].as_str()?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    const URL: &str = "https://example.test/a";
    fn fixture() -> (Log, tokio::sync::mpsc::Receiver<Vec<u8>>) {
        let (tx, rx) = tokio::sync::mpsc::channel(16);
        let mut log = Log::new(
            tx,
            Push {
                path: "/push".into(),
                ..Default::default()
            },
        );
        log.order(json!({"mode":{"recording":true,"following":false}}));
        (log, rx)
    }
    fn next(rx: &mut tokio::sync::mpsc::Receiver<Vec<u8>>) -> Value {
        let v: Value = serde_json::from_slice(&rx.try_recv().unwrap()).unwrap();
        v["traffic"].clone()
    }
    fn response(log: &mut Log, id: i64, tag: &str) {
        let mut event = |name, params| {
            log.event(name,&json!({"phase":if name==Event::RequestAlive{2}else{1},"source":{"id":id},"params":params}))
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
        json!({"claim":{"id":id,"url":format!("{URL}#hash"),"method":"GET","status":200,"headers":[["test",tag]],"after":after,"wanted":true}})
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
            assert!(parse_event(r#"{"source":{"type":1},"type":2}"#, &names).is_none());
            for raw in [
                r#"{"source":{"type":2},"type":1}"#,
                r#"{"type":1,"source":{"type":2}}"#,
            ] {
                assert!(matches!(
                    parse_event(raw, &names),
                    Some(Input::Event(Event::UrlRequestStartJob, _))
                ));
            }
        }
    }
    #[test]
    fn end_of_log_fails_pending_and_future_syncs() {
        let (mut log, mut rx) = fixture();
        log.order(json!({"sync":5}));
        log.order(json!({"sync":6}));
        log.ended();
        log.order(json!({"sync":7}));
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
            log.event(
                Event::UrlRequestStartJob,
                &json!({"phase":1,"source":{"id":9},"params":{"url":url,"method":"GET"}}),
            );
            log.event(
                Event::HttpTransactionReadResponseHeaders,
                &json!({"source":{"id":9},"params":{"headers":["HTTP/2 200 OK"]}}),
            );
            if connected {
                log.event(
                    Event::Http2SessionInitialized,
                    &json!({"source":{"id":2},"params":{"source_dependency":{"id":7}}}),
                );
                log.event(Event::Http2SessionSendHeaders, &json!({"source":{"id":2},"params":{"source_dependency":{"id":9},"stream_id":1,"headers":[":protocol: websocket"]}}));
            }
            log.event(
                Event::UrlRequestDelegateResponseStarted,
                &json!({"phase":1,"source":{"id":9}}),
            );
            log.order(json!({"claim":{"id":8,"url":url,"method":"GET","status":200,"headers":[],"wanted":true}}));
            if connected {
                assert!(rx.try_recv().is_err());
                log.close(7);
            }
            let reply = next(&mut rx);
            assert_eq!(reply["of"], 8);
            assert_eq!(reply["done"], true);
            assert_eq!(reply["lost"].is_string(), !connected);
        }
    }
    #[test]
    fn joins_in_both_orders_and_checks_headers() {
        let (mut log, mut rx) = fixture();
        response(&mut log, 1, "first");
        log.order(claim(11, "second", 0));
        assert!(rx.try_recv().is_err());
        response(&mut log, 2, "second");
        assert_eq!(
            next(&mut rx),
            json!({"of":11,"body":"second","began":6,"done":true})
        );
        log.order(claim(12, "first", 0));
        assert_eq!(
            next(&mut rx),
            json!({"of":12,"body":"first","began":1,"done":true})
        );
    }
    #[test]
    fn sync_settles_old_claims_before_replying() {
        let (mut log, mut rx) = fixture();
        response(&mut log, 1, "old");
        log.order(claim(3, "old", 5));
        log.order(json!({"sync":4}));
        log.event(Event::UrlRequestStartJob,&json!({"source":{"id":2},"phase":1,"params":{"url":"http://127.0.0.1:42069/push","method":"GET"}}));
        log.event(
            Event::UrlRequestJobFilteredBytesRead,
            &json!({"source":{"id":2},"params":{"bytes":BASE64_STANDARD.encode("1\n")}}),
        );
        assert!(next(&mut rx)["missing"].is_string());
        assert_eq!(next(&mut rx), json!({"synced":4,"line":7}));
    }
    #[test]
    fn split_utf8_and_binary_round_trip() {
        let (out, mut rx) = tokio::sync::mpsc::channel(8);
        for data in [
            format!("{}🕷", "a".repeat(PART - 1)).into_bytes(),
            vec![255; PART + 1],
        ] {
            body(&out, json!({"of":1,"done":true}), &data, true);
            let a = next(&mut rx);
            let b = next(&mut rx);
            assert!(a["done"].is_null());
            assert_eq!(a["more"], true);
            assert_eq!(b["done"], true);
            let joined = format!(
                "{}{}",
                a["body"].as_str().unwrap(),
                b["body"].as_str().unwrap()
            );
            let got = if b["base64"] == true {
                BASE64_STANDARD.decode(joined).unwrap()
            } else {
                joined.into_bytes()
            };
            assert_eq!(got, data);
        }
    }
}
