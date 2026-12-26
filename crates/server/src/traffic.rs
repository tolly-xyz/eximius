//! Chromium writes a single NetLog without tab IDs. Join those events with
//! webRequest claims from the extension on one worker, in either arrival order.
mod frames;
use crate::bridge::Writer;
use anyhow::Result;
use axum::{body::Body, response::Response};
use base64::{Engine, prelude::BASE64_STANDARD};
use frames::{Http2, Message, Reader};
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
            .body(Body::from_stream(stream))
            .unwrap()
    }
}
enum Input {
    Order(Value),
    Event(String, Value),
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
        let file = File::options().read(true).write(true).open(pipe)?;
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
                    Input::Event(name, e) => log.event(&name, &e),
                }
                log.wake();
            }
        });
        let events = tx.clone();
        let names = dir.join("traffic-names.json");
        std::thread::spawn(move || {
            if let Err(e) = read(file, &names, events) {
                eprintln!("NetLog ended: {e}")
            }
        });
        Ok(Self { tx, push })
    }
    pub fn order(&self, o: Value) {
        let _ = self.tx.send(Input::Order(o));
    }
}
fn read(file: File, path: &Path, tx: SyncSender<Input>) -> Result<()> {
    let mut names: HashMap<u64, String> = fs::read(path)
        .ok()
        .and_then(|v| serde_json::from_slice(&v).ok())
        .unwrap_or_default();
    for line in BufReader::new(file).lines() {
        let line = line?;
        let raw = line.trim().trim_end_matches(',');
        if raw.starts_with("{\"constants\":") {
            let header: Value = serde_json::from_str(&format!("{raw}}}"))?;
            names = header["constants"]["logEventTypes"]
                .as_object()
                .into_iter()
                .flatten()
                .filter_map(|(k, v)| Some((v.as_u64()?, k.clone())))
                .collect();
            zatypota_common::atomic(path, serde_json::to_vec(&names)?)?;
            continue;
        }
        if raw.len() > 8 * 1024 * 1024 {
            continue;
        }
        let Ok(e) = serde_json::from_str::<Value>(raw) else {
            continue;
        };
        if let Some(name) = e["type"].as_u64().and_then(|i| names.get(&i))
            && tx.send(Input::Event(name.clone(), e)).is_err()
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
    lost: bool,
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
        if self.lost {
            return;
        }
        match self.readers[sent as usize].feed(sent, bytes) {
            Ok(messages) => {
                for m in messages {
                    self.message(out, m)
                }
            }
            Err(_) => {
                self.lost = true;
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
        if self.lost {
            send(
                out,
                json!({"of":id,"lost":"could not decode WebSocket frames","done":true}),
            )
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
    fn order(&mut self, o: Value) {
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
    fn event(&mut self, name: &str, e: &Value) {
        self.line += 1;
        let Some(id) = e["source"]["id"].as_i64() else {
            return;
        };
        let p = &e["params"];
        let phase = e["phase"].as_u64().unwrap_or(0);
        let dependency = p["source_dependency"]["id"].as_i64();
        match name {
            "URL_REQUEST_START_JOB" if phase == 1 => {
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
            "HTTP_TRANSACTION_READ_RESPONSE_HEADERS" => {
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
            "URL_REQUEST_DELEGATE_RESPONSE_STARTED" if phase == 1 => {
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
                    let accept = j.header("sec-websocket-accept").map(str::to_owned);
                    for socket in self.sockets.values_mut() {
                        if accept.is_some() && socket.accept == accept {
                            socket.request = Some(id);
                            for sent in [false, true] {
                                j.socket(
                                    &self.out,
                                    sent,
                                    &std::mem::take(&mut socket.early[sent as usize]),
                                )
                            }
                            break;
                        }
                    }
                } else if !j.sse && !self.recording && !j.url.ends_with(&self.push.path) {
                    self.jobs.remove(&id);
                    return;
                }
                self.settle(0);
            }
            "URL_REQUEST_JOB_FILTERED_BYTES_READ" => {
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
            "CANCELLED" => {
                if let Some(j) = self.jobs.get_mut(&id) {
                    j.cancelled = true
                }
            }
            "REQUEST_ALIVE" if phase == 2 => {
                if let Some(j) = self.jobs.get_mut(&id) {
                    if j.ws {
                        return;
                    }
                    j.cancelled |= p.get("net_error").is_some();
                }
                self.end(id);
            }
            "HTTP2_SESSION_INITIALIZED" => {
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
            "HTTP2_SESSION_SEND_HEADERS"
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
            "HTTP2_SESSION" if phase == 2 => {
                if let Some(socket) = self.sessions.remove(&id) {
                    self.close(socket)
                }
            }
            "SOCKET_ALIVE" if phase == 2 => self.close(id),
            "SOCKET_BYTES_SENT"
            | "SOCKET_BYTES_RECEIVED"
            | "SSL_SOCKET_BYTES_SENT"
            | "SSL_SOCKET_BYTES_RECEIVED" => {
                if !self.sockets.contains_key(&id)
                    && !p["bytes"]
                        .as_str()
                        .is_some_and(|s| s.starts_with("SFRUUC8xLjEgMTAx"))
                {
                    return;
                }
                if let Some(bytes) = decode(p) {
                    self.socket(id, name.starts_with("SSL"), name.ends_with("SENT"), &bytes);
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
            log.event(name,&json!({"phase":if name=="REQUEST_ALIVE"{2}else{1},"source":{"id":id},"params":params}))
        };
        event("URL_REQUEST_START_JOB", json!({"url":URL,"method":"GET"}));
        event(
            "HTTP_TRANSACTION_READ_RESPONSE_HEADERS",
            json!({"headers":["HTTP/1.1 200 OK",format!("Test: {tag}")]}),
        );
        event("URL_REQUEST_DELEGATE_RESPONSE_STARTED", json!({}));
        event(
            "URL_REQUEST_JOB_FILTERED_BYTES_READ",
            json!({"bytes":BASE64_STANDARD.encode(tag)}),
        );
        event("REQUEST_ALIVE", json!({}));
    }
    fn claim(id: u64, tag: &str, after: u64) -> Value {
        json!({"claim":{"id":id,"url":format!("{URL}#hash"),"method":"GET","status":200,"headers":[["test",tag]],"after":after,"wanted":true}})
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
        log.event("URL_REQUEST_START_JOB",&json!({"source":{"id":2},"phase":1,"params":{"url":"http://127.0.0.1:42069/push","method":"GET"}}));
        log.event(
            "URL_REQUEST_JOB_FILTERED_BYTES_READ",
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
