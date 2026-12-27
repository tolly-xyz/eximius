//! One reader and one writer per native port. Dropping a pending HTTP future
//! (including a response body) also releases its slot in the extension.
use crate::{Error, Result, capture::Store, traffic::Traffic};
use axum::{body::Body, http::StatusCode, response::Response};
use base64::{Engine, prelude::BASE64_STANDARD};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::HashMap,
    io::{self, Read, Write},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
    time::Duration,
};
use tokio::sync::mpsc;
use zatypota_api::Command;

#[derive(Deserialize)]
struct TrafficMessage {
    traffic: crate::traffic::Order,
}

#[derive(Deserialize)]
struct Reply {
    id: u32,
    status: u16,
    r#type: String,
    body: String,
    #[serde(default)]
    base64: bool,
    #[serde(default)]
    more: bool,
    capture: Option<u32>,
}

type Pending = Arc<Mutex<HashMap<u32, mpsc::Sender<Reply>>>>;
pub type Writer = mpsc::Sender<Vec<u8>>;
pub struct Bridge {
    out: Writer,
    pending: Pending,
    seq: AtomicU32,
    captures: Store,
}

struct Call {
    id: u32,
    pending: Pending,
    out: Writer,
    rx: mpsc::Receiver<Reply>,
    done: bool,
    capture: Option<Store>,
}

impl Drop for Call {
    fn drop(&mut self) {
        self.pending.lock().unwrap().remove(&self.id);
        if let Some(store) = &self.capture {
            store.end(self.id, 409, "capture cancelled".into());
        }
        if !self.done {
            let out = self.out.clone();
            let msg = json!({"id":self.id,"cancel":true}).to_string().into_bytes();
            tokio::spawn(async move {
                let _ = out.send(msg).await;
            });
        }
    }
}

fn write(out: &mut impl Write, msg: &[u8]) -> io::Result<()> {
    out.write_all(&(msg.len() as u32).to_ne_bytes())?;
    out.write_all(msg)?;
    out.flush()
}

fn write_loop(mut rx: mpsc::Receiver<Vec<u8>>) -> io::Result<()> {
    let mut out = io::stdout().lock();
    while let Some(msg) = rx.blocking_recv() {
        write(&mut out, &msg)?;
    }
    Ok(())
}

fn read_loop(pending: Pending, traffic: Option<Traffic>) -> anyhow::Result<()> {
    let mut input = io::stdin().lock();
    loop {
        let mut header = [0; 4];
        input.read_exact(&mut header)?;
        let len = u32::from_ne_bytes(header) as usize;
        anyhow::ensure!(len <= 64 * 1024 * 1024, "oversized native response");
        let mut buf = vec![0; len];
        input.read_exact(&mut buf)?;
        if let Ok(reply) = serde_json::from_slice::<Reply>(&buf) {
            if let Some(tx) = pending.lock().unwrap().get(&reply.id) {
                let _ = tx.try_send(reply);
            }
        } else if let Some(t) = &traffic
            && let Ok(message) = serde_json::from_slice::<TrafficMessage>(&buf)
        {
            t.order(message.traffic);
        } else {
            eprintln!("ignoring invalid native message ({len} bytes)");
        }
    }
}

impl Bridge {
    pub fn start(
        port: u16,
        dir: &std::path::Path,
        network: bool,
        shutdown: mpsc::Sender<()>,
    ) -> anyhow::Result<(Self, Option<crate::traffic::Push>)> {
        let (out, rx) = mpsc::channel(64);
        let pending = Pending::default();
        let captures = Store::default();
        let traffic = if network {
            Some(Traffic::start(dir, out.clone(), captures.clone())?)
        } else {
            None
        };
        let mut message = json!({"listening":port});
        let push = traffic.as_ref().map(|t| t.push.clone());
        if let Some(path) = &push {
            message["push"] = json!(path.path);
        }
        out.try_send(serde_json::to_vec(&message)?)?;
        let writer_closed = shutdown.clone();
        std::thread::spawn(move || {
            let _ = write_loop(rx);
            let _ = writer_closed.try_send(());
        });
        let reader = pending.clone();
        std::thread::spawn(move || {
            let _ = read_loop(reader, traffic);
            let _ = shutdown.try_send(());
        });
        Ok((
            Self {
                out,
                pending,
                seq: AtomicU32::new(1),
                captures,
            },
            push,
        ))
    }

    pub async fn send(&self, mut req: zatypota_api::Request) -> Result<Response> {
        let id = self.seq.fetch_add(1, Ordering::Relaxed);
        req.id = id;
        let bytes = serde_json::to_vec(&req)?;
        if bytes.len() > 1024 * 1024 {
            return Err(Error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "request is too big for native messaging".into(),
            ));
        }
        let (tx, rx) = mpsc::channel(1);
        self.pending.lock().unwrap().insert(id, tx);
        let filter = match &req.command {
            Command::Start(filter) | Command::Follow(filter) => Some(filter),
            Command::Open(open) => open.capture.as_ref(),
            _ => None,
        };
        let mut call = Call {
            id,
            out: self.out.clone(),
            pending: self.pending.clone(),
            rx,
            done: false,
            capture: filter.map(|filter| {
                self.captures.open(
                    id,
                    filter.clone(),
                    matches!(req.command, Command::Follow(_)),
                );
                self.captures.clone()
            }),
        };
        self.out.send(bytes).await.map_err(|_| Error::closed())?;
        let r = tokio::time::timeout(
            Duration::from_millis(req.timeout as u64 + 2000),
            call.rx.recv(),
        )
        .await
        .map_err(|_| {
            Error(
                StatusCode::GATEWAY_TIMEOUT,
                "the extension didn't answer in time".into(),
            )
        })?
        .ok_or_else(Error::closed)?;
        call.done = !r.more;
        if r.status == 200 && matches!(req.command, Command::Start(_) | Command::Open(_)) {
            // A saved recording belongs to the tab until stop, replacement or detach.
            call.capture = None;
        }
        let body = if let Some(capture) = r.capture {
            let data = self.captures.get(capture)?;
            match req.command {
                Command::Network(query) => return data.read(&query),
                Command::Follow(_) if capture == id && r.more => data.stream(call),
                _ => return Err(Error::closed()),
            }
        } else if r.more {
            Body::from_stream(parts(call))
        } else if r.base64 {
            Body::from(BASE64_STANDARD.decode(r.body)?)
        } else {
            Body::from(r.body)
        };
        Ok(Response::builder()
            .status(r.status)
            .header("content-type", r.r#type)
            .body(body)?)
    }
}

fn parts(mut call: Call) -> impl futures_util::Stream<Item = io::Result<String>> {
    async_stream::try_stream! {
        loop {
            let next = json!({"id":call.id, "next":true});
            call.out.send(next.to_string().into_bytes()).await.map_err(io::Error::other)?;
            let reply = loop {
                match tokio::time::timeout(Duration::from_secs(15), call.rx.recv()).await {
                    Err(_) => yield "\n".into(),
                    Ok(value) => break value.ok_or_else(|| io::Error::other("native port closed"))?,
                }
            };
            call.done = !reply.more;
            if !reply.body.is_empty() {
                yield reply.body;
            }
            if call.done { break }
        }
    }
}
