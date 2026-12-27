//! Capture ids are the ids of the start/follow requests. The extension
//! resolves tabs to ids. Payloads never have to pass through the native port.
use crate::{Error, Result};
use axum::{
    Json,
    body::Body,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use base64::{Engine, prelude::BASE64_STANDARD};
use serde::Serialize;
use serde_json::json;
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::Notify;
use zatypota_api::{Filter, ReadNetwork};

const RESPONSES: usize = 200;
const MESSAGES: usize = 1000;
const BACKLOG: usize = 50_000_000;

#[derive(Default, Serialize)]
pub struct Entry {
    pub r#type: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing: Option<String>,
    #[serde(skip)]
    pub data: Option<Data>,
}

pub enum Data {
    Text(String),
    Binary(Vec<u8>),
}

impl Data {
    pub fn decode(bytes: Vec<u8>, mime: &str, charset: Option<&str>) -> Self {
        if (mime.starts_with("image/") && !mime.starts_with("image/svg"))
            || mime.starts_with("audio/")
            || mime.starts_with("video/")
            || mime.starts_with("font/")
            || ["octet-stream", "protobuf", "grpc", "wasm", "zip", "pdf"]
                .iter()
                .any(|s| mime.contains(s))
        {
            return Self::Binary(bytes);
        }
        let bytes = match String::from_utf8(bytes) {
            Ok(text) => return Self::Text(text),
            Err(e) => e.into_bytes(),
        };
        if let Some(label) = charset.or_else(|| mime.starts_with("text/").then_some("windows-1252"))
            && let Some(enc) = encoding_rs::Encoding::for_label(label.as_bytes())
        {
            return Self::Text(enc.decode(&bytes).0.into_owned());
        }
        Self::Binary(bytes)
    }
}

impl Entry {
    fn cost(&self) -> usize {
        self.size() + self.url.len() + self.event.as_ref().map_or(0, String::len) + 500
    }

    fn size(&self) -> usize {
        match &self.data {
            None => 0,
            Some(Data::Text(s)) => s.len(),
            Some(Data::Binary(b)) => b.len(),
        }
    }

    fn full(&self, id: Option<u32>) -> Full<'_> {
        let (body, base64) = match &self.data {
            Some(Data::Text(s)) => (Some(std::borrow::Cow::Borrowed(s.as_str())), false),
            Some(Data::Binary(b)) => (
                Some(std::borrow::Cow::Owned(BASE64_STANDARD.encode(b))),
                true,
            ),
            None => (None, false),
        };
        Full {
            id,
            entry: self,
            body,
            base64,
        }
    }

    fn summary(&self, id: u64) -> serde_json::Value {
        let mut v = json!(self);
        v["id"] = id.into();
        v["size"] = self.size().into();
        v["url"] = shorten(&self.url, 200).into();
        match &self.data {
            Some(Data::Binary(_)) => v["binary"] = true.into(),
            Some(Data::Text(s)) if !s.is_empty() => {
                let text: String = s.chars().take(1000).collect();
                v["preview"] =
                    shorten(&text.split_whitespace().collect::<Vec<_>>().join(" "), 100).into();
            }
            _ => {}
        }
        v
    }
}

#[derive(Serialize)]
struct Full<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<u32>,
    #[serde(flatten)]
    entry: &'a Entry,
    #[serde(skip_serializing_if = "Option::is_none")]
    body: Option<std::borrow::Cow<'a, str>>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    base64: bool,
}

fn shorten(text: &str, n: usize) -> String {
    match text.char_indices().nth(n) {
        Some((at, _)) => format!("{}…", &text[..at]),
        None => text.to_owned(),
    }
}

type Rows = VecDeque<(u64, Arc<Entry>)>;

#[derive(Default)]
struct Saved {
    last: u64,
    responses: Rows,
    messages: Rows,
}

#[derive(Default)]
struct Live {
    queue: VecDeque<Arc<Entry>>,
    bytes: usize,
    dropped: u64,
    error: Option<(u16, String)>,
}

impl Live {
    fn add(&mut self, entry: Arc<Entry>) {
        self.bytes += entry.cost();
        self.queue.push_back(entry);
        while self.bytes > BACKLOG && self.queue.len() > 1 {
            self.bytes -= self.queue.pop_front().unwrap().cost();
            self.dropped += 1;
        }
    }

    // Take a bounded batch without holding the queue lock during serialization.
    fn take(&mut self) -> Batch {
        let mut batch = Batch {
            dropped: std::mem::take(&mut self.dropped),
            ..Default::default()
        };
        let before = self.bytes;
        while before - self.bytes < 1024 * 1024
            && let Some(entry) = self.queue.pop_front()
        {
            self.bytes -= entry.cost();
            batch.entries.push(entry);
        }
        if self.queue.is_empty() {
            batch.error = self.error.take();
        }
        batch
    }
}

#[derive(Default)]
struct Batch {
    dropped: u64,
    entries: Vec<Arc<Entry>>,
    error: Option<(u16, String)>,
}

impl Batch {
    fn encode(&self) -> std::io::Result<Vec<u8>> {
        #[derive(Serialize)]
        struct Line<'a> {
            value: Full<'a>,
        }
        let mut bytes = Vec::new();
        if self.dropped > 0 {
            let log = format!("{} had to make room for newer ones", self.dropped);
            serde_json::to_writer(&mut bytes, &json!({"log":log}))?;
            bytes.push(b'\n');
        }
        for entry in &self.entries {
            serde_json::to_writer(
                &mut bytes,
                &Line {
                    value: entry.full(None),
                },
            )?;
            bytes.push(b'\n');
        }
        if let Some((status, error)) = &self.error {
            serde_json::to_writer(&mut bytes, &json!({"status":status,"error":error}))?;
            bytes.push(b'\n');
        }
        Ok(bytes)
    }
}

enum Records {
    Saved(Mutex<Saved>),
    Live(Mutex<Live>, Notify),
}

pub struct Capture {
    filter: Filter,
    records: Records,
}

impl Capture {
    fn matches(&self, kind: &str, url: &str) -> bool {
        self.filter
            .r#match
            .as_ref()
            .is_none_or(|part| url.contains(part))
            && self.filter.types.as_ref().map_or_else(
                || matches!(kind, "fetch" | "websocket" | "eventsource"),
                |types| types.iter().any(|t| t == "all" || t == kind),
            )
    }

    fn add(&self, entry: Arc<Entry>) {
        match &self.records {
            Records::Live(q, wake) => {
                q.lock().unwrap().add(entry);
                wake.notify_one();
            }
            Records::Saved(q) => {
                let mut q = q.lock().unwrap();
                q.last += 1;
                let id = q.last;
                let (rows, limit) = if entry.direction.is_some() {
                    (&mut q.messages, MESSAGES)
                } else {
                    (&mut q.responses, RESPONSES)
                };
                if rows.len() == limit {
                    rows.pop_front();
                }
                rows.push_back((id, entry));
            }
        }
    }

    pub fn read(&self, query: &ReadNetwork) -> Result<Response> {
        let Records::Saved(q) = &self.records else {
            return Err(Error::closed());
        };
        let after = u64::from(query.after.unwrap_or_default());
        let saved = q.lock().unwrap();
        let last = saved.last;
        let mut all = saved.messages.iter().chain(&saved.responses);
        if let Some(id) = query.id {
            let entry = all
                .find(|(i, _)| *i == u64::from(id))
                .map(|(_, e)| e.clone());
            drop(saved);
            let Some(e) = entry else {
                return Err(Error(
                    StatusCode::NOT_FOUND,
                    if id > 0 && u64::from(id) <= last {
                        format!("{id} had to make room for newer ones")
                    } else {
                        format!("there's no {id}")
                    },
                ));
            };
            return Ok(Json(e.full(Some(id))).into_response());
        }
        let mut rows: Vec<_> = all.filter(|(i, _)| *i > after).cloned().collect();
        drop(saved);
        rows.sort_unstable_by_key(|(i, _)| *i);
        let entries: Vec<_> = rows.iter().map(|(i, e)| e.summary(*i)).collect();
        let missing = last.saturating_sub(after) - entries.len() as u64;
        Ok(Json(json!({"entries":entries,"missing":missing})).into_response())
    }

    pub fn stream(self: Arc<Self>, guard: impl Send + 'static) -> Body {
        Body::from_stream(async_stream::stream! {
            // Even an unpolled HTTP body owns the native cancellation guard.
            let _guard = guard;
            let Records::Live(q, wake) = &self.records else { return };
            loop {
                let batch = q.lock().unwrap().take();
                if !batch.entries.is_empty() || batch.error.is_some() {
                    yield batch.encode();
                    if batch.error.is_some() { break }
                } else if tokio::time::timeout(Duration::from_secs(15), wake.notified()).await.is_err() {
                    yield Ok(b"\n".to_vec());
                }
            }
        })
    }
}

#[derive(Clone, Default)]
pub struct Store(Arc<Mutex<HashMap<u32, Arc<Capture>>>>);

impl Store {
    pub fn open(&self, id: u32, filter: Filter, live: bool) {
        let records = if live {
            Records::Live(Mutex::default(), Notify::new())
        } else {
            Records::Saved(Mutex::default())
        };
        self.0
            .lock()
            .unwrap()
            .insert(id, Arc::new(Capture { filter, records }));
    }

    pub fn get(&self, id: u32) -> Result<Arc<Capture>> {
        self.0
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or_else(|| Error(StatusCode::CONFLICT, "recording ended".into()))
    }

    pub fn end_all(&self, status: u16, reason: &str) {
        let ids: Vec<_> = self.0.lock().unwrap().keys().copied().collect();
        for id in ids {
            self.end(id, status, reason.to_owned());
        }
    }

    pub fn end(&self, id: u32, status: u16, reason: String) {
        let old = self.0.lock().unwrap().remove(&id);
        if let Some(c) = old
            && let Records::Live(q, wake) = &c.records
        {
            q.lock().unwrap().error = Some((status, reason));
            wake.notify_one();
        }
    }

    pub fn matches(&self, id: u32, kind: &str, url: &str) -> bool {
        self.get(id).is_ok_and(|c| c.matches(kind, url))
    }

    pub fn publish<'a>(&self, targets: impl IntoIterator<Item = &'a u32>, entry: Entry) {
        let entry = Arc::new(entry);
        for &id in targets {
            if let Ok(c) = self.get(id) {
                c.add(entry.clone());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_and_declared_charsets() {
        let entry = Entry {
            data: Some(Data::decode(
                b"hello".to_vec(),
                "application/octet-stream",
                None,
            )),
            ..Default::default()
        };
        let v = json!(entry.full(Some(3)));
        assert_eq!(v["body"], "aGVsbG8=");
        assert_eq!(v["base64"], true);
        assert_eq!(entry.summary(3)["size"], 5);
        let data = Data::decode(vec![0x80], "text/plain", Some("windows-1252"));
        assert!(matches!(data, Data::Text(s) if s=="€"));
    }

    #[test]
    fn slow_reader_gets_one_loss_report_before_surviving_records() {
        let mut live = Live::default();
        let row = Arc::new(Entry {
            data: Some(Data::Text("x".repeat(1_000_000))),
            ..Default::default()
        });
        for _ in 0..51 {
            live.add(row.clone());
        }
        assert!(live.bytes <= BACKLOG);
        assert_eq!(live.dropped, 2);
        let batch = live.take();
        assert_eq!(batch.dropped, 2);
        assert_eq!(batch.entries.len(), 2);
        assert_eq!(live.take().dropped, 0);
        assert_eq!(live.bytes, live.queue.len() * row.cost());
    }

    #[tokio::test]
    async fn socket_eviction_does_not_displace_saved_responses() {
        let store = Store::default();
        store.open(
            1,
            Filter {
                types: None,
                r#match: None,
            },
            false,
        );
        let capture = store.get(1).unwrap();
        capture.add(Arc::new(Entry::default()));
        let msg = Arc::new(Entry {
            direction: Some("received"),
            ..Default::default()
        });
        for _ in 0..MESSAGES + 2 {
            capture.add(msg.clone());
        }
        let read = |id, after| capture.read(&ReadNetwork { id, after });
        assert!(read(Some(1), None).is_ok());
        assert_eq!(read(Some(2), None).unwrap_err().0, StatusCode::NOT_FOUND);
        let response = read(None, Some(1)).unwrap();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["missing"], 2);
        assert_eq!(v["entries"][0]["id"], 4);
        assert_eq!(v["entries"].as_array().unwrap().len(), MESSAGES);
    }
}
