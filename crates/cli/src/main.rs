mod args;
mod launch;
mod output;
use anyhow::{Context, Result, bail, ensure};
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Read, Write},
    num::NonZeroU64,
    os::unix::process::CommandExt,
};
use zatypota_api::*;
use zatypota_client::{Error, StreamError, records};
use zatypota_common::{Profile, plugins};

fn stdin() -> Result<String> {
    let mut s = String::new();
    io::stdin().take(900 * 1024 + 1).read_to_string(&mut s)?;
    ensure!(s.len() <= 900 * 1024, "input exceeds 900 KiB");
    if s.ends_with('\n') {
        s.pop();
    }
    Ok(s)
}
fn input(s: &str) -> Result<String> {
    if s == "-" { stdin() } else { Ok(s.into()) }
}
fn print_tab(t: &Tab) {
    if t.closed {
        println!("the tab closed");
        return;
    }
    println!(
        "{}\n{}",
        t.title.as_deref().unwrap_or_default(),
        t.url.as_deref().unwrap_or_default()
    );
    for id in &t.opened {
        println!("opened tab {id}; `zaty use {id}` switches to it")
    }
}
async fn run() -> Result<()> {
    let mut app = args::command();
    let matches = app.get_matches_mut();
    let (cmd, m) = matches.subcommand().unwrap();
    let arg = |k: &str| m.try_get_one::<String>(k).ok().flatten().cloned();
    let has = |k: &str| m.try_get_one::<bool>(k).ok().flatten() == Some(&true);
    let a: Vec<&str> = m
        .try_get_many::<String>("args")
        .ok()
        .flatten()
        .into_iter()
        .flatten()
        .map(String::as_str)
        .collect();
    let first = a.first().copied();
    let second = a.get(1).copied();
    let timeout = m
        .get_one::<u64>("timeout")
        .copied()
        .and_then(NonZeroU64::new);
    let positional = match cmd {
        "open" => a.iter().copied().find(|s| !s.contains(':')),
        "close" | "logs" | "env" => first,
        _ => None,
    };
    let name = positional.unwrap_or(matches.get_one::<String>("profile").unwrap());
    let p = Profile::new(name)?;
    let chosen = arg("tab").or_else(|| env::var("ZATY_TAB").ok());
    let mut tab = chosen.clone().unwrap_or("current".into());
    ensure!(
        tab == "current" || tab.parse::<u32>().is_ok(),
        "{tab} isn't a tab; see `zaty tabs`"
    );
    match cmd {
        "open" => {
            let url = a.iter().copied().find(|s| s.contains(':'));
            ensure!(
                a.len() == usize::from(url.is_some()) + usize::from(positional.is_some()),
                "usage: zaty open [PROFILE] [URL]"
            );
            launch::open(&p, Some(m), &mut tab).await?;
            println!(
                "url: http://127.0.0.1:{}\nlog: {}",
                p.launch()?.port,
                p.dir.join("log").display()
            );
            if let Some(url) = url {
                print_tab(
                    &launch::client(&p)?
                        .open_tab(timeout, &Open { url: url.into() })
                        .await?
                        .into_inner(),
                )
            }
            return Ok(());
        }
        "close" => return launch::close(&p).await,
        "list" => {
            for n in launch::profiles()? {
                let p = Profile::new(&n)?;
                if launch::status(&p).await.is_some() {
                    let l = p.launch()?;
                    println!(
                        "{n:<16} port {}  {:<8}  {}{}",
                        l.port,
                        if l.headless { "headless" } else { "headed" },
                        l.browser,
                        if l.network { "  can record" } else { "" }
                    )
                } else {
                    println!("{n:<16} not running")
                }
            }
            return Ok(());
        }
        "logs" => {
            let mut tail = std::process::Command::new("tail");
            tail.args(["-n", "+1"]);
            if has("f") {
                tail.arg("-f");
            }
            return Err(tail.arg(p.dir.join("log")).exec().into());
        }
        "skill" => {
            print!("{}", include_str!("../../../docs/skill.md"));
            println!("\n## All commands\n\n```");
            println!("{}", app.render_help());
            println!("```");
            return Ok(());
        }
        "run" => {
            let list = plugins::all(&p.plugins)?;
            if a.len() < 2 {
                return output::describe(&p, &list, first);
            }
            if let Some(plugin) = list.iter().find(|v| v.name == a[0])
                && plugins::action(plugin, a[1])?.network.is_some()
            {
                launch::open(&p, None, &mut tab).await?;
            }
        }
        "network" if matches!(first, Some("follow" | "start")) => {
            launch::open(&p, None, &mut tab).await?
        }
        _ => {}
    }
    ensure!(
        launch::status(&p).await.is_some(),
        "{name} isn't running; start it with `zaty open {name}`"
    );
    let c = launch::client(&p)?;
    let t = &tab;
    let result = match cmd {
        "env" => {
            println!(
                "export ZATY_URL=http://127.0.0.1:{}\nexport ZATY_TOKEN={}",
                p.launch()?.port,
                p.token()?
            );
            return Ok(());
        }
        "goto" => {
            let url = if a[0].contains(':') {
                a[0].into()
            } else {
                format!("https://{}", a[0])
            };
            if !has("new") && (chosen.is_some() || c.tabs(timeout).await?.iter().any(|t| t.current))
            {
                c.navigate(
                    t,
                    timeout,
                    &Navigate {
                        url: Some(url),
                        to: None,
                    },
                )
                .await?
            } else {
                c.open_tab(timeout, &Open { url }).await?
            }
        }
        "back" | "forward" | "reload" => {
            c.navigate(
                t,
                timeout,
                &Navigate {
                    url: None,
                    to: Some(cmd.into()),
                },
            )
            .await?
        }
        "tabs" => {
            for row in c.tabs(timeout).await?.iter() {
                println!(
                    "{} {}  {}  {}",
                    if row.current { "*" } else { " " },
                    row.id,
                    row.title.as_deref().unwrap_or_default(),
                    row.url.as_deref().unwrap_or_default()
                )
            }
            return Ok(());
        }
        "use" => c.use_tab(a[0], timeout).await?,
        "close-tab" => {
            c.close_tab(first.unwrap_or(t), timeout).await?;
            return Ok(());
        }
        "snapshot" | "find" | "text" | "screenshot" => {
            let file = first.unwrap_or("screenshot.png");
            let stream = match cmd {
                "snapshot" => c.snapshot(t, None, first, timeout).await?,
                "find" => c.snapshot(t, first, None, timeout).await?,
                "text" => c.text(t, first, timeout).await?,
                _ => {
                    let jpeg = file.to_lowercase();
                    c.screenshot(
                        t,
                        Some(if jpeg.ends_with(".jpg") || jpeg.ends_with(".jpeg") {
                            "jpeg"
                        } else {
                            "png"
                        }),
                        timeout,
                    )
                    .await?
                }
            };
            let mut bytes = vec![];
            let mut data = stream.into_inner().into_inner();
            while let Some(piece) = data.next().await {
                bytes.extend_from_slice(&piece?)
            }
            if cmd == "screenshot" {
                fs::write(file, bytes)?;
                println!("{file}")
            } else {
                output::line(&bytes)?
            }
            return Ok(());
        }
        "click" | "hover" => {
            let place = Place {
                target: if a.len() == 1 {
                    Some(a[0].into())
                } else {
                    None
                },
                x: if a.len() == 2 {
                    Some(a[0].parse()?)
                } else {
                    None
                },
                y: second.map(str::parse).transpose()?,
                button: has("right").then(|| "right".into()),
                count: has("double").then_some(2),
            };
            if cmd == "click" {
                c.click(t, timeout, &place).await?
            } else {
                c.hover(t, timeout, &place).await?
            }
        }
        "fill" | "type" => {
            let fill = cmd == "fill";
            let secret = has("secret");
            let given = a.get(usize::from(fill));
            ensure!(
                !secret || given.is_none(),
                "--secret reads the text from stdin, so that it stays out of the command"
            );
            let text = if secret {
                stdin()?
            } else {
                input(given.context("give text or -")?)?
            };
            c.type_text(
                t,
                timeout,
                &TypeText {
                    target: fill.then(|| a[0].into()),
                    text,
                    clear: Some(fill),
                    secret: Some(secret),
                    submit: Some(has("submit")),
                },
            )
            .await?
        }
        "press" => c.press(t, timeout, &Press { key: a[0].into() }).await?,
        "select" => {
            c.select(
                t,
                timeout,
                &Select {
                    target: a[0].into(),
                    option: a[1].into(),
                },
            )
            .await?
        }
        "upload" => {
            let files = a[1..]
                .iter()
                .map(|f| fs::canonicalize(f).map(|p| p.to_string_lossy().into_owned()))
                .collect::<io::Result<_>>()?;
            c.upload(
                t,
                timeout,
                &Upload {
                    target: a[0].into(),
                    files,
                },
            )
            .await?
        }
        "scroll" => {
            c.scroll(
                t,
                timeout,
                &Scroll {
                    dy: Some(a[0].parse()?),
                    dx: None,
                    target: second.map(String::from),
                },
            )
            .await?
        }
        "wait" => {
            c.wait(
                t,
                timeout,
                &Wait {
                    text: first.map(String::from),
                    url: arg("url"),
                    selector: arg("selector"),
                    gone: Some(has("gone")),
                },
            )
            .await?
        }
        "dialog" if first.is_none() => {
            println!("{}", c.dialog(t, timeout).await?.into_inner());
            return Ok(());
        }
        "dialog" => {
            ensure!(
                matches!(a[0], "accept" | "dismiss"),
                "expected accept or dismiss"
            );
            c.answer(
                t,
                timeout,
                &Answer {
                    accept: a[0] == "accept",
                    text: second.map(String::from),
                },
            )
            .await?
        }
        "eval" => {
            println!(
                "{}",
                c.eval(
                    t,
                    timeout,
                    &Evaluate {
                        expression: a[0].into(),
                        world: has("main").then(|| "main".into())
                    }
                )
                .await?
                .into_inner()
            );
            return Ok(());
        }
        "network" => {
            let filter = Filter {
                r#match: second.map(String::from),
                types: arg("type").map(|s| s.split(',').map(String::from).collect()),
            };
            match a[0] {
                "start" => {
                    c.start_network(t, timeout, &filter).await?;
                }
                "stop" => {
                    c.stop_network(t, timeout).await?;
                }
                "follow" => {
                    return output::stream(
                        c.follow(t, &filter, timeout.map(NonZeroU64::get)).await?,
                        true,
                    )
                    .await;
                }
                "show" => {
                    let after = arg("after").map(|s| s.parse()).transpose()?;
                    let v = c
                        .network(t, after, second.map(str::parse).transpose()?, timeout)
                        .await?;
                    output::network(&v, second, after)?
                }
                _ => bail!("expected start, stop, follow or show"),
            }
            return Ok(());
        }
        "run" => {
            ensure!(
                plugins::valid(a[0]) && plugins::valid(a[1]),
                "invalid plugin or action"
            );
            let mut args = json!({});
            let mut read = false;
            for pair in &a[2..] {
                let (k, v) = pair
                    .split_once('=')
                    .with_context(|| format!("{pair} should be NAME=VALUE"))?;
                if v == "-" {
                    ensure!(!read, "only one argument can come from stdin");
                    read = true
                }
                args[k] = Value::String(input(v)?);
            }
            let explicit = arg("tab").is_some();
            let stream = c
                .plugin_stream(
                    a[0],
                    a[1],
                    &args,
                    explicit.then_some(t.as_str()),
                    (!explicit && chosen.is_some()).then_some(t.as_str()),
                    timeout.map(NonZeroU64::get),
                )
                .await?;
            return output::stream(stream, true).await;
        }
        "call" => {
            let (method, mut path, body) = (
                a[0],
                a[1].to_string(),
                a.get(2).map(|v| input(v)).transpose()?,
            );
            if let Some(ms) = timeout {
                path.push(if path.contains('?') { '&' } else { '?' });
                path.push_str(&format!("timeout={ms}"))
            }
            let res = c.request(method, &path, body).await?;
            if res
                .headers()
                .get("content-type")
                .is_some_and(|v| v == "application/x-ndjson")
            {
                return output::stream(records(res), false).await;
            }
            let bytes = res.bytes().await?;
            io::stdout().write_all(&bytes)?;
            return Ok(());
        }
        _ => unreachable!(),
    };
    print_tab(&result);
    Ok(())
}
#[tokio::main(flavor = "current_thread")]
async fn main() {
    if let Err(e) = tokio::select! { res=run()=>res, _=reader_closed()=>Ok(()) } {
        let remote = match (
            e.downcast_ref::<Error<ApiError>>(),
            e.downcast_ref::<StreamError>(),
        ) {
            (Some(Error::ErrorResponse(r)), _) => Some(&**r),
            (_, Some(StreamError::Remote(r))) => Some(r),
            _ => None,
        };
        if e.downcast_ref::<io::Error>()
            .is_some_and(|e| e.kind() == io::ErrorKind::BrokenPipe)
        {
            return;
        }
        if let Some(err) = remote {
            eprintln!("error: {}", err.error);
            if err.status == 504 {
                std::process::exit(124)
            }
        } else {
            eprintln!("error: {e:#}")
        }
        std::process::exit(1)
    }
}

/// When stdout is piped to head, even a silent action should be cancelled.
async fn reader_closed() {
    use rustix::event::{PollFd, PollFlags, Timespec, poll};
    let stdout = io::stdout();
    loop {
        tokio::time::sleep(std::time::Duration::from_millis(75)).await;
        let mut fds = [PollFd::new(&stdout, PollFlags::empty())];
        if poll(
            &mut fds,
            Some(&Timespec {
                tv_sec: 0,
                tv_nsec: 0,
            }),
        )
        .is_ok()
            && fds[0].revents().intersects(PollFlags::ERR | PollFlags::HUP)
        {
            return;
        }
    }
}
