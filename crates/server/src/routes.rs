use crate::{App, Error, Result};
use anyhow::{bail, ensure};
use axum::http::StatusCode;
use serde_json::Value;
use url::Url;
use zatypota_api::*;
use zatypota_common::{atomic, plugins, validate_filter};

pub struct Query(Vec<(String, String)>);
impl Query {
    pub fn new(query: &str) -> Self {
        Self(
            url::form_urlencoded::parse(query.as_bytes())
                .into_owned()
                .collect(),
        )
    }

    fn get(&self, k: &str) -> Option<String> {
        self.0.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone())
    }

    pub fn timeout(&self) -> Result<Option<u32>> {
        self.get("timeout")
            .map(|s| {
                s.parse()
                    .ok()
                    .filter(|n| (1..=600000).contains(n))
                    .ok_or_else(|| {
                        Error(
                            StatusCode::BAD_REQUEST,
                            "timeout must be 1-600000 milliseconds".into(),
                        )
                    })
            })
            .transpose()
    }
}

fn validate(c: &Command) -> anyhow::Result<()> {
    use Command::*;
    match c {
        Open(o) => {
            if let Some(filter) = &o.capture {
                validate_filter(filter)?;
            }
            Url::parse(&o.url).map_err(|_| anyhow::anyhow!("url must be an absolute URL"))?;
        }
        Navigate(n) => match (&n.url, n.to) {
            (Some(url), None) => {
                Url::parse(url)?;
            }
            (None, Some(_)) => {}
            _ => bail!("give a url or a navigation direction"),
        },
        Click(p) | Hover(p) => {
            ensure!(
                matches!(
                    (&p.target, p.x, p.y),
                    (Some(_), None, None) | (None, Some(_), Some(_))
                ),
                "give a target or x and y"
            );
            ensure!(
                matches!(p.count, None | Some(1 | 2)),
                "count must be 1 or 2"
            );
        }
        Type(t) => ensure!(
            t.clear != Some(true) || t.target.is_some(),
            "clear needs a target"
        ),
        Press(p) => ensure!(!p.key.is_empty(), "key must be a string"),
        Upload(u) => ensure!(
            !u.files.is_empty()
                && u.files
                    .iter()
                    .all(|p| std::path::Path::new(p).is_absolute()),
            "files must be a list of absolute paths"
        ),
        Wait(w) => ensure!(
            w.text.is_some() || w.selector.is_some() || w.url.is_some(),
            "give text, selector or url"
        ),
        Start(f) | Follow(f) => validate_filter(f)?,
        _ => {}
    }
    Ok(())
}

fn valid_tab(id: &str) -> bool {
    id == "current"
        || (!id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()) && id.parse::<u32>().is_ok())
}

fn plugin(
    app: &App,
    name: &str,
    action: &str,
    args: Value,
    tab: Option<String>,
    current: Option<String>,
    logs: bool,
) -> Result<Command> {
    for id in [&tab, &current].into_iter().flatten() {
        if !valid_tab(id) {
            return Err(Error(StatusCode::NOT_FOUND, format!("no tab {id}")));
        }
    }
    let dir = &app.launch.plugins;
    let path = dir.join(format!("{name}.js"));
    if !plugins::valid(name) || !path.is_file() {
        return Err(Error(
            StatusCode::NOT_FOUND,
            plugins::missing(dir, &plugins::all(dir)?, name),
        ));
    }
    let src = plugins::source(&path).map_err(|e| {
        Error(
            StatusCode::UNPROCESSABLE_ENTITY,
            format!("cannot read {}: {e}", path.display()),
        )
    })?;
    let p = plugins::parse(name, &src);
    let action = plugins::action(&p, action)
        .map_err(|e| {
            Error(
                if p.error.is_some() {
                    StatusCode::UNPROCESSABLE_ENTITY
                } else {
                    StatusCode::NOT_FOUND
                },
                e.to_string(),
            )
        })?
        .clone();
    plugins::check(name, &action, &args)?;
    let script = format!("zatyPlugins[\"{name}\"] = (zaty, console) => {{\n{src}\n}};\n");
    let dest = app.dir.join("extension/plugins").join(format!("{name}.js"));
    if std::fs::read_to_string(&dest).ok().as_ref() != Some(&script) {
        atomic(&dest, script)?;
    }
    Ok(Command::Run(Box::new(Invocation {
        plugin: name.into(),
        name: action.name.clone(),
        action,
        args,
        tab,
        current,
        logs,
    })))
}

pub fn parse(
    app: &App,
    method: &str,
    path: &str,
    q: Query,
    bytes: &[u8],
    timeout: u32,
) -> Result<Request> {
    let decoded = path
        .trim_start_matches('/')
        .split('/')
        .map(|s| percent_encoding::percent_decode_str(s).decode_utf8())
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let parts: Vec<&str> = decoded.iter().map(|v| v.as_ref()).collect();
    let body: Value = serde_json::from_slice(if bytes.is_empty() { b"{}" } else { bytes })?;
    if !body.is_object() {
        return Err(Error(
            StatusCode::BAD_REQUEST,
            "the request body must be a JSON object".into(),
        ));
    }
    let mut tab = None;
    let missing = || {
        Error(
            StatusCode::NOT_FOUND,
            format!("no route for {method} {path}"),
        )
    };
    let command = match (method, parts.as_slice()) {
        ("GET", ["tabs"]) => Command::Tabs,
        ("POST", ["tabs"]) => Command::Open(serde_json::from_value(body)?),
        ("POST", ["plugins", name, action]) => plugin(
            app,
            name,
            action,
            body,
            q.get("tab"),
            q.get("current"),
            q.get("log").is_some(),
        )?,
        (_, ["tabs", id, rest @ ..]) if rest.len() <= 1 => {
            if !valid_tab(id) {
                return Err(Error(StatusCode::NOT_FOUND, format!("no tab {id}")));
            }
            tab = Some(id.to_string());
            let target = q.get("target");
            match (method, rest.first().copied().unwrap_or("")) {
                ("GET", "") => Command::GetTab,
                ("DELETE", "") => Command::CloseTab,
                ("POST", "use") => Command::Use,
                ("POST", "detach") => Command::Detach,
                ("POST", "navigate") => Command::Navigate(serde_json::from_value(body)?),
                ("GET", "dialog") => Command::Dialog,
                ("POST", "dialog") => Command::Answer(serde_json::from_value(body)?),
                ("GET", "snapshot") => Command::Snapshot(Snapshot {
                    target,
                    find: q.get("find"),
                }),
                ("GET", "text") => Command::Text(Snapshot { target, find: None }),
                ("GET", "screenshot") => Command::Screenshot(Screenshot {
                    format: q
                        .get("format")
                        .map(|v| serde_json::from_value(Value::String(v)))
                        .transpose()?
                        .unwrap_or(ImageFormat::Png),
                }),
                ("POST", "click") => Command::Click(serde_json::from_value(body)?),
                ("POST", "hover") => Command::Hover(serde_json::from_value(body)?),
                ("POST", "type") => Command::Type(serde_json::from_value(body)?),
                ("POST", "press") => Command::Press(serde_json::from_value(body)?),
                ("POST", "select") => Command::Select(serde_json::from_value(body)?),
                ("POST", "upload") => Command::Upload(serde_json::from_value(body)?),
                ("POST", "scroll") => Command::Scroll(serde_json::from_value(body)?),
                ("POST", "wait") => Command::Wait(serde_json::from_value(body)?),
                ("POST", "eval") => Command::Eval(serde_json::from_value(body)?),
                ("POST", "network") => Command::Start(serde_json::from_value(body)?),
                ("GET", "network") if q.get("follow").is_some() => Command::Follow(Filter {
                    r#match: q.get("match"),
                    types: q
                        .get("types")
                        .map(|s| s.split(',').map(String::from).collect()),
                }),
                ("GET", "network") => Command::Network(ReadNetwork {
                    id: q.get("id").map(|s| s.parse()).transpose()?,
                    after: q.get("after").map(|s| s.parse()).transpose()?,
                }),
                ("DELETE", "network") => Command::Stop,
                _ => return Err(missing()),
            }
        }
        _ => return Err(missing()),
    };
    validate(&command)?;
    Ok(Request {
        id: 0,
        tab,
        timeout: Some(timeout),
        background: false,
        explicit: q.get("timeout").is_some(),
        read: method == "GET",
        command,
    })
}

pub fn job(
    app: &App,
    submission: JobSubmission,
    timeout: Option<u32>,
) -> Result<(Request, JobKind, String)> {
    let (tab, command, kind, label) = match submission {
        JobSubmission::Eval {
            tab,
            expression,
            world,
        } => {
            let tab = tab.unwrap_or_else(|| "current".into());
            if !valid_tab(&tab) {
                return Err(Error(StatusCode::NOT_FOUND, format!("no tab {tab}")));
            }
            (
                Some(tab),
                Command::Eval(Evaluate { expression, world }),
                JobKind::Eval,
                "eval".into(),
            )
        }
        JobSubmission::Plugin {
            plugin: name,
            action,
            args,
            tab,
            current,
        } => {
            let command = plugin(
                app,
                &name,
                &action,
                Value::Object(args),
                tab,
                current,
                false,
            )?;
            (None, command, JobKind::Plugin, format!("{name}/{action}"))
        }
    };
    Ok((
        Request {
            id: 0,
            tab,
            command,
            timeout,
            explicit: timeout.is_some(),
            background: true,
            read: false,
        },
        kind,
        label,
    ))
}
