mod address;
mod args;
mod launch;
mod mcp;
mod output;
use anyhow::{Context, Result, bail, ensure};
use args::{Browser, Cli, Dialog, Jobs, Local, Network};
use clap::FromArgMatches;
use serde_json::Value;
use std::{
    env, fs,
    io::{self, IsTerminal, Read, Write},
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

fn print_tab(t: &Tab) -> io::Result<()> {
    let mut out = io::stdout().lock();
    if t.closed {
        return writeln!(out, "the tab closed");
    }
    writeln!(
        out,
        "{}\n{}",
        t.title.as_deref().unwrap_or_default(),
        t.url.as_deref().unwrap_or_default()
    )?;
    for id in &t.opened {
        writeln!(out, "opened tab {id}; `zaty use {id}` switches to it")?;
    }
    Ok(())
}

async fn ensure_running(profile: &Profile) -> Result<()> {
    let name = &profile.name;
    ensure!(
        launch::status(profile).await.is_some(),
        "{name} isn't running; start it with `zaty open {name}`"
    );
    Ok(())
}

fn type_text(target: Option<String>, options: args::TextInput) -> Result<TypeText> {
    let text = match (options.secret, options.text) {
        (true, Some(_)) => {
            bail!("--secret reads the text from stdin, so that it stays out of the command")
        }
        (true, None) => stdin()?,
        (false, Some(value)) => input(&value)?,
        (false, None) => bail!("give text or -"),
    };
    Ok(TypeText {
        clear: Some(target.is_some()),
        target,
        text,
        secret: Some(options.secret),
        submit: Some(options.submit),
    })
}

async fn wait_job(client: &zatypota_client::Client, id: &str) -> Result<Value> {
    use futures_util::StreamExt;
    let mut events = std::pin::pin!(client.follow_job(id).await?);
    while let Some(event) = events.next().await {
        let summary = event?["job"].take();
        if serde_json::from_value::<JobState>(summary["state"].clone())?.terminal() {
            return Ok(summary);
        }
    }
    bail!("job follow ended before completion")
}

async fn jobs(
    client: &zatypota_client::Client,
    action: Option<Jobs>,
    timeout: Option<u64>,
) -> Result<()> {
    let value = match action {
        None => serde_json::to_value(client.jobs().await?.into_inner())?,
        Some(Jobs::Show { id }) => serde_json::to_value(client.job(&id).await?.into_inner())?,
        Some(Jobs::Result { id }) => client.job_result(&id).await?.into_inner(),
        Some(Jobs::Cancel { id }) => {
            serde_json::to_value(client.cancel_job(&id).await?.into_inner())?
        }
        Some(Jobs::Follow { id }) => {
            return output::stream(client.follow_job(&id).await?, false).await;
        }
        Some(Jobs::Wait { id }) => {
            let wait = wait_job(client, &id);
            match timeout {
                Some(ms) => tokio::time::timeout(std::time::Duration::from_millis(ms), wait)
                    .await
                    .map_err(|_| {
                        StreamError::Remote(ApiError {
                            status: 504,
                            error: "timed out waiting for job".into(),
                        })
                    })??,
                None => wait.await?,
            }
        }
    };
    output::line(value.to_string().as_bytes())
}

use args::{LaunchOptions, OpenOptions};
use launch::{OpenOutcome, OpenPolicy};

async fn open(
    profile: &Profile,
    opts: &OpenOptions,
    policy: OpenPolicy<'_>,
    tab: &mut String,
) -> Result<()> {
    let name = &profile.name;
    let mut confirm = |used: usize| {
        let what = format!(
            "{name} is open, but it has to restart to record traffic. Its {used} tab{} will open again, but unsaved changes may be lost.",
            if used == 1 { "" } else { "s" }
        );
        ensure!(
            io::stdin().is_terminal(),
            "{what} `zaty open {name} --network --restart` does it."
        );
        eprint!("{what}\nRestart it now? [y/N] ");
        let mut answer = String::new();
        io::stdin().read_line(&mut answer)?;
        Ok(matches!(answer.trim().to_lowercase().as_str(), "y" | "yes"))
    };
    match launch::open(profile, opts, policy, tab, Some(&mut confirm)).await? {
        OpenOutcome::AlreadyRunning if policy == OpenPolicy::Explicit => {
            let _ = writeln!(io::stdout(), "{name} is already running");
        }
        OpenOutcome::Opened if policy == OpenPolicy::AutoCli => eprintln!("opened {name}"),
        OpenOutcome::Restarted {
            tabs_reopened: true,
        } => eprintln!("restarted {name}; its tabs have new numbers"),
        _ => {}
    }
    Ok(())
}

async fn run() -> Result<()> {
    let mut app = args::command();
    let cli = Cli::from_arg_matches_mut(&mut app.get_matches_mut())?;
    let timeout = cli.timeout.and_then(NonZeroU64::new);
    let (positional, address) = match &cli.command {
        Local::Open(options) => address::open_args(&options.targets)?,
        Local::Close { name } | Local::Logs { name, .. } | Local::Env { name } => {
            (name.as_deref(), None)
        }
        _ => (None, None),
    };
    let profile = Profile::new(positional.unwrap_or(&cli.profile))?;
    let explicit = cli.tab.is_some();
    let chosen = cli.tab.or_else(|| env::var("ZATY_TAB").ok());
    let mut tab = chosen.clone().unwrap_or("current".into());
    ensure!(
        matches!(cli.command, Local::Mcp(_)) || tab == "current" || tab.parse::<u32>().is_ok(),
        "{tab} isn't a tab; see `zaty tabs`"
    );
    let command = match cli.command {
        Local::Open(mut options) => {
            let capture = if options.capture {
                ensure!(address.is_some(), "--capture needs a URL");
                let filter = Filter {
                    r#match: options.url_part.take(),
                    types: options.types.take(),
                };
                zatypota_common::validate_filter(&filter)?;
                options.launch.network = true;
                Some(filter)
            } else {
                None
            };
            open(&profile, &options, OpenPolicy::Explicit, &mut tab).await?;
            let info = writeln!(
                io::stdout(),
                "url: http://127.0.0.1:{}\nlog: {}",
                profile.launch()?.port,
                profile.dir.join("log").display()
            );
            if let Some(url) = address {
                let opened = launch::client(&profile)?
                    .open_tab(timeout, &Open { url, capture })
                    .await?;
                print_tab(&opened)?;
            }
            info?;
            return Ok(());
        }
        Local::Close { .. } => return launch::close(&profile).await,
        Local::List => {
            for n in launch::profiles()? {
                let profile = Profile::new(&n)?;
                if launch::status(&profile).await.is_some() {
                    let l = profile.launch()?;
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
        Local::Logs { follow, .. } => {
            let mut tail = std::process::Command::new("tail");
            tail.args(["-n", "+1"]);
            if follow {
                tail.arg("-f");
            }
            return Err(tail.arg(profile.dir.join("log")).exec().into());
        }
        Local::Skill => {
            print!("{}", include_str!("../../../docs/skill.md"));
            println!("\n## All commands\n\n```");
            println!("{}", app.render_help());
            println!("```");
            return Ok(());
        }
        Local::Env { .. } => {
            ensure_running(&profile).await?;
            println!(
                "export ZATY_URL=http://127.0.0.1:{}\nexport ZATY_TOKEN={}",
                profile.launch()?.port,
                profile.token()?
            );
            return Ok(());
        }
        Local::Browser(command) => command,
        Local::Mcp(options) => return mcp::serve(profile, options).await,
    };

    if let Browser::Run {
        plugin,
        action,
        args: pairs,
        background,
    } = command
    {
        let list = plugins::all(&profile.plugins)?;
        let (Some(plugin), Some(action)) = (plugin.as_ref(), action) else {
            return output::describe(&profile, &list, plugin.as_deref());
        };
        let plugin = plugin.clone();
        ensure!(
            plugins::valid(&plugin) && plugins::valid(&action),
            "invalid plugin or action"
        );
        let entry = list
            .iter()
            .find(|v| v.name == plugin)
            .with_context(|| plugins::missing(&profile.plugins, &list, &plugin))?;
        let spec = plugins::action(entry, &action)?;
        let mut args = serde_json::Map::new();
        let mut read = false;
        for pair in pairs {
            let (key, value) = pair
                .split_once('=')
                .with_context(|| format!("{pair} should be NAME=VALUE"))?;
            if value == "-" {
                ensure!(!read, "only one argument can come from stdin");
                read = true;
            }
            args.insert(key.into(), Value::String(input(value)?));
        }
        let args = Value::Object(args);
        plugins::check(&plugin, spec, &args)?;
        open(
            &profile,
            &OpenOptions::default(),
            OpenPolicy::AutoCli,
            &mut tab,
        )
        .await?;
        let client = launch::client(&profile)?;
        let pin = explicit.then_some(tab.as_str());
        let fallback = (!explicit && chosen.is_some()).then_some(tab.as_str());
        if background {
            let Value::Object(args) = args else {
                unreachable!()
            };
            let job = JobSubmission::Plugin {
                plugin,
                action,
                args,
                tab: pin.map(String::from),
                current: fallback.map(String::from),
            };
            writeln!(
                io::stdout(),
                "{}",
                client.submit_job(timeout, &job).await?.id
            )?;
            return Ok(());
        }
        let stream = client
            .plugin_stream(
                &plugin,
                &action,
                &args,
                pin,
                fallback,
                timeout.map(NonZeroU64::get),
            )
            .await?;
        return output::stream(stream, true).await;
    }

    let mut command = command;
    let recording = matches!(
        command,
        Browser::Network(Network::Start(_) | Network::Follow(_))
    );
    match &mut command {
        Browser::Goto { url, .. } => {
            *url = address::parse(url)?;
            open(
                &profile,
                &OpenOptions::default(),
                OpenPolicy::AutoCli,
                &mut tab,
            )
            .await?;
        }
        Browser::Network(Network::Start(filter) | Network::Follow(filter)) => {
            zatypota_common::validate_filter(&filter.clone().into())?;
            open(
                &profile,
                &OpenOptions {
                    launch: LaunchOptions {
                        network: true,
                        ..Default::default()
                    },
                    ..Default::default()
                },
                OpenPolicy::AutoCli,
                &mut tab,
            )
            .await?;
        }
        _ => ensure_running(&profile).await?,
    }
    let client = launch::client(&profile)?;
    let current = &tab;
    let result = match command {
        Browser::Goto { url, new } => {
            if !new && (chosen.is_some() || client.tabs(timeout).await?.iter().any(|t| t.current)) {
                client
                    .navigate(
                        current,
                        timeout,
                        &Navigate {
                            url: Some(url),
                            to: None,
                        },
                    )
                    .await?
            } else {
                client
                    .open_tab(timeout, &Open { url, capture: None })
                    .await?
            }
        }
        Browser::Back | Browser::Forward | Browser::Reload => {
            let direction = if matches!(command, Browser::Back) {
                Navigation::Back
            } else if matches!(command, Browser::Forward) {
                Navigation::Forward
            } else {
                Navigation::Reload
            };
            client
                .navigate(
                    current,
                    timeout,
                    &Navigate {
                        url: None,
                        to: Some(direction),
                    },
                )
                .await?
        }
        Browser::Tabs => {
            for row in client.tabs(timeout).await?.iter() {
                println!(
                    "{} {}  {}  {}",
                    if row.current { "*" } else { " " },
                    row.id,
                    row.title.as_deref().unwrap_or_default(),
                    row.url.as_deref().unwrap_or_default()
                );
            }
            return Ok(());
        }
        Browser::Use { number } => client.use_tab(&number, timeout).await?,
        Browser::CloseTab { number } => {
            client
                .close_tab(number.as_deref().unwrap_or(current), timeout)
                .await?;
            return Ok(());
        }
        Browser::Snapshot { target } => {
            return output::bytes(
                client
                    .snapshot(current, None, target.as_deref(), timeout)
                    .await?
                    .into_inner(),
                None,
            )
            .await;
        }
        Browser::Find { text } => {
            return output::bytes(
                client
                    .snapshot(current, Some(&text), None, timeout)
                    .await?
                    .into_inner(),
                None,
            )
            .await;
        }
        Browser::Text { target } => {
            return output::bytes(
                client
                    .text(current, target.as_deref(), timeout)
                    .await?
                    .into_inner(),
                None,
            )
            .await;
        }
        Browser::Screenshot { file } => {
            let lower = file.to_lowercase();
            let format = if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
                ImageFormat::Jpeg
            } else {
                ImageFormat::Png
            };
            let bytes = client.screenshot(current, Some(&format), timeout).await?;
            return output::bytes(bytes.into_inner(), Some(&file)).await;
        }
        Browser::Click {
            point,
            double,
            right,
        } => {
            let mut place = point.place()?;
            place.button = right.then_some(MouseButton::Right);
            place.count = double.then_some(2);
            client.click(current, timeout, &place).await?
        }
        Browser::Hover(point) => client.hover(current, timeout, &point.place()?).await?,
        Browser::Fill { target, input } => {
            client
                .type_text(current, timeout, &type_text(Some(target), input)?)
                .await?
        }
        Browser::Type(input) => {
            client
                .type_text(current, timeout, &type_text(None, input)?)
                .await?
        }
        Browser::Press { key } => client.press(current, timeout, &Press { key }).await?,
        Browser::Select { target, option } => {
            client
                .select(current, timeout, &Select { target, option })
                .await?
        }
        Browser::Upload { target, files } => {
            let files = files
                .iter()
                .map(|file| fs::canonicalize(file).map(|path| path.to_string_lossy().into_owned()))
                .collect::<io::Result<_>>()?;
            client
                .upload(current, timeout, &Upload { target, files })
                .await?
        }
        Browser::Scroll { distance, target } => {
            client
                .scroll(
                    current,
                    timeout,
                    &Scroll {
                        dy: Some(distance),
                        dx: None,
                        target,
                    },
                )
                .await?
        }
        Browser::Wait {
            text,
            url,
            selector,
            gone,
        } => {
            client
                .wait(
                    current,
                    timeout,
                    &Wait {
                        text,
                        url,
                        selector,
                        gone: Some(gone),
                    },
                )
                .await?
        }
        Browser::Dialog { answer: None, .. } => {
            println!("{}", client.dialog(current, timeout).await?.into_inner());
            return Ok(());
        }
        Browser::Dialog {
            answer: Some(answer),
            text,
        } => {
            client
                .answer(
                    current,
                    timeout,
                    &Answer {
                        accept: matches!(answer, Dialog::Accept),
                        text,
                    },
                )
                .await?
        }
        Browser::Jobs { action } => return jobs(&client, action, cli.timeout).await,
        Browser::Eval {
            expression,
            main,
            background,
        } => {
            if background {
                let job = JobSubmission::Eval {
                    expression,
                    world: main.then_some(World::Main),
                    tab: chosen,
                };
                writeln!(
                    io::stdout(),
                    "{}",
                    client.submit_job(timeout, &job).await?.id
                )?;
                return Ok(());
            }
            let result = client
                .eval(
                    current,
                    timeout,
                    &Evaluate {
                        expression,
                        world: main.then_some(World::Main),
                    },
                )
                .await?;
            writeln!(io::stdout(), "{}", result.into_inner())?;
            return Ok(());
        }
        Browser::Network(action) => {
            if recording
                && current == "current"
                && !client.tabs(timeout).await?.iter().any(|t| t.current)
            {
                client
                    .open_tab(
                        timeout,
                        &Open {
                            url: "about:blank".into(),
                            capture: None,
                        },
                    )
                    .await?;
            }
            match action {
                Network::Start(filter) => {
                    client
                        .start_network(current, timeout, &filter.into())
                        .await?;
                }
                Network::Stop => {
                    client.stop_network(current, timeout).await?;
                }
                Network::Follow(filter) => {
                    let stream = client
                        .follow(current, &filter.into(), timeout.map(NonZeroU64::get))
                        .await?;
                    return output::stream(stream, true).await;
                }
                Network::Show { number, after } => {
                    let data = client.network(current, after, number, timeout).await?;
                    output::network(data.into_inner(), number, after)?;
                }
            }
            return Ok(());
        }
        Browser::Run { .. } => unreachable!(),
        Browser::Call {
            method,
            mut path,
            body,
        } => {
            let body = body.as_deref().map(input).transpose()?;
            if let Some(ms) = timeout {
                path.push(if path.contains('?') { '&' } else { '?' });
                path.push_str(&format!("timeout={ms}"))
            }
            let res = client.request(&method, &path, body).await?;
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
    };
    print_tab(&result)?;
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    if let Err(e) = run().await {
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
