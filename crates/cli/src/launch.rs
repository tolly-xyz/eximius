use crate::args::{LaunchOptions, OpenOptions};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, prelude::BASE64_STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    env,
    fs::{self, File},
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Product {
    Chromium,
    Chrome,
}

impl Product {
    fn tag(self) -> &'static str {
        match self {
            Self::Chromium => "chromium",
            Self::Chrome => "chrome",
        }
    }
}

struct BrowserInfo {
    product: Product,
    major: String,
}

struct PreparedExtension {
    dir: PathBuf,
    id: String,
}

fn parse_browser_version(output: &str) -> Result<BrowserInfo> {
    let trimmed = output.trim();
    let lower = trimmed.to_ascii_lowercase();
    // Chrome for Testing still supports --load-extension; match it before Google Chrome.
    let product =
        if lower.starts_with("google chrome") && !lower.starts_with("google chrome for testing") {
            Product::Chrome
        } else {
            Product::Chromium
        };
    let major = trimmed
        .split(|c: char| !c.is_ascii_digit())
        .find(|s| !s.is_empty())
        .context("invalid browser version")?
        .to_string();
    Ok(BrowserInfo { product, major })
}

fn browser_info(executable: &str) -> Result<BrowserInfo> {
    let output = Command::new(executable)
        .arg("--version")
        .output()
        .context("couldn't run browser")?;
    ensure!(
        output.status.success(),
        "couldn't query browser version ({executable})"
    );
    parse_browser_version(&String::from_utf8(output.stdout)?)
}

fn profile_dir(flags: &[String]) -> Result<&str> {
    let mut dir = "Default";
    let mut iter = flags.iter();
    while let Some(arg) = iter.next() {
        if let Some(val) = arg.strip_prefix("--profile-directory=") {
            dir = val;
        } else if arg == "--profile-directory" {
            dir = iter
                .next()
                .context("--profile-directory needs a value")?
                .as_str();
        }
    }
    ensure!(
        !dir.is_empty() && dir != "." && dir != ".." && !dir.contains('/') && !dir.contains('\\'),
        "invalid --profile-directory value {dir}"
    );
    Ok(dir)
}

fn extension_key_and_id(p: &Profile) -> Result<(Vec<u8>, String)> {
    let key = Sha256::digest(secret(&p.dir.join("extension-secret"))?);
    let id: String = Sha256::digest(key)[..16]
        .iter()
        .flat_map(|b| [b >> 4, b & 15])
        .map(|v| (b'a' + v) as char)
        .collect();
    Ok((key.to_vec(), id))
}

fn verify_profile_ownership(
    p: &Profile,
    user_data_dir: &Path,
    profile_name: &str,
    ext_id: &str,
    product: Product,
) -> Result<()> {
    let product_file = user_data_dir.join(".zaty-browser");
    if product_file.try_exists()? {
        let prev = fs::read_to_string(&product_file)?;
        ensure!(
            prev.trim() == product.tag(),
            "{} was created for {}; use a separate profile for {}",
            user_data_dir.display(),
            prev.trim(),
            product.tag()
        );
    }
    if product == Product::Chrome {
        let managed = p.dir.join("browser").canonicalize().ok().as_deref() == Some(user_data_dir);
        if !managed && !product_file.try_exists()? {
            let prefs_path = user_data_dir.join(profile_name).join("Preferences");
            let already_enrolled = fs::read(&prefs_path)
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                .and_then(|v| {
                    v.get("extensions")?
                        .get("settings")?
                        .get(ext_id)
                        .map(|_| true)
                })
                .unwrap_or(false);
            let has_other_entries = fs::read_dir(user_data_dir)?.any(|entry| {
                entry.ok().is_some_and(|e| {
                    let name = e.file_name();
                    name != "NativeMessagingHosts" && name != ".zaty-browser"
                })
            });
            ensure!(
                !has_other_entries || already_enrolled,
                "refusing to modify an existing Chrome profile at {}; use a dedicated --user-data-dir or load the extension manually in chrome://extensions",
                user_data_dir.display()
            );
        }
    }
    Ok(())
}

fn claim_profile_ownership(
    p: &Profile,
    user_data_dir: &Path,
    profile_name: &str,
    ext_id: &str,
    product: Product,
) -> Result<()> {
    verify_profile_ownership(p, user_data_dir, profile_name, ext_id, product)?;
    atomic(
        &user_data_dir.join(".zaty-browser"),
        format!("{}\n", product.tag()),
    )?;
    Ok(())
}

fn register_chrome_extension(
    user_data_dir: &Path,
    profile_name: &str,
    ext_id: &str,
    ext_dir: &Path,
) -> Result<()> {
    let prefs_dir = user_data_dir.join(profile_name);
    fs::create_dir_all(&prefs_dir)?;
    let prefs_path = prefs_dir.join("Preferences");
    let mut prefs = if prefs_path.try_exists()? {
        let value: Value = serde_json::from_slice(&fs::read(&prefs_path)?)
            .with_context(|| format!("invalid Chrome preferences at {}", prefs_path.display()))?;
        ensure!(
            value.is_object(),
            "expected JSON object in {}",
            prefs_path.display()
        );
        value
    } else {
        json!({})
    };
    let ext_path = ext_dir.to_string_lossy();
    let already_ready = prefs
        .pointer("/extensions/ui/developer_mode")
        .and_then(Value::as_bool)
        == Some(true)
        && prefs
            .get("extensions")
            .and_then(|e| e.get("settings"))
            .and_then(|s| s.get(ext_id))
            .is_some_and(|entry| {
                entry.get("location").and_then(Value::as_u64) == Some(4)
                    && entry.get("path").and_then(Value::as_str) == Some(ext_path.as_ref())
                    && entry.get("newAllowFileAccess").and_then(Value::as_bool) == Some(true)
                    && entry
                        .get("disable_reasons")
                        .and_then(Value::as_array)
                        .is_none_or(Vec::is_empty)
            });
    if already_ready {
        return Ok(());
    }
    let root = prefs.as_object_mut().unwrap();
    let extensions = root
        .entry("extensions")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .context("extensions in Chrome Preferences must be an object")?;
    let ui = extensions
        .entry("ui")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .context("extensions.ui in Chrome Preferences must be an object")?;
    ui.insert("developer_mode".into(), json!(true));
    let settings = extensions
        .entry("settings")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .context("extensions.settings in Chrome Preferences must be an object")?;
    let entry = settings
        .entry(ext_id.to_string())
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .context("extension entry in Chrome Preferences must be an object")?;
    entry.insert("location".into(), json!(4));
    entry.insert("newAllowFileAccess".into(), json!(true));
    entry.insert("path".into(), json!(ext_path.as_ref()));
    entry.remove("disable_reasons");
    atomic(&prefs_path, serde_json::to_vec(&prefs)?)?;
    Ok(())
}

pub fn client(p: &Profile) -> Result<Client> {
    Ok(Client::local(p.launch()?.port, &p.token()?)?)
}

pub async fn status(p: &Profile) -> Option<Status> {
    let c = client(p).ok()?;
    let s = timeout(Duration::from_secs(1), c.status())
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

static LIFECYCLE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
async fn acquire(path: PathBuf) -> Result<File> {
    let file = File::create(&path)?;
    let end = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(fs::TryLockError::WouldBlock) => {
                ensure!(
                    tokio::time::Instant::now() < end,
                    "timed out locking {}",
                    path.display()
                );
                sleep(POLL).await;
            }
            Err(fs::TryLockError::Error(e)) => return Err(e.into()),
        }
    }
}
pub async fn close(p: &Profile) -> Result<()> {
    let _guard = LIFECYCLE.lock().await;
    ensure!(p.dir.exists(), "{} isn't running", p.name);
    let _lock = acquire(p.dir.join("launch.lock")).await?;
    close_locked(p).await
}
async fn close_locked(p: &Profile) -> Result<()> {
    let s = status(p)
        .await
        .with_context(|| format!("{} isn't running", p.name))?;
    let l = p.launch()?;
    let pid = rustix::process::Pid::from_raw(s.browser_pid).context("bad browser pid")?;
    rustix::process::kill_process(pid, rustix::process::Signal::TERM)?;
    for _ in 0..200 {
        let exited = matches!(
            rustix::process::test_kill_process(pid),
            Err(rustix::io::Errno::SRCH)
        );
        if exited
            && !browser_running(&l.user_data_dir)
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

fn unpack(p: &Profile, l: &Launch) -> Result<PreparedExtension> {
    let ext = p.dir.join("extension");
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
    let unchanged = last["sha256"] == digest;
    let n = last["number"].as_u64().unwrap_or(0) + u64::from(!unchanged);
    let worker = format!("background-{n}.js");
    let (key, id) = extension_key_and_id(p)?;
    let needs_unpack =
        !unchanged || !ext.join(&worker).is_file() || !ext.join("manifest.json").is_file();
    if needs_unpack {
        let staging = p.dir.join("extension.staging");
        if staging.try_exists()? {
            fs::remove_dir_all(&staging)?;
        }
        fs::create_dir_all(staging.join("plugins"))?;
        tar::Archive::new(EXT).unpack(&staging)?;
        fs::rename(staging.join("background.js"), staging.join(&worker))?;
        let manifest = staging.join("manifest.json");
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
            &staging.join("settings.json"),
            serde_json::to_vec(&Extension {
                sites: l.sites.clone(),
            })?,
        )?;
        let backup = p.dir.join("extension.old");
        if backup.try_exists()? {
            fs::remove_dir_all(&backup)?;
        }
        let had_old = ext.try_exists()?;
        if had_old {
            fs::rename(&ext, &backup)?;
        }
        if let Err(err) = fs::rename(&staging, &ext) {
            if had_old {
                let _ = fs::rename(&backup, &ext);
            }
            return Err(err.into());
        }
        if had_old {
            let _ = fs::remove_dir_all(&backup);
        }
        atomic(
            &build,
            serde_json::to_vec(&json!({"number":n,"sha256":digest}))?,
        )?;
    } else {
        fs::create_dir_all(ext.join("plugins"))?;
        atomic(
            &ext.join("settings.json"),
            serde_json::to_vec(&Extension {
                sites: l.sites.clone(),
            })?,
        )?;
    }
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
    Ok(PreparedExtension {
        dir: ext.canonicalize()?,
        id,
    })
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
            let name = s.strip_suffix(".toml").unwrap_or(&s);
            if plugins::valid(name) {
                names.insert(name.into());
            }
        }
    }
    Ok(names)
}

async fn port(p: &Profile, explicit: Option<u16>) -> Result<u16> {
    if let Some(port) = explicit {
        ensure!(port != 0, "invalid port");
        return Ok(port);
    }
    if p.name == "default" {
        return Ok(42069);
    }
    let path = p.dir.join("port");
    let _lock = acquire(p.dir.parent().unwrap().parent().unwrap().join("ports.lock")).await?;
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

async fn start(p: &Profile, l: &Launch, restore: bool, explicit_headed: bool) -> Result<()> {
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
    if !explicit_headed && missing_display(l.headless) {
        bail!(
            "no DISPLAY or WAYLAND_DISPLAY is set, so {0} can't open a window; start it with `zaty open {0} --headless` (or set browser.headless in its profile config), or pass --headed to try anyway",
            p.name
        );
    }
    let info = browser_info(&l.browser)?;
    let prof_dir = profile_dir(&l.flags)?;
    let (_, ext_id) = extension_key_and_id(p)?;
    verify_profile_ownership(p, &l.user_data_dir, prof_dir, &ext_id, info.product)?;
    let ext = unpack(p, l)?;
    claim_profile_ownership(p, &l.user_data_dir, prof_dir, &ext.id, info.product)?;
    if info.product == Product::Chrome && cfg!(target_os = "linux") {
        register_chrome_extension(&l.user_data_dir, prof_dir, &ext.id, &ext.dir)?;
    }
    let mut cmd = Command::new(&l.browser);
    cmd.arg(format!("--user-data-dir={}", l.user_data_dir.display()));
    if info.product != Product::Chrome {
        cmd.arg(format!("--load-extension={}", ext.dir.display()));
    }
    cmd.args([
        "--silent-debugger-extension-api",
        "--no-first-run",
        "--no-default-browser-check",
    ]);
    if l.headless {
        let major = &info.major;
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
            std::thread::spawn(move || {
                let _ = child.wait();
            });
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
    if info.product == Product::Chrome {
        bail!(
            "the extension didn't connect; open chrome://extensions in {}, enable Developer mode, and load {} (or see `zaty logs {}`)",
            l.browser,
            ext.dir.display(),
            p.name
        );
    }
    bail!("the extension didn't connect; see `zaty logs {}`", p.name)
}

#[derive(Default)]
struct ResolvedOpen {
    browser: Option<String>,
    user_data_dir: Option<PathBuf>,
    port: Option<u16>,
    headless: bool,
    explicit_headed: bool,
    network: bool,
    flags: Vec<String>,
    sites: Vec<String>,
}
impl ResolvedOpen {
    fn with_config(mut self, c: Config) -> Self {
        self.browser = c.browser.executable;
        self.user_data_dir = c.browser.user_data_dir;
        self.port = c.server.port;
        self.headless = c.browser.headless;
        self.network = c.network;
        self.flags = c.browser.flags;
        self.sites = c.extension.sites;
        self
    }
    fn with_previous(mut self, prev: Option<&Launch>) -> Self {
        if let Some(l) = prev {
            // Recording permission must be granted again on restart.
            self.browser = Some(l.browser.clone());
            self.user_data_dir = Some(l.user_data_dir.clone());
            self.port = Some(l.port);
            self.headless = l.headless;
            self.flags.clone_from(&l.flags);
        }
        self
    }
    fn with_launch(mut self, a: &LaunchOptions) -> Self {
        self.browser = a.browser.clone().or(self.browser);
        self.user_data_dir = a.user_data_dir.clone().or(self.user_data_dir);
        self.port = a.port.or(self.port);
        self.headless = a.headless || (!a.headed && self.headless);
        self.explicit_headed = a.headed;
        self.network |= a.network;
        self.flags.extend_from_slice(&a.flags);
        self
    }
    fn with_args(self, opts: &OpenOptions) -> Self {
        self.with_launch(&opts.launch)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum OpenPolicy<'a> {
    Explicit,
    AutoCli,
    McpAuto,
    McpExplicit(&'a LaunchOptions),
}
pub enum OpenOutcome {
    Opened,
    AlreadyRunning,
    Restarted { tabs_reopened: bool },
}

fn has_display(x: Option<&std::ffi::OsStr>, wayland: Option<&std::ffi::OsStr>) -> bool {
    [x, wayland].into_iter().flatten().any(|v| !v.is_empty())
}
fn missing_display(headless: bool) -> bool {
    cfg!(target_os = "linux")
        && !headless
        && !has_display(
            env::var_os("DISPLAY").as_deref(),
            env::var_os("WAYLAND_DISPLAY").as_deref(),
        )
}

pub async fn open(
    p: &Profile,
    opts: &OpenOptions,
    policy: OpenPolicy<'_>,
    tab: &mut String,
    confirm: Option<&mut (dyn FnMut(usize) -> Result<bool> + Send)>,
) -> Result<OpenOutcome> {
    let _guard = LIFECYCLE.lock().await;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&p.dir)?;
    let _lock = acquire(p.dir.join("launch.lock")).await?;
    for key in ["token", "extension-secret"] {
        let path = p.dir.join(key);
        if !path.try_exists()? {
            atomic(&path, random()?)?;
        }
    }
    let name = &p.name;
    let running = status(p).await;
    let upgrade = running
        .as_ref()
        .is_some_and(|s| opts.launch.network && !s.network);
    if running.is_some()
        && (policy == OpenPolicy::McpAuto || (policy == OpenPolicy::AutoCli && !upgrade))
    {
        return Ok(OpenOutcome::AlreadyRunning);
    }
    if matches!(policy, OpenPolicy::McpExplicit(_)) && upgrade && !opts.restart {
        bail!(
            "{name} is running without network recording. Check with the user if tabs are open, then pass restart: true with network: true"
        );
    }
    let restart = running.is_some() && (opts.restart || upgrade);
    let prev = restart.then(|| p.launch()).transpose()?;
    let base = ResolvedOpen::default()
        .with_config(p.settings()?)
        .with_previous(prev.as_ref());
    let resolved = match policy {
        OpenPolicy::McpExplicit(defaults) if restart => {
            let mut r = base.with_args(opts);
            r.network |= defaults.network;
            r
        }
        OpenPolicy::McpExplicit(defaults) => base.with_launch(defaults).with_args(opts),
        _ => base.with_args(opts),
    };
    if running.is_some() && !restart {
        let old = p.launch()?;
        let check_mode = !matches!(policy, OpenPolicy::McpExplicit(_))
            || opts.launch.headless
            || opts.launch.headed;
        ensure!(
            !check_mode || resolved.headless == old.headless,
            "{name} is already running {}",
            if old.headless {
                "headless"
            } else {
                "with a window"
            }
        );
        return Ok(OpenOutcome::AlreadyRunning);
    }
    let mut user = resolved
        .user_data_dir
        .unwrap_or_else(|| p.dir.join("browser"));
    if let Ok(rest) = user.strip_prefix("~") {
        user = PathBuf::from(env::var("HOME")?).join(rest)
    }
    fs::create_dir_all(&user)?;
    let l = Launch {
        user_data_dir: user.canonicalize()?,
        port: port(p, resolved.port).await?,
        browser: resolved
            .browser
            .or_else(browser)
            .context("couldn't find Chromium; pass --browser")?,
        plugins: p.plugins.clone(),
        flags: resolved.flags,
        headless: resolved.headless,
        network: resolved.network,
        sites: resolved.sites,
    };
    let Some(old) = prev else {
        start(p, &l, false, resolved.explicit_headed).await?;
        return Ok(OpenOutcome::Opened);
    };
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
    ensure!(
        !missing_display(l.headless),
        "{name} has to restart for this, but its window can't be opened from here; run this on its desktop"
    );
    env::current_exe()?
        .with_file_name("zaty-server")
        .canonicalize()
        .context("install zaty-server next to zaty")?;
    let info = browser_info(&l.browser)?;
    let prof_dir = profile_dir(&l.flags)?;
    let (_, ext_id) = extension_key_and_id(p)?;
    verify_profile_ownership(p, &l.user_data_dir, prof_dir, &ext_id, info.product)?;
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
    if used > 0 && !opts.restart {
        ensure!(
            confirm.context("restart requires confirmation")?(used)?,
            "left it as it is"
        );
    }
    if l.network {
        prepare_pipe(p)?;
    }
    if used > 0 {
        sleep(Duration::from_secs(3)).await
    }
    close_locked(p).await?;
    start(p, &l, used > 0, false).await?;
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
    }
    Ok(OpenOutcome::Restarted {
        tabs_reopened: used > 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn displays() {
        assert!(!has_display(None, Some("".as_ref())));
        assert!(has_display(None, Some("wayland-0".as_ref())));
        assert!(has_display(Some(":0".as_ref()), None));
    }

    #[test]
    fn layers() {
        let mut c = Config::default();
        c.browser.flags.push("config".into());
        c.extension.sites.push("example.org".into());
        let base = ResolvedOpen::default().with_config(c);
        assert!(!base.network && !base.headless && !base.explicit_headed);
        assert_eq!(base.flags, ["config"]);
        let old = Launch {
            browser: "old".into(),
            user_data_dir: "dir".into(),
            port: 42,
            headless: true,
            network: true,
            flags: vec!["config".into(), "old".into()],
            plugins: PathBuf::new(),
            sites: vec![],
        };
        let base = base.with_previous(Some(&old));
        assert!(base.headless && !base.network);
        assert_eq!(base.port, Some(42));
        let mut opts = OpenOptions::default();
        opts.launch.headed = true;
        opts.launch.port = Some(43);
        opts.launch.network = true;
        opts.launch.flags.push("new".into());
        let r = base.with_args(&opts);
        assert!(r.network && !r.headless && r.explicit_headed);
        assert_eq!(r.port, Some(43));
        assert_eq!(r.flags, ["config", "old", "new"]);
        assert_eq!(r.sites, ["example.org"]);
    }

    #[test]
    fn classifies_browser_versions() {
        let chrome = parse_browser_version("Google Chrome 159.0.8154.112\n").unwrap();
        assert_eq!(chrome.product, Product::Chrome);
        assert_eq!(chrome.major, "159");

        let cft = parse_browser_version("Google Chrome for Testing 140.0.0.0\n").unwrap();
        assert_eq!(cft.product, Product::Chromium);
        assert_eq!(cft.major, "140");

        let chromium = parse_browser_version("Chromium 159.0.8154.107\n").unwrap();
        assert_eq!(chromium.product, Product::Chromium);
        assert_eq!(chromium.major, "159");

        assert!(parse_browser_version("unknown browser").is_err());
    }

    #[test]
    fn parses_profile_directory_flag() {
        assert_eq!(profile_dir(&[]).unwrap(), "Default");
        assert_eq!(
            profile_dir(&["--profile-directory=Profile 1".into()]).unwrap(),
            "Profile 1"
        );
        assert_eq!(
            profile_dir(&["--profile-directory".into(), "Work".into()]).unwrap(),
            "Work"
        );
        for bad in ["", ".", "..", "a/b", "a\\b"] {
            assert!(
                profile_dir(&[format!("--profile-directory={bad}")]).is_err(),
                "{bad}"
            );
        }
    }

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let dir = env::temp_dir().join(format!("zaty-launch-test-{}", random().unwrap()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn registers_chrome_extension_and_preserves_other_preferences() {
        let root = TempDir::new();
        let ext_dir = root.path().join("ext");
        fs::create_dir_all(&ext_dir).unwrap();
        let prefs_path = root.path().join("Default/Preferences");

        // Fresh empty profile directory.
        register_chrome_extension(root.path(), "Default", "aaaa", &ext_dir).unwrap();
        let written: Value = serde_json::from_slice(&fs::read(&prefs_path).unwrap()).unwrap();
        assert_eq!(written["extensions"]["ui"]["developer_mode"], json!(true));
        assert_eq!(
            written["extensions"]["settings"]["aaaa"]["location"],
            json!(4)
        );
        assert_eq!(
            written["extensions"]["settings"]["aaaa"]["newAllowFileAccess"],
            json!(true)
        );
        assert_eq!(
            written["extensions"]["settings"]["aaaa"]["path"],
            json!(ext_dir.to_string_lossy())
        );

        // Existing profile with unrelated keys and another extension.
        atomic(
            &prefs_path,
            serde_json::to_vec(&json!({
                "browser": {"check_default_browser": false},
                "extensions": {
                    "settings": {
                        "other": {"location": 1, "path": "/elsewhere"}
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        register_chrome_extension(root.path(), "Default", "bbbb", &ext_dir).unwrap();
        let merged: Value = serde_json::from_slice(&fs::read(&prefs_path).unwrap()).unwrap();
        assert_eq!(merged["browser"]["check_default_browser"], json!(false));
        assert_eq!(
            merged["extensions"]["settings"]["other"]["location"],
            json!(1)
        );
        assert_eq!(merged["extensions"]["ui"]["developer_mode"], json!(true));
        assert_eq!(
            merged["extensions"]["settings"]["bbbb"]["location"],
            json!(4)
        );
    }

    #[test]
    fn rejects_foreign_chrome_profile_and_browser_switch() {
        let root = TempDir::new();
        let p = Profile {
            name: "test".into(),
            dir: root.path().join("profile"),
            config: root.path().join("test.toml"),
            plugins: root.path().join("plugins"),
        };
        fs::create_dir_all(&p.dir).unwrap();

        // Non-empty custom Chrome profile without zaty marker must be rejected.
        let personal = root.path().join("personal");
        fs::create_dir_all(personal.join("Default")).unwrap();
        fs::write(personal.join("Default/Preferences"), "{}").unwrap();
        assert!(
            claim_profile_ownership(&p, &personal, "Default", "aaaa", Product::Chrome).is_err()
        );

        // Empty custom Chrome profile is enrolled and bound to chrome.
        let dedicated = root.path().join("dedicated");
        fs::create_dir_all(&dedicated).unwrap();
        claim_profile_ownership(&p, &dedicated, "Default", "aaaa", Product::Chrome).unwrap();
        assert!(
            claim_profile_ownership(&p, &dedicated, "Default", "aaaa", Product::Chromium).is_err()
        );
    }
}
