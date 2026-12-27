mod bridge;
mod capture;
mod jobs;
mod response;
mod routes;
mod traffic;
use anyhow::Context;
use axum::{
    Json,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
    response::{IntoResponse, Response},
};
use hyper::{body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use serde_json::json;
use std::{io, path::PathBuf, sync::Arc};
use subtle::ConstantTimeEq;
use zatypota_common::{Launch, plugins};
struct App {
    dir: PathBuf,
    launch: Launch,
    token: String,
    bridge: bridge::Bridge,
    jobs: jobs::JobStore,
    push: Option<traffic::Push>,
}

#[derive(Debug)]
struct Error(StatusCode, String);
type Result<T> = std::result::Result<T, Error>;
impl Error {
    fn closed() -> Self {
        Self(
            StatusCode::BAD_GATEWAY,
            "couldn't reach the extension".into(),
        )
    }
}

impl<E: Into<anyhow::Error>> From<E> for Error {
    fn from(e: E) -> Self {
        Self(StatusCode::BAD_REQUEST, e.into().to_string())
    }
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (
            self.0,
            Json(json!({"status":self.0.as_u16(),"error":self.1})),
        )
            .into_response()
    }
}

fn authorized(req: &Request<Incoming>, token: &str) -> io::Result<bool> {
    let h = req.headers();
    let local = h
        .get("host")
        .and_then(|s| s.to_str().ok())
        .and_then(|s| s.parse::<axum::http::uri::Authority>().ok())
        .is_some_and(|v| v.host().eq_ignore_ascii_case("localhost") || v.host() == "127.0.0.1");
    if !local
        || h.get_all("host").iter().count() != 1
        || h.contains_key("origin")
        || h.contains_key("sec-fetch-site")
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(h.get("authorization")
        .and_then(|s| s.to_str().ok())
        .and_then(|s| s.split_once(' '))
        .is_some_and(|(scheme, key)| {
            scheme.eq_ignore_ascii_case("bearer")
                && bool::from(token.as_bytes().ct_eq(key.as_bytes()))
        }))
}

async fn handle(app: &Arc<App>, req: Request<Incoming>) -> Result<Response> {
    let (parts, body) = req.into_parts();
    let method = parts.method.as_str();
    let path = parts.uri.path();
    let query = routes::Query::new(parts.uri.query().unwrap_or(""));
    let timeout = query.timeout()?;
    match (method, path) {
        ("GET", "/") => {
            return Ok(Json(zatypota_api::Status {
                name: "zatypota".into(),
                version: env!("CARGO_PKG_VERSION").into(),
                browser_pid: rustix::process::getppid()
                    .map(|p| p.as_raw_nonzero().get())
                    .unwrap_or(0),
                network: app.launch.network,
            })
            .into_response());
        }
        ("GET", "/plugins") => return Ok(Json(plugins::all(&app.launch.plugins)?).into_response()),
        _ => {}
    }
    let body = to_bytes(Body::new(body), 900 * 1024).await.map_err(|_| {
        Error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "request body is over 900 KiB".into(),
        )
    })?;
    if path == "/jobs" || path.starts_with("/jobs/") {
        return jobs::handle(app, method, path, &body, timeout);
    }
    let request = routes::parse(app, method, path, query, &body, timeout.unwrap_or(30000))?;
    let start = std::time::Instant::now();
    let res = response::respond(&app.bridge, request).await?;
    eprintln!(
        "{method} {path} {} {}ms",
        res.status(),
        start.elapsed().as_millis()
    );
    Ok(res)
}

async fn serve(app: Arc<App>, req: Request<Incoming>) -> io::Result<Response> {
    if let Some(push) = &app.push
        && push.path == req.uri().path()
        && req.method() == "GET"
    {
        return Ok(push.response());
    }
    if !authorized(&req, &app.token)? {
        return Ok((
            [(axum::http::header::CONNECTION, "close")],
            Error(StatusCode::UNAUTHORIZED, "unauthorized".into()),
        )
            .into_response());
    }
    Ok(handle(&app, req)
        .await
        .unwrap_or_else(IntoResponse::into_response))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> anyhow::Result<()> {
    let dir = std::env::var_os("ZATY_PROFILE_DIR").map(PathBuf::from);
    if let Err(error) = host(dir.clone()).await {
        let reason = format!("{error:#}");
        if let Some(dir) = dir {
            let _ = zatypota_common::atomic(&dir.join("failure"), &reason);
        }
        return Err(error);
    }
    Ok(())
}

async fn host(dir: Option<PathBuf>) -> anyhow::Result<()> {
    let dir = dir.context("this browser wasn't started with zaty open")?;
    let launch: Launch = serde_json::from_slice(
        &std::fs::read(dir.join("launch.json")).context("couldn't read launch.json")?,
    )?;
    let token = zatypota_common::secret(&dir.join("token"))?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", launch.port)).await?;
    let (shutdown, mut closed) = tokio::sync::mpsc::channel(1);
    let (bridge, push) = bridge::Bridge::start(launch.port, &dir, launch.network, shutdown)?;
    let app = Arc::new(App {
        dir,
        launch,
        token,
        bridge,
        jobs: jobs::JobStore::default(),
        push,
    });
    loop {
        // Either end of the native port closing ends this host. Returning
        // drops the listener and lets the runtime cancel pending HTTP calls.
        let accepted = tokio::select! {
            biased;
            _ = closed.recv() => return Ok(()),
            result = listener.accept() => result,
        };
        let Ok((tcp, _)) = accepted else {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            continue;
        };
        let app = app.clone();
        tokio::spawn(async move {
            let _ = http1::Builder::new()
                .serve_connection(
                    TokioIo::new(tcp),
                    service_fn(move |req| serve(app.clone(), req)),
                )
                .await;
        });
    }
}
