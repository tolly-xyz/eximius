use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, prelude::BASE64_STANDARD};
use clap::ArgMatches;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    env,
    fs::{self, File},
    io::{self, IsTerminal, Write},
    net::TcpListener,
    os::unix::{fs::DirBuilderExt, net::UnixStream, process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::time::{sleep, timeout};
use zatypota_api::Status;
use zatypota_client::Client;
use zatypota_common::*;
const EXT: &[u8] = include_bytes!("../../../.output/extension.tar");
const HOST: &str = "xyz.tolly.zatypota";
const POLL: Duration = Duration::from_millis(50);

pub fn client(p: &Profile) -> Result<Client> {
    Ok(Client::local(p.launch()?.port, &p.token()?)?)
}
pub async fn status(p: &Profile) -> Option<Status> {
    let c = client(p).ok()?;
    let s = timeout(Duration::from_secs(1), c.status(None))
        .await
        .ok()?
        .ok()?
        .into_inner();
    (s.name == "zatypota" && s.browser_pid > 1).then_some(s)
}
fn browser_running(dir: &Path) -> bool {
    fs::read_link(dir.join("SingletonSocket"))
        .and_then(UnixStream::connect)
        .is_ok()
}
pub async fn close(p: &Profile) -> Result<()> {
    let s = status(p)
        .await
        .with_context(|| format!("{} isn't running", p.name))?;
    let l = p.launch()?;
    rustix::process::kill_process(
        rustix::process::Pid::from_raw(s.browser_pid).context("bad browser pid")?,
        rustix::process::Signal::TERM,
    )?;
    for _ in 0..200 {
        if !browser_running(&l.user_data_dir)
            && std::net::TcpStream::connect(("127.0.0.1", l.port)).is_err()
        {
            return Ok(());
        }
        sleep(POLL).await;
    }
    bail!("the browser hasn't quit after 10 seconds")
}
fn browser() -> Option<String> {
    for dir in env::split_paths(&env::var_os("PATH")?) {
        for exe in ["chromium", "chromium-browser"] {
            let p = dir.join(exe);
            if p.is_file() {
                return Some(p.to_string_lossy().into());
            }
        }
    }
    let mac = "/Applications/Chromium.app/Contents/MacOS/Chromium";
    Path::new(mac).is_file().then(|| mac.into())
}
fn unpack(p: &Profile, l: &Launch) -> Result<PathBuf> {
    let ext = p.dir.join("extension");
    if ext.try_exists()? {
        fs::remove_dir_all(&ext)?;
    }
    fs::create_dir_all(ext.join("plugins"))?;
    tar::Archive::new(EXT).unpack(&ext)?;
    let build = p.dir.join("extension-build.json");
    let last: Value = if build.try_exists()? {
        serde_json::from_slice(&fs::read(&build)?)?
    } else {
        json!({})
    };
    let mut hash = Sha256::new();
    hash.update(EXT);
    if l.network {
        hash.update(b"network")
    }
    let digest = format!("{:x}", hash.finalize());
    let n = last["number"].as_u64().unwrap_or(0) + u64::from(last["sha256"] != digest);
    atomic(
        &build,
        serde_json::to_vec(&json!({"number":n,"sha256":digest}))?,
    )?;
    let worker = format!("background-{n}.js");
    fs::rename(ext.join("background.js"), ext.join(&worker))?;
    let key = Sha256::digest(secret(&p.dir.join("extension-secret"))?);
    let id: String = Sha256::digest(key)[..16]
        .iter()
        .flat_map(|b| [b >> 4, b & 15])
        .map(|v| (b'a' + v) as char)
        .collect();
    let manifest = ext.join("manifest.json");
    let mut m: Value = serde_json::from_slice(&fs::read(&manifest)?)?;
    m["background"]["service_worker"] = json!(worker);
    m["version"] = json!(format!("1.{n}"));
    m["key"] = json!(BASE64_STANDARD.encode(key));
    if l.network {
        m["permissions"]
            .as_array_mut()
            .unwrap()
            .push(json!("webRequest"));
    }
    atomic(&manifest, serde_json::to_vec(&m)?)?;
    atomic(
        &ext.join("settings.json"),
        serde_json::to_vec(&Extension {
            sites: l.sites.clone(),
        })?,
    )?;
    let hosts = l.user_data_dir.join("NativeMessagingHosts");
    fs::create_dir_all(&hosts)?;
    let server = env::current_exe()?
        .with_file_name("zaty-server")
        .canonicalize()
        .context("install zaty-server next to zaty")?;
    atomic(
        &hosts.join(format!("{HOST}.json")),
        serde_json::to_vec(
            &json!({"name":HOST,"description":"Drives this browser over HTTP","path":server,"type":"stdio","allowed_origins":[format!("chrome-extension://{id}/")]}),
        )?,
    )?;
    Ok(ext)
}
pub fn profiles() -> Result<BTreeSet<String>> {
    let mut names = BTreeSet::from([String::from("default")]);
    for base in [
        root("XDG_CONFIG_HOME", ".config")?,
        root("XDG_DATA_HOME", ".local/share")?,
    ] {
        let dir = base.join("profiles");
        if !dir.try_exists()? {
            continue;
        }
        for entry in fs::read_dir(dir)? {
            let raw = entry?.file_name();
            let s = raw.to_string_lossy();
            let name = s.strip_suffix(".json").unwrap_or(&s);
            if plugins::valid(name) {
                names.insert(name.into());
            }
        }
    }
    Ok(names)
}
fn port(p: &Profile, explicit: Option<u16>) -> Result<u16> {
    if let Some(port) = explicit {
        ensure!(port != 0, "invalid port");
        return Ok(port);
    }
    if p.name == "default" {
        return Ok(42069);
    }
    let path = p.dir.join("port");
    let lock = File::create(p.dir.parent().unwrap().parent().unwrap().join("ports.lock"))?;
    lock.lock()?;
    if path.try_exists()? {
        return Ok(fs::read_to_string(path)?.trim().parse()?);
    }
    let mut used = BTreeSet::<u16>::new();
    for name in profiles()? {
        let other = Profile::new(&name)?;
        if let Ok(s) = fs::read_to_string(other.dir.join("port")) {
            used.extend(s.trim().parse::<u16>());
        }
        if let Ok(c) = other.settings() {
            used.extend(c.server.port)
        }
    }
    let n = (42070..=u16::MAX)
        .find(|n| !used.contains(n) && TcpListener::bind(("127.0.0.1", *n)).is_ok())
        .context("no free port")?;
    atomic(&path, format!("{n}\n"))?;
    Ok(n)
}
fn prepare_pipe(p: &Profile) -> Result<File> {
    let dir = p.dir.join("traffic");
    fs::create_dir_all(&dir)?;
    let pipe = dir.join("log");
    let _ = fs::remove_file(&pipe);
    rustix::fs::mkfifoat(
        rustix::fs::CWD,
        &pipe,
        rustix::fs::Mode::RUSR | rustix::fs::Mode::WUSR,
    )?;
    Ok(File::options().read(true).write(true).open(pipe)?)
}
async fn start(p: &Profile, l: &Launch, restore: bool) -> Result<()> {
    ensure!(
        !browser_running(&l.user_data_dir),
        "a browser is already using {}",
        l.user_data_dir.display()
    );
    ensure!(
        TcpListener::bind(("127.0.0.1", l.port)).is_ok(),
        "port {} is already in use",
        l.port
    );
    let ext = unpack(p, l)?;
    let mut cmd = Command::new(&l.browser);
    cmd.arg(format!("--user-data-dir={}", l.user_data_dir.display()))
        .arg(format!("--load-extension={}", ext.display()))
        .args([
            "--silent-debugger-extension-api",
            "--no-first-run",
            "--no-default-browser-check",
        ]);
    if l.headless {
        let version =
            String::from_utf8(Command::new(&l.browser).arg("--version").output()?.stdout)?;
        let major = version
            .split(|c: char| !c.is_ascii_digit())
            .find(|s| !s.is_empty())
            .context("invalid browser version")?;
        let platform = if cfg!(target_os = "macos") {
            "Macintosh; Intel Mac OS X 10_15_7"
        } else {
            "X11; Linux x86_64"
        };
        cmd.arg("--headless=new").arg(format!("--user-agent=Mozilla/5.0 ({platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36")).args(["--screen-info={1920x1080}","--window-size=1280,960"]);
    }
    if restore {
        cmd.arg("--restore-last-session");
    }
    let _ = fs::remove_file(p.dir.join("traffic-log"));
    let _pipe = if l.network {
        cmd.arg(format!(
            "--log-net-log={}",
            p.dir.join("traffic/log").display()
        ))
        .args(["--net-log-capture-mode=Everything", "--test-type"]);
        Some(prepare_pipe(p)?)
    } else {
        None
    };
    cmd.args(&l.flags);
    if l.network {
        let mut extra = String::from("RendererSideContentDecoding");
        if let Some(list) = l
            .flags
            .iter()
            .rev()
            .find_map(|s| s.strip_prefix("--disable-features="))
        {
            extra.push(',');
            extra.push_str(list)
        }
        cmd.arg(format!("--disable-features={extra}"));
    }
    let _ = fs::remove_file(p.dir.join("failure"));
    atomic(&p.dir.join("launch.json"), serde_json::to_vec(l)?)?;
    atomic(&p.dir.join("log"), "")?;
    let log = File::options().append(true).open(p.dir.join("log"))?;
    let mut child = cmd
        .process_group(0)
        .env("ZATY_PROFILE_DIR", &p.dir)
        .stdin(Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log)
        .spawn()?;
    for _ in 0..600 {
        if status(p).await.is_some() {
            return Ok(());
        }
        if let Ok(reason) = fs::read_to_string(p.dir.join("failure")) {
            let _ = child.kill();
            let _ = child.wait();
            bail!("{reason}; see zaty logs {}", p.name)
        }
        ensure!(
            child.try_wait()?.is_none(),
            "the browser quit right away; see `zaty logs {}`",
            p.name
        );
        sleep(POLL).await;
    }
    let _ = child.kill();
    let _ = child.wait();
    bail!("the extension didn't connect; see `zaty logs {}`", p.name)
}
pub async fn open(p: &Profile, opts: Option<&ArgMatches>, tab: &mut String) -> Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&p.dir)?;
    let lock = File::create(p.dir.join("launch.lock"))?;
    lock.lock()?;
    for key in ["token", "extension-secret"] {
        let path = p.dir.join(key);
        if !path.try_exists()? {
            atomic(&path, random()?)?;
        }
    }
    let flag = |k: &str| opts.is_some_and(|m| m.get_flag(k));
    let val = |k: &str| opts.and_then(|m| m.get_one::<String>(k)).cloned();
    let name = &p.name;
    let running = status(p).await;
    let network = opts.is_none() || flag("network");
    let restart = running
        .as_ref()
        .is_some_and(|s| flag("restart") || (network && !s.network));
    if opts.is_none() && running.is_some() && !restart {
        return Ok(());
    }
    let mut c = p.settings()?;
    if restart {
        let prev = p.launch()?;
        c.browser = Browser {
            executable: Some(prev.browser),
            headless: prev.headless,
            user_data_dir: Some(prev.user_data_dir),
            flags: prev.flags,
        };
        c.server.port = Some(prev.port)
    }
    ensure!(
        !(flag("headed") && flag("headless")),
        "--headed and --headless contradict each other"
    );
    let headless = flag("headless") || (!flag("headed") && c.browser.headless);
    if running.is_some() && !restart {
        let old = p.launch()?;
        ensure!(
            headless == old.headless,
            "{name} is already running {}",
            if old.headless {
                "headless"
            } else {
                "with a window"
            }
        );
        // The caller may still have a URL to open if stdout was closed.
        let _ = writeln!(io::stdout(), "{name} is already running");
        return Ok(());
    }
    let mut user = val("user-data-dir")
        .map(PathBuf::from)
        .or(c.browser.user_data_dir)
        .unwrap_or_else(|| p.dir.join("browser"));
    if let Ok(rest) = user.strip_prefix("~") {
        user = PathBuf::from(env::var("HOME")?).join(rest)
    }
    fs::create_dir_all(&user)?;
    let mut flags = c.browser.flags;
    if let Some(rest) = opts.and_then(|m| m.get_many::<String>("flags")) {
        flags.extend(rest.cloned())
    }
    let l = Launch {
        user_data_dir: user.canonicalize()?,
        port: port(
            p,
            val("port")
                .map(|s| s.parse())
                .transpose()?
                .or(c.server.port),
        )?,
        browser: val("browser")
            .or(c.browser.executable)
            .or_else(browser)
            .context("couldn't find Chromium; pass --browser")?,
        plugins: p.plugins.clone(),
        flags,
        headless,
        network: network || c.network,
        sites: c.extension.sites,
    };
    if !restart {
        start(p, &l, false).await?;
        if opts.is_none() {
            eprintln!("opened {name}")
        }
        return Ok(());
    }
    // Check restart prerequisites before closing the old browser.
    if cfg!(target_os = "linux")
        && !l.headless
        && env::var_os("DISPLAY").is_none()
        && env::var_os("WAYLAND_DISPLAY").is_none()
    {
        bail!(
            "{name} has to restart for this, but its window can't be opened from here; run this on its desktop"
        )
    }
    let old = p.launch()?;
    if old.port != l.port {
        TcpListener::bind(("127.0.0.1", l.port))
            .with_context(|| format!("port {} is already in use", l.port))?;
    }
    if old.user_data_dir != l.user_data_dir {
        ensure!(
            !browser_running(&l.user_data_dir),
            "a browser is already using {}",
            l.user_data_dir.display()
        );
    }
    env::current_exe()?
        .with_file_name("zaty-server")
        .canonicalize()
        .context("install zaty-server next to zaty")?;
    Command::new(&l.browser)
        .arg("--version")
        .output()
        .context("couldn't run browser")?;
    let before = client(p)?.tabs(None).await?.into_inner();
    let used = before
        .iter()
        .filter(|t| {
            !matches!(
                t.url.as_deref().unwrap_or(""),
                "" | "about:blank" | "chrome://newtab/" | "chrome://new-tab-page/"
            )
        })
        .count();
    if used > 0 && !flag("restart") {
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
        ensure!(
            matches!(answer.trim().to_lowercase().as_str(), "y" | "yes"),
            "left it as it is"
        );
    }
    if l.network {
        prepare_pipe(p)?;
    }
    if used > 0 {
        sleep(Duration::from_secs(3)).await
    }
    close(p).await?;
    start(p, &l, used > 0).await?;
    if used > 0 {
        let cli = client(p)?;
        let mut after = cli.tabs(None).await?.into_inner();
        for _ in 0..100 {
            if after.len() >= before.len() {
                break;
            }
            sleep(POLL).await;
            after = cli.tabs(None).await?.into_inner()
        }
        for (old, new) in before.iter().zip(after) {
            let id = new.id.to_string();
            if old.current {
                cli.use_tab(&id, None).await?;
            }
            if *tab == old.id.to_string() {
                *tab = id
            }
        }
        eprintln!("restarted {name}; its tabs have new numbers");
    }
    Ok(())
}
