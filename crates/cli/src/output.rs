use anyhow::{Context, Result, bail};
use base64::{Engine, prelude::BASE64_STANDARD};
use futures_util::{Stream, StreamExt};
use serde::Deserialize;
use serde_json::Value;
use std::io::{self, Write};
use zatypota_api::Plugin;
use zatypota_client::StreamError;
use zatypota_common::{Profile, plugins};
pub fn line(data: &[u8]) -> Result<()> {
    let mut out = io::stdout().lock();
    out.write_all(data)?;
    if !data.ends_with(b"\n") {
        out.write_all(b"\n")?
    }
    out.flush()?;
    Ok(())
}

pub async fn stream(
    records: impl Stream<Item = Result<Value, StreamError>>,
    unwrap: bool,
) -> Result<()> {
    let mut records = std::pin::pin!(records);
    let mut closed = std::pin::pin!(reader_closed());
    loop {
        let next = tokio::select! {
            item = records.next() => item,
            _ = &mut closed => return Ok(()),
        };
        let Some(next) = next else { break };
        let v = next?;
        if unwrap && let Some(log) = v["log"].as_str() {
            eprintln!("{log}");
            continue;
        }
        let value = if unwrap {
            v.get("value").unwrap_or(&v)
        } else {
            &v
        };
        line(value.to_string().as_bytes())?;
    }
    Ok(())
}

pub fn describe(p: &Profile, list: &[Plugin], name: Option<&str>) -> Result<()> {
    if let Some(name) = name {
        let plugin = list
            .iter()
            .find(|v| v.name == name)
            .with_context(|| plugins::missing(&p.plugins, list, name))?;
        if let Some(e) = &plugin.error {
            bail!("{e}")
        }
        for a in &plugin.actions {
            print!("zaty run {name} {}", a.name);
            let width = a.args.iter().map(|v| v.name.len()).max().unwrap_or(0);
            for arg in &a.args {
                if arg.required {
                    print!(" {}=…", arg.name)
                } else {
                    print!(" [{}=…]", arg.name)
                }
            }
            println!();
            if !a.description.is_empty() {
                println!("    {}", a.description)
            }
            for arg in &a.args {
                if !arg.description.is_empty() {
                    println!("    {:width$}  {}", arg.name, arg.description)
                }
            }
            match &a.address {
                None => println!("    Runs in the current tab."),
                Some(url) if url.ends_with('*') => {
                    println!("    Runs in the current tab, which has to be at {url}")
                }
                Some(url) => {
                    print!("    Opens {url} in a tab of its own");
                    let missing = a
                        .args
                        .iter()
                        .filter(|v| !v.required && url.contains(&format!("{{{}}}", v.name)))
                        .map(|v| v.name.as_str())
                        .collect::<Vec<_>>();
                    if !missing.is_empty() {
                        print!(
                            ". Without {}, runs in the current tab, which has to be there already",
                            missing.join(" or ")
                        )
                    }
                    println!(".")
                }
            }
            println!();
        }
        println!("With --tab TAB, they run in that tab instead.");
    } else if list.is_empty() {
        println!(
            "There are no plugins in {}. `zaty run --help` explains how to write one.",
            p.plugins.display()
        )
    } else {
        let width = list
            .iter()
            .flat_map(|p| p.actions.iter().map(|a| p.name.len() + 1 + a.name.len()))
            .max()
            .unwrap_or(0);
        for p in list {
            if let Some(e) = &p.error {
                println!("{}   (broken: {e})", p.name)
            }
            for a in &p.actions {
                let label = format!("{} {}", p.name, a.name);
                if a.description.is_empty() {
                    println!("{label}")
                } else {
                    println!("{label:width$}   {}", a.description)
                }
            }
        }
        println!("\n`zaty run PLUGIN` tells you more about a plugin's actions.");
    }
    Ok(())
}

pub async fn bytes(stream: zatypota_client::ByteStream, file: Option<&str>) -> Result<()> {
    let mut bytes = vec![];
    let mut data = stream.into_inner();
    while let Some(piece) = data.next().await {
        bytes.extend_from_slice(&piece?)
    }
    if let Some(file) = file {
        std::fs::write(file, bytes)?;
        println!("{file}");
        Ok(())
    } else {
        line(&bytes)
    }
}

#[derive(Deserialize)]
struct Body {
    body: Option<String>,
    missing: Option<String>,
    #[serde(default)]
    base64: bool,
}

#[derive(Deserialize)]
struct Listing {
    entries: Vec<Entry>,
    missing: u64,
}

#[derive(Deserialize)]
struct Entry {
    id: u64,
    r#type: String,
    url: String,
    size: u64,
    method: Option<String>,
    status: Option<i32>,
    direction: Option<String>,
    event: Option<String>,
    missing: Option<String>,
    preview: Option<String>,
    #[serde(default)]
    binary: bool,
}

pub fn network(value: Value, id: Option<u32>, after: Option<u32>) -> Result<()> {
    if let Some(id) = id {
        let response: Body = serde_json::from_value(value)?;
        if let Some(why) = response.missing {
            bail!("{why}")
        }
        let body = response.body.with_context(|| format!("{id} has no body"))?;
        if response.base64 {
            io::stdout().write_all(&BASE64_STANDARD.decode(body)?)?;
        } else {
            line(body.as_bytes())?
        }
        return Ok(());
    }
    let listing: Listing = serde_json::from_value(value)?;
    let mut rows = listing.entries.as_slice();
    if listing.missing > 0 {
        println!("({} had to make room for newer ones)", listing.missing)
    }
    if after.is_none() && rows.len() > 50 {
        println!("({} older; --after 0 shows them)", rows.len() - 50);
        rows = &rows[rows.len() - 50..]
    }
    if rows.is_empty() {
        println!("nothing yet")
    }
    for row in rows {
        print!("{}  {}  ", row.id, row.r#type);
        if let Some(direction) = &row.direction {
            print!("{direction}  ")
        } else {
            print!(
                "{} {}  ",
                row.method.as_deref().unwrap_or_default(),
                row.status.map_or_else(|| "null".into(), |s| s.to_string())
            )
        }
        print!("{}  {} B  ", row.url, row.size);
        if let Some(event) = &row.event {
            print!("{event}: ")
        }
        let preview = if row.binary {
            "(binary)"
        } else {
            row.preview.as_deref().unwrap_or_default()
        };
        println!("{}", row.missing.as_deref().unwrap_or(preview));
    }
    Ok(())
}

/// When stdout is piped to head, even a silent action should be cancelled.
pub async fn reader_closed() {
    use std::os::fd::AsFd;
    use tokio::io::{Interest, unix::AsyncFd};

    // Register for notifications only. Don't change the flags on inherited
    // stdout or issue reads on it. Regular files cannot lose a reader.
    let interest = Interest::READABLE | Interest::WRITABLE | Interest::ERROR;
    let Ok(fd) = io::stdout().as_fd().try_clone_to_owned() else {
        return std::future::pending().await;
    };
    // SAFETY: AsyncFd owns the duplicated descriptor for its entire lifetime.
    // It cannot be closed or replaced by another user of stdout.
    let Ok(stdout) = (unsafe { AsyncFd::register_with_interest(fd, interest) }) else {
        return std::future::pending().await;
    };
    while let Ok(mut guard) = stdout.ready(interest).await {
        let ready = guard.ready();
        if ready.is_error() || ready.is_write_closed() {
            return;
        }
        guard.clear_ready();
    }
    std::future::pending().await
}
