//! Async Zatypota client. Use Client::local for authenticated loopback calls.
#[rustfmt::skip]
mod generated;
use futures_util::Stream;
pub use generated::*;
use reqwest::{
    Response,
    header::{AUTHORIZATION, HeaderMap, HeaderValue},
};
use serde_json::Value;
pub use zatypota_api as api;

#[derive(Debug, thiserror::Error)]
pub enum StreamError {
    #[error("{0}")]
    Transport(#[from] reqwest::Error),
    #[error("{0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid authorization header")]
    Token(#[from] reqwest::header::InvalidHeaderValue),
    #[error("expected a local path beginning with /")]
    Path,
    #[error("{}",.0.error)]
    Remote(api::ApiError),
    #[error("incomplete NDJSON record")]
    Truncated,
}
impl Client {
    pub fn local(port: u16, token: &str) -> Result<Self, StreamError> {
        let mut headers = HeaderMap::new();
        let mut auth = HeaderValue::from_str(&format!("Bearer {token}"))?;
        auth.set_sensitive(true);
        headers.insert(AUTHORIZATION, auth);
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .default_headers(headers)
            .build()?;
        Ok(Self::new_with_client(
            &format!("http://127.0.0.1:{port}"),
            client,
        ))
    }
    /// Arbitrary requests for the CLI's call command. Never resolve an absolute
    /// URL against the base URL, since the client carries the profile token.
    pub async fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<String>,
    ) -> Result<Response, StreamError> {
        if !path.starts_with('/') || path.contains(['\r', '\n']) {
            return Err(StreamError::Path);
        }
        let method = method.parse().map_err(|_| StreamError::Path)?;
        let mut request = self
            .client
            .request(method, format!("{}{path}", self.baseurl));
        if let Some(body) = body {
            request = request
                .header("content-type", "application/json")
                .body(body)
        }
        let response = request.send().await?;
        if response.status().is_success() {
            Ok(response)
        } else {
            Err(StreamError::Remote(response.json().await?))
        }
    }
    /// Include logs even for single-result actions. The tab argument pins
    /// the action, whereas current only changes its fallback tab.
    pub async fn plugin_stream(
        &self,
        plugin: &str,
        action: &str,
        args: &Value,
        tab: Option<&str>,
        current: Option<&str>,
        timeout: Option<u64>,
    ) -> Result<impl Stream<Item = Result<Value, StreamError>> + use<>, StreamError> {
        let path = {
            let mut q = url::form_urlencoded::Serializer::new(String::from("log"));
            if let Some(tab) = tab {
                q.append_pair("tab", tab);
            }
            if let Some(current) = current {
                q.append_pair("current", current);
            }
            if let Some(ms) = timeout {
                q.append_pair("timeout", &ms.to_string());
            }
            format!(
                "/plugins/{}/{}?{}",
                progenitor_client::encode_path(plugin),
                progenitor_client::encode_path(action),
                q.finish()
            )
        };
        Ok(records(
            self.request("POST", &path, Some(args.to_string())).await?,
        ))
    }
    /// Drop the subscription at any time without cancelling the job.
    pub async fn follow_job(
        &self,
        id: &str,
    ) -> Result<impl Stream<Item = Result<Value, StreamError>> + use<>, StreamError> {
        let path = format!("/jobs/{}/follow", progenitor_client::encode_path(id));
        Ok(records(self.request("GET", &path, None).await?))
    }

    /// Resolves once capture is active, before the first network event.
    /// Await this before navigating or performing the action to observe.
    /// Drop the returned stream to end only this subscription.
    pub async fn follow(
        &self,
        tab: &str,
        filter: &api::Filter,
        timeout: Option<u64>,
    ) -> Result<impl Stream<Item = Result<Value, StreamError>> + use<>, StreamError> {
        let path = {
            let mut q = url::form_urlencoded::Serializer::new(String::from("follow"));
            if let Some(s) = &filter.r#match {
                q.append_pair("match", s);
            }
            if let Some(t) = &filter.types {
                q.append_pair("types", &t.join(","));
            }
            if let Some(t) = timeout {
                q.append_pair("timeout", &t.to_string());
            }
            format!(
                "/tabs/{}/network?{}",
                progenitor_client::encode_path(tab),
                q.finish()
            )
        };
        Ok(records(self.request("GET", &path, None).await?))
    }
}
/// Decode one line at a time, including split UTF-8, blank keepalives and
/// errors delivered after the HTTP headers. Drop the stream to cancel.
pub fn records(mut response: Response) -> impl Stream<Item = Result<Value, StreamError>> {
    async_stream::try_stream! {
        let mut line = Vec::new();
        while let Some(bytes) = response.chunk().await? {
            for piece in bytes.split_inclusive(|b| *b == b'\n') {
                line.extend_from_slice(piece);
                if !line.ends_with(b"\n") {
                    continue;
                }
                if !line.iter().all(u8::is_ascii_whitespace) {
                    let record: Value = serde_json::from_slice(&line)?;
                    if record.get("error").is_some() {
                        Err(StreamError::Remote(serde_json::from_value(record.clone())?))?;
                    }
                    yield record;
                }
                line.clear();
            }
        }
        if !line.is_empty() {
            Err(StreamError::Truncated)?;
        }
    }
}
