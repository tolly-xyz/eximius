//! One reader and one writer per native port. Dropping a pending HTTP future
//! (including a response body) also releases its slot in the extension.
use crate::{capture::Store, traffic::Traffic};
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
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};
use zatypota_api::Command;

#[derive(Deserialize)]
struct TrafficMessage {
    traffic: crate::traffic::Order,
}

const MAX_CALLS: usize = 128;

#[derive(Debug)]
pub enum Failure {
    Busy,
    TooLarge,
    Timeout,
    Closed,
    Encode(serde_json::Error),
}

#[derive(Deserialize)]
pub struct Reply {
    pub id: u32,
    pub status: u16,
    pub r#type: String,
    pub body: String,
    #[serde(default)]
    pub base64: bool,
    #[serde(default)]
    pub more: bool,
    pub capture: Option<u32>,
}

#[derive(Deserialize)]
struct ProgressMessage {
    id: u32,
    progress: Progress,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub tab_id: u32,
    pub running: bool,
}

struct Route {
    replies: mpsc::Sender<Reply>,
    progress: Option<mpsc::Sender<Progress>>,
}

type Pending = Arc<Mutex<HashMap<u32, Route>>>;

fn progress(pending: &Pending, message: ProgressMessage) {
    let routes = pending.lock().unwrap();
    if let Some(tx) = routes.get(&message.id).and_then(|r| r.progress.as_ref()) {
        let _ = tx.try_send(message.progress);
    }
}
pub type Writer = mpsc::Sender<Vec<u8>>;
pub struct Bridge {
    out: Writer,
    pending: Pending,
    seq: AtomicU32,
    pub captures: Store,
    slots: Arc<Semaphore>,
}

pub struct Call {
    permit: Option<OwnedSemaphorePermit>,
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
            // Keep a stalled writer from accumulating unbounded cancellation tasks.
            let permit = self.permit.take();
            tokio::spawn(async move {
                let _permit = permit;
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

fn dispatch(pending: &Pending, reply: Reply) {
    let id = reply.id;
    let mut calls = pending.lock().unwrap();
    let Some(tx) = calls.get(&id) else { return }; // already cancelled
    match tx.replies.try_send(reply) {
        Ok(()) => return,
        Err(mpsc::error::TrySendError::Closed(_)) => (),
        Err(mpsc::error::TrySendError::Full(_)) => {
            // Only one reply is allowed per request or explicit stream pull.
            // Close this route so a stream cannot wait for an already lost part.
            eprintln!("native protocol violation: extra reply for call {id}");
        }
    }
    calls.remove(&id);
}

fn read_loop(pending: Pending, mut traffic: Option<Traffic>) -> anyhow::Result<()> {
    let mut input = io::stdin().lock();
    loop {
        let mut header = [0; 4];
        input.read_exact(&mut header)?;
        let len = u32::from_ne_bytes(header) as usize;
        anyhow::ensure!(len <= 64 * 1024 * 1024, "oversized native response");
        let mut buf = vec![0; len];
        input.read_exact(&mut buf)?;
        if let Ok(reply) = serde_json::from_slice::<Reply>(&buf) {
            dispatch(&pending, reply);
        } else if let Ok(message) = serde_json::from_slice::<ProgressMessage>(&buf) {
            progress(&pending, message);
        } else if let Some(t) = &mut traffic
            && let Ok(message) = serde_json::from_slice::<TrafficMessage>(&buf)
        {
            t.order(message.traffic, len as u32);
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
                slots: Arc::new(Semaphore::new(MAX_CALLS)),
            },
            push,
        ))
    }

    pub async fn send(&self, req: &mut zatypota_api::Request) -> Result<(Reply, Call), Failure> {
        self.execute(req, None).await
    }

    pub async fn detached(
        &self,
        req: &mut zatypota_api::Request,
        report: impl Fn(Progress),
    ) -> Result<Reply, Failure> {
        // A job reports its tab and then its start, independently of the reply.
        let (tx, mut updates) = mpsc::channel(8);
        let mut execution = std::pin::pin!(self.execute(req, Some(tx)));
        loop {
            tokio::select! {
                Some(update) = updates.recv() => report(update),
                result = &mut execution => {
                    // The native reader can enqueue both updates and a reply
                    // before this task gets another turn.
                    while let Ok(update) = updates.try_recv() { report(update); }
                    return result.map(|(reply, _call)| reply);
                }
            }
        }
    }

    async fn execute(
        &self,
        req: &mut zatypota_api::Request,
        progress: Option<mpsc::Sender<Progress>>,
    ) -> Result<(Reply, Call), Failure> {
        let permit = self
            .slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| Failure::Busy)?;
        let id = self.seq.fetch_add(1, Ordering::Relaxed);
        req.id = id;
        let bytes = serde_json::to_vec(req).map_err(Failure::Encode)?;
        if bytes.len() > 1024 * 1024 {
            return Err(Failure::TooLarge);
        }
        let (tx, rx) = mpsc::channel(1);
        self.pending.lock().unwrap().insert(
            id,
            Route {
                replies: tx,
                progress,
            },
        );
        let filter = match &req.command {
            Command::Start(filter) | Command::Follow(filter) => Some(filter),
            Command::Open(open) => open.capture.as_ref(),
            _ => None,
        };
        let mut call = Call {
            permit: Some(permit),
            id,
            out: self.out.clone(),
            pending: self.pending.clone(),
            rx,
            done: true, // Nothing to cancel until the message is queued.
            capture: filter.map(|filter| {
                self.captures.open(
                    id,
                    filter.clone(),
                    matches!(req.command, Command::Follow(_)),
                );
                self.captures.clone()
            }),
        };
        self.out.send(bytes).await.map_err(|_| Failure::Closed)?;
        call.done = false;
        let r = match req.timeout {
            Some(ms) => {
                tokio::time::timeout(Duration::from_millis(u64::from(ms) + 2000), call.rx.recv())
                    .await
                    .map_err(|_| Failure::Timeout)?
            }
            None => call.rx.recv().await,
        }
        .ok_or(Failure::Closed)?;
        call.done = !r.more;
        if r.status == 200 && matches!(req.command, Command::Start(_) | Command::Open(_)) {
            // A saved recording belongs to the tab until stop, replacement or detach.
            call.capture = None;
        }
        Ok((r, call))
    }
}

impl Call {
    pub async fn next(&mut self) -> io::Result<Reply> {
        let closed = || io::Error::other("native reply channel closed");
        if self.rx.is_closed() {
            return Err(closed());
        }
        let next = json!({"id": self.id, "next": true});
        self.out
            .send(next.to_string().into_bytes())
            .await
            .map_err(|_| closed())?;
        let reply = self.rx.recv().await.ok_or_else(closed)?;
        self.done = !reply.more;
        Ok(reply)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::response::respond;
    use zatypota_api::Request;

    fn reply(id: u32) -> Reply {
        Reply {
            id,
            status: 200,
            r#type: "application/x-ndjson".into(),
            body: String::new(),
            more: true,
            base64: false,
            capture: None,
        }
    }

    #[test]
    fn extra_reply_closes_only_the_offending_route() {
        let pending = Pending::default();
        let (tx, mut rx) = mpsc::channel(1);
        let (other, mut good) = mpsc::channel(1);
        let (cancelled, gone) = mpsc::channel(1);
        drop(gone);
        pending
            .lock()
            .unwrap()
            .extend([(1, tx), (2, other), (3, cancelled)].map(|(id, replies)| {
                (
                    id,
                    Route {
                        replies,
                        progress: None,
                    },
                )
            }));
        dispatch(&pending, reply(1));
        dispatch(&pending, reply(1));
        dispatch(&pending, reply(3));
        dispatch(&pending, reply(3));
        dispatch(&pending, reply(2));
        assert_eq!(rx.try_recv().unwrap().id, 1);
        assert!(rx.is_closed());
        assert_eq!(good.try_recv().unwrap().id, 2);
        assert!(!good.is_closed());
        assert_eq!(pending.lock().unwrap().len(), 1);
    }

    fn request() -> Request {
        Request {
            id: 0,
            tab: None,
            timeout: Some(1000),
            background: false,
            explicit: false,
            read: true,
            command: Command::Tabs,
        }
    }

    fn fixture() -> (Bridge, mpsc::Receiver<Vec<u8>>) {
        let (out, writer) = mpsc::channel(1);
        (
            Bridge {
                out,
                pending: Pending::default(),
                seq: AtomicU32::new(1),
                captures: Store::default(),
                slots: Arc::new(Semaphore::new(1)),
            },
            writer,
        )
    }

    #[tokio::test]
    async fn progress_and_reply_are_independent_without_deadline() {
        let (bridge, mut writer) = fixture();
        let mut req = request();
        req.timeout = None;
        req.background = true;
        let seen = Mutex::new(Vec::new());
        let (result, ()) = tokio::join!(
            bridge.detached(&mut req, |p| {
                seen.lock().unwrap().push((p.tab_id, p.running));
            }),
            async {
                let sent: Request = serde_json::from_slice(&writer.recv().await.unwrap()).unwrap();
                assert_eq!(sent.timeout, None);
                // A zero deadline with the transport grace period would expire.
                tokio::time::sleep(Duration::from_millis(2050)).await;
                // An extra setup update must not crowd out the running event.
                for (id, running) in [
                    (99, true),
                    (sent.id, false),
                    (sent.id, false),
                    (sent.id, true),
                ] {
                    progress(
                        &bridge.pending,
                        ProgressMessage {
                            id,
                            progress: Progress { tab_id: 7, running },
                        },
                    );
                }
                dispatch(
                    &bridge.pending,
                    Reply {
                        more: false,
                        ..reply(sent.id)
                    },
                );
            }
        );
        assert_eq!(result.unwrap().id, 1);
        assert_eq!(
            seen.into_inner().unwrap(),
            [(7, false), (7, false), (7, true)]
        );
        assert!(writer.is_empty());
        assert_eq!(bridge.slots.available_permits(), 1);
    }

    #[tokio::test]
    async fn job_owns_call_after_submit_and_follow_are_dropped() {
        use crate::{App, jobs};
        use axum::body::to_bytes;
        let (bridge, mut writer) = fixture();
        let app = Arc::new(App {
            bridge,
            jobs: jobs::JobStore::default(),
            token: String::new(),
            dir: Default::default(),
            push: None,
            launch: serde_json::from_value(json!({
                "browser":"test", "plugins":"", "user_data_dir":"", "flags":[],
                "headless":true, "port":0, "network":false
            }))
            .unwrap(),
        });
        let get = |path: &str| {
            jobs::handle(&app, "GET", path, &[], None)
                .unwrap()
                .into_body()
        };
        for cancel in [false, true] {
            drop(
                jobs::handle(
                    &app,
                    "POST",
                    "/jobs",
                    br#"{"kind":"eval","expression":"private()"}"#,
                    None,
                )
                .unwrap(),
            );
            let bytes = to_bytes(get("/jobs"), 4096).await.unwrap();
            assert!(!std::str::from_utf8(&bytes).unwrap().contains("private"));
            let jobs: Vec<zatypota_api::JobSummary> = serde_json::from_slice(&bytes).unwrap();
            let path = format!("/jobs/{}", jobs.last().unwrap().id);
            drop(get(&format!("{path}/follow")));
            let sent: Request = serde_json::from_slice(&writer.recv().await.unwrap()).unwrap();
            assert!(sent.background);
            assert_eq!(sent.timeout, None);
            let id = sent.id;
            let follower = get(&format!("{path}/follow"));
            if cancel {
                jobs::handle(&app, "POST", &format!("{path}/cancel"), &[], None).unwrap();
                let msg: serde_json::Value =
                    serde_json::from_slice(&writer.recv().await.unwrap()).unwrap();
                assert_eq!(msg, json!({"id":id,"cancel":true}));
            } else {
                progress(
                    &app.bridge.pending,
                    serde_json::from_value(json!({
                        "id":id, "progress":{"tabId":3,"running":true}
                    }))
                    .unwrap(),
                );
                dispatch(
                    &app.bridge.pending,
                    Reply {
                        more: false,
                        body: "null".into(),
                        r#type: "application/json".into(),
                        ..reply(id)
                    },
                );
            }
            let events = to_bytes(follower, 4096).await.unwrap();
            let terminal = std::str::from_utf8(&events)
                .unwrap()
                .lines()
                .last()
                .unwrap();
            assert!(terminal.contains(if cancel { "cancelled" } else { "succeeded" }));
            if !cancel {
                assert_eq!(
                    to_bytes(get(&format!("{path}/result")), 10).await.unwrap(),
                    "null"
                );
            }
            assert_eq!(app.bridge.slots.available_permits(), 1);
        }
    }

    #[tokio::test]
    async fn streaming_body_owns_slot_until_cancellation_is_queued() {
        let (bridge, mut writer) = fixture();
        let (response, ()) = tokio::join!(respond(&bridge, request()), async {
            let sent: Request = serde_json::from_slice(&writer.recv().await.unwrap()).unwrap();
            dispatch(&bridge.pending, reply(sent.id));
        });
        let response = response.unwrap();
        let error = respond(&bridge, request()).await.unwrap_err();
        assert_eq!(error.0.as_u16(), 503);
        assert!(writer.is_empty());
        assert_eq!(bridge.pending.lock().unwrap().len(), 1);

        // Keep stdout full so repeated disconnects cannot create unlimited
        // queued cancel tasks. Even an unpolled body must cancel on drop.
        bridge.out.try_send(vec![]).unwrap();
        drop(response);
        assert!(bridge.pending.lock().unwrap().is_empty());
        assert_eq!(bridge.slots.available_permits(), 0);
        writer.recv().await.unwrap();
        let cancel: serde_json::Value =
            serde_json::from_slice(&writer.recv().await.unwrap()).unwrap();
        assert_eq!(cancel, json!({"id":1,"cancel":true}));
        assert_eq!(bridge.slots.available_permits(), 1);
    }

    #[tokio::test]
    async fn abort_before_enqueue_needs_no_cancel() {
        let (bridge, mut writer) = fixture();
        bridge.out.try_send(vec![]).unwrap();
        {
            let mut req = request();
            let mut send = std::pin::pin!(bridge.send(&mut req));
            assert!(futures_util::poll!(&mut send).is_pending());
        }
        writer.recv().await.unwrap();
        tokio::task::yield_now().await;
        assert!(writer.is_empty());
        assert!(bridge.pending.lock().unwrap().is_empty());
        assert_eq!(bridge.slots.available_permits(), 1);
    }
}
