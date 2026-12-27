//! Turn native replies into HTTP bodies. A streaming body owns the call
//! until the client disconnects or the last part arrives.
use crate::{
    Error, Result,
    bridge::{Bridge, Call, Failure},
};
use axum::{body::Body, http::StatusCode, response::Response};
use base64::{Engine, prelude::BASE64_STANDARD};
use std::{io, time::Duration};
use zatypota_api::{Command, Request};

pub fn transport_error(error: Failure) -> Error {
    match error {
        Failure::Busy => Error(
            StatusCode::SERVICE_UNAVAILABLE,
            "too many active browser requests".into(),
        ),
        Failure::TooLarge => Error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "request is too big for native messaging".into(),
        ),
        Failure::Timeout => Error(
            StatusCode::GATEWAY_TIMEOUT,
            "the extension didn't answer in time".into(),
        ),
        Failure::Closed => Error::closed(),
        Failure::Encode(e) => Error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

pub async fn respond(bridge: &Bridge, mut req: Request) -> Result<Response> {
    let (r, call) = bridge.send(&mut req).await.map_err(transport_error)?;
    let body = if let Some(capture) = r.capture {
        let data = bridge.captures.get(capture)?;
        match req.command {
            Command::Network(query) => return data.read(&query),
            Command::Follow(_) if capture == req.id && r.more => data.stream(call),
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

fn parts(mut call: Call) -> impl futures_util::Stream<Item = io::Result<String>> {
    async_stream::try_stream! {
        loop {
            // Heartbeats must not cancel and reissue the outstanding pull.
            let mut next = std::pin::pin!(call.next());
            let reply = loop {
                match tokio::time::timeout(Duration::from_secs(15), &mut next).await {
                    Err(_) => yield "\n".into(),
                    Ok(reply) => break reply?,
                }
            };
            if !reply.body.is_empty() { yield reply.body; }
            if !reply.more { break }
        }
    }
}
