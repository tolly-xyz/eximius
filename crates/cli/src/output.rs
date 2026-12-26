use anyhow::{Context, Result, bail};
use base64::{Engine, prelude::BASE64_STANDARD};
use futures_util::{Stream, StreamExt};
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
pub fn network(v: &Value, id: Option<&str>, after: Option<u64>) -> Result<()> {
    if let Some(id) = id {
        if let Some(why) = v["missing"].as_str() {
            bail!("{why}")
        }
        let body = v["body"]
            .as_str()
            .with_context(|| format!("{id} has no body"))?;
        if v["base64"] == true {
            io::stdout().write_all(&BASE64_STANDARD.decode(body)?)?;
        } else {
            line(body.as_bytes())?
        }
        return Ok(());
    }
    let mut rows = v["entries"]
        .as_array()
        .context("missing entries")?
        .as_slice();
    if v["missing"].as_u64().unwrap_or(0) > 0 {
        println!("({} had to make room for newer ones)", v["missing"])
    }
    if after.is_none() && rows.len() > 50 {
        println!("({} older; --after 0 shows them)", rows.len() - 50);
        rows = &rows[rows.len() - 50..]
    }
    if rows.is_empty() {
        println!("nothing yet")
    }
    for row in rows {
        let s = |k: &str| row[k].as_str().unwrap_or_default();
        print!("{}  {}  ", row["id"], s("type"));
        if row["direction"].is_string() {
            print!("{}  ", s("direction"))
        } else {
            print!("{} {}  ", s("method"), row["status"])
        }
        print!("{}  {} B  ", s("url"), row["size"]);
        if row["event"].is_string() {
            print!("{}: ", s("event"))
        }
        println!(
            "{}",
            if row["missing"].is_string() {
                s("missing")
            } else if row["binary"] == true {
                "(binary)"
            } else {
                s("preview")
            }
        );
    }
    Ok(())
}

/// When stdout is piped to head, even a silent action should be cancelled.
async fn reader_closed() {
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
