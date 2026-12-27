//! Profile-local jobs. Only the execution task owns the native call.
use crate::{
    App, Error, Result,
    bridge::{Progress, Reply},
    response, routes,
};
use axum::{
    Json,
    body::{Body, Bytes},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{oneshot, watch};
use zatypota_api::{ApiError, JobDetail, JobKind, JobState, JobSummary};

const ACTIVE: usize = 16;
const RETAINED: usize = 100;
const RESULT: usize = 4 << 20;
const TOTAL: usize = 32 << 20;

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Default)]
pub struct JobStore(Mutex<Registry>);

#[derive(Default)]
struct Registry {
    jobs: Vec<Job>,
    sequence: u64,
}

struct Job {
    detail: JobDetail,
    // A bounded history (accepted, tab, running, terminal) keeps even slow
    // subscribers from missing a transition when watch coalesces writes.
    events: watch::Sender<Vec<JobSummary>>,
    cancel: Option<oneshot::Sender<()>>,
    result: Option<Bytes>,
    completed: Option<u64>,
}

impl Job {
    fn publish(&self) {
        self.events
            .send_modify(|events| events.push(self.detail.summary.clone()));
    }

    fn bytes(&self) -> usize {
        self.result.as_ref().map_or(0, Bytes::len)
            + self.detail.error.as_ref().map_or(0, |e| e.error.len())
    }

    fn result(&self) -> Result<Response> {
        if let Some(error) = &self.detail.error {
            return Err(Error(
                StatusCode::from_u16(error.status)?,
                error.error.clone(),
            ));
        }
        let bytes = self.result.clone().ok_or_else(|| {
            Error(
                StatusCode::CONFLICT,
                if self.detail.summary.state == JobState::Cancelled {
                    "job cancelled"
                } else {
                    "job still active"
                }
                .into(),
            )
        })?;
        Ok(Response::builder()
            .header("content-type", "application/json")
            .body(Body::from(bytes))?)
    }
}

impl Registry {
    fn find(&mut self, id: &str) -> Result<&mut Job> {
        self.jobs
            .iter_mut()
            .find(|j| j.detail.summary.id == id)
            .ok_or_else(|| Error(StatusCode::NOT_FOUND, "unknown job".into()))
    }

    fn register(
        &mut self,
        kind: JobKind,
        label: String,
    ) -> Result<(JobSummary, oneshot::Receiver<()>)> {
        if self.jobs.iter().filter(|j| j.completed.is_none()).count() >= ACTIVE {
            return Err(Error(
                StatusCode::TOO_MANY_REQUESTS,
                "too many active jobs".into(),
            ));
        }
        let summary = JobSummary {
            id: zatypota_common::random()?,
            kind,
            label,
            state: JobState::Pending,
            created_at: now(),
            tab_id: None,
            started_at: None,
            finished_at: None,
            error_status: None,
        };
        let (cancel, rx) = oneshot::channel();
        self.jobs.push(Job {
            detail: JobDetail {
                summary: summary.clone(),
                error: None,
            },
            events: watch::Sender::new(vec![summary.clone()]),
            cancel: Some(cancel),
            result: None,
            completed: None,
        });
        self.evict();
        Ok((summary, rx))
    }

    fn progress(&mut self, id: &str, update: Progress) {
        let Ok(job) = self.find(id) else { return };
        let summary = &mut job.detail.summary;
        if summary.state != JobState::Pending {
            return;
        }
        if update.running {
            summary.state = JobState::Running;
            summary.started_at = Some(now());
        } else if summary.tab_id.is_some() {
            return;
        }
        summary.tab_id = Some(update.tab_id);
        job.publish();
    }

    // Cancellation and completion compete under the same lock.
    fn finish(&mut self, id: &str, outcome: Option<Result<Bytes>>) -> Result<JobDetail> {
        let sequence = self.sequence;
        let job = self.find(id)?;
        let summary = &mut job.detail.summary;
        if summary.state.terminal() {
            return Ok(job.detail.clone());
        }
        let outcome = match outcome {
            Some(Ok(_)) if summary.state != JobState::Running => Some(Err(Error::closed())),
            other => other,
        };
        summary.state = match outcome {
            None => {
                if let Some(cancel) = job.cancel.take() {
                    let _ = cancel.send(());
                }
                JobState::Cancelled
            }
            Some(Ok(bytes)) => {
                job.result = Some(bytes);
                JobState::Succeeded
            }
            Some(Err(Error(status, error))) => {
                summary.error_status = Some(status.as_u16());
                job.detail.error = Some(ApiError {
                    status: status.as_u16(),
                    error,
                });
                JobState::Failed
            }
        };
        summary.finished_at = Some(now());
        job.completed = Some(sequence);
        job.publish();
        let detail = job.detail.clone();
        self.sequence += 1;
        self.evict();
        Ok(detail)
    }

    fn evict(&mut self) {
        while self.jobs.len() > RETAINED || self.jobs.iter().map(Job::bytes).sum::<usize>() > TOTAL
        {
            let Some((_, oldest)) = self
                .jobs
                .iter()
                .enumerate()
                .filter_map(|(i, job)| Some((job.completed?, i)))
                .min()
            else {
                break;
            };
            self.jobs.remove(oldest);
        }
    }
}

fn output(reply: Reply) -> Result<Bytes> {
    if reply.body.len() > RESULT {
        return Err(Error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "job output exceeds 4 MiB".into(),
        ));
    }
    if reply.more || reply.base64 || reply.capture.is_some() || reply.r#type != "application/json" {
        return Err(Error::closed());
    }
    if reply.status != 200 {
        let status = StatusCode::from_u16(reply.status).map_err(|_| Error::closed())?;
        if !status.is_client_error() && !status.is_server_error() {
            return Err(Error::closed());
        }
        let error: ApiError = serde_json::from_str(&reply.body).map_err(|_| Error::closed())?;
        return Err(Error(status, error.error));
    }
    serde_json::from_str::<&serde_json::value::RawValue>(&reply.body)
        .map_err(|_| Error::closed())?;
    Ok(reply.body.into())
}

fn follow(job: &Job) -> Result<Response> {
    let mut rx = job.events.subscribe();
    let mut index = rx.borrow().len() - 1;
    let stream = async_stream::stream! {
        loop {
            let ready = rx.borrow_and_update()[index..].to_vec();
            for job in ready {
                index += 1;
                let done = job.state.terminal();
                yield Ok::<_, std::convert::Infallible>(format!("{}\n", serde_json::json!({"job":job})));
                if done { return }
            }
            match tokio::time::timeout(Duration::from_secs(15), rx.changed()).await {
                Err(_) => yield Ok("\n".into()),
                Ok(Err(_)) => break,
                Ok(Ok(())) => {}
            }
        }
    };
    Ok(Response::builder()
        .header("content-type", "application/x-ndjson")
        .body(Body::from_stream(stream))?)
}

pub fn handle(
    app: &Arc<App>,
    method: &str,
    path: &str,
    body: &[u8],
    timeout: Option<u32>,
) -> Result<Response> {
    if method == "POST" && path == "/jobs" {
        let (mut request, kind, label) = routes::job(app, serde_json::from_slice(body)?, timeout)?;
        let (summary, cancel) = app.jobs.0.lock().unwrap().register(kind, label)?;
        let app = app.clone();
        let id = summary.id.clone();
        tokio::spawn(async move {
            let report = |update| app.jobs.0.lock().unwrap().progress(&id, update);
            let result = tokio::select! {
                biased;
                _ = cancel => return,
                response = app.bridge.detached(&mut request, report) =>
                    response.map_err(response::transport_error).and_then(output),
            };
            let _ = app.jobs.0.lock().unwrap().finish(&id, Some(result));
        });
        return Ok(Json(summary).into_response());
    }
    let mut registry = app.jobs.0.lock().unwrap();
    let parts = path.split('/').collect::<Vec<_>>();
    match (method, parts.as_slice()) {
        ("GET", ["", "jobs"]) => Ok(Json(
            registry
                .jobs
                .iter()
                .map(|j| &j.detail.summary)
                .collect::<Vec<_>>(),
        )
        .into_response()),
        ("GET", ["", "jobs", id]) => Ok(Json(&registry.find(id)?.detail).into_response()),
        ("GET", ["", "jobs", id, "follow"]) => follow(registry.find(id)?),
        ("GET", ["", "jobs", id, "result"]) => registry.find(id)?.result(),
        ("POST", ["", "jobs", id, "cancel"]) => {
            Ok(Json(registry.finish(id, None)?).into_response())
        }
        _ => Err(Error(StatusCode::NOT_FOUND, "unknown jobs route".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use JobState::*;

    fn add(store: &mut Registry) -> String {
        store.register(JobKind::Eval, "eval".into()).unwrap().0.id
    }

    fn start(store: &mut Registry, id: &str) {
        store.progress(
            id,
            Progress {
                tab_id: 8,
                running: true,
            },
        );
    }

    #[test]
    fn terminal_state_wins_both_races() {
        let mut store = Registry::default();
        for running in [false, true] {
            let (job, mut cancel) = store.register(JobKind::Eval, "eval".into()).unwrap();
            if running {
                start(&mut store, &job.id);
            }
            let cancelled = store.finish(&job.id, None).unwrap();
            cancel.try_recv().unwrap();
            start(&mut store, &job.id);
            for outcome in [
                Some(Ok(Bytes::from_static(b"null"))),
                Some(Err(Error::closed())),
                None,
            ] {
                let detail = store.finish(&job.id, outcome).unwrap();
                assert_eq!(detail.summary.state, Cancelled);
                assert_eq!(detail.summary.finished_at, cancelled.summary.finished_at);
                assert_eq!(detail.summary.started_at.is_some(), running);
                assert!(detail.error.is_none());
                assert_eq!(
                    store.find(&job.id).unwrap().result().unwrap_err().0,
                    StatusCode::CONFLICT
                );
            }
            let id = add(&mut store);
            if running {
                start(&mut store, &id);
            }
            store
                .finish(&id, Some(Ok(Bytes::from_static(b"null"))))
                .unwrap();
            assert_eq!(
                store.finish(&id, None).unwrap().summary.state,
                if running { Succeeded } else { Failed }
            );
        }
    }

    #[test]
    fn eviction_stops_when_only_active_jobs_remain() {
        let mut store = Registry::default();
        // Simulate a retention limit smaller than the active limit.
        for _ in 0..=RETAINED {
            let mut active = Registry::default();
            add(&mut active);
            store.jobs.extend(active.jobs);
        }
        store.evict();
        assert_eq!(store.jobs.len(), RETAINED + 1);
    }

    #[test]
    fn cap_and_completion_order() {
        let mut store = Registry::default();
        let ids = (0..ACTIVE).map(|_| add(&mut store)).collect::<Vec<_>>();
        assert_eq!(
            store.register(JobKind::Eval, "eval".into()).unwrap_err().0,
            StatusCode::TOO_MANY_REQUESTS
        );
        start(&mut store, &ids[0]);
        for id in ids[2..].iter().rev() {
            store.finish(id, None).unwrap();
        }
        for _ in ACTIVE..=RETAINED {
            let id = add(&mut store);
            store.finish(&id, None).unwrap();
        }
        assert_eq!(store.jobs.len(), RETAINED);
        assert!(store.find(ids.last().unwrap()).is_err());
        for id in &ids[..ACTIVE - 1] {
            assert!(store.find(id).is_ok());
        }
    }

    #[tokio::test]
    async fn subscribers_keep_transitions_after_byte_eviction() {
        let mut store = Registry::default();
        let id = add(&mut store);
        let first = follow(store.find(&id).unwrap()).unwrap();
        store.progress(
            &id,
            Progress {
                tab_id: 8,
                running: false,
            },
        );
        let second = follow(store.find(&id).unwrap()).unwrap();
        start(&mut store, &id);
        store
            .finish(
                &id,
                Some(Err(Error(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "secret".into(),
                ))),
            )
            .unwrap();
        let bytes = Bytes::from(vec![b' '; RESULT]);
        for _ in 0..TOTAL / RESULT {
            let next = add(&mut store);
            start(&mut store, &next);
            store.finish(&next, Some(Ok(bytes.clone()))).unwrap();
        }
        assert!(store.find(&id).is_err());
        for (response, count) in [(first, 4), (second, 3)] {
            let body = axum::body::to_bytes(response.into_body(), 8192)
                .await
                .unwrap();
            let text = std::str::from_utf8(&body).unwrap();
            assert!(!text.contains("secret"));
            let events: Vec<serde_json::Value> = text
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            assert_eq!(events.len(), count);
            assert_eq!(events[count - 2]["job"]["state"], "running");
            assert_eq!(events[count - 1]["job"]["error_status"], 422);
        }
    }
}
