//! The CLI resolves a profile once. The native host reads its launch snapshot.
pub mod plugins;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize, Default, Debug)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub network: bool,
    pub browser: Browser,
    pub server: Server,
    pub extension: Extension,
}

#[derive(Serialize, Deserialize, Default, Debug)]
#[serde(default, deny_unknown_fields)]
pub struct Browser {
    pub executable: Option<String>,
    pub user_data_dir: Option<PathBuf>,
    pub headless: bool,
    pub flags: Vec<String>,
}

#[derive(Serialize, Deserialize, Default, Debug)]
#[serde(default, deny_unknown_fields)]
pub struct Server {
    pub port: Option<u16>,
}

#[derive(Serialize, Deserialize, Default, Debug)]
#[serde(default, deny_unknown_fields)]
#[cfg_attr(feature = "codegen", derive(ts_rs::TS))]
pub struct Extension {
    pub sites: Vec<String>,
}

pub fn validate_filter(f: &zatypota_api::Filter) -> anyhow::Result<()> {
    const TYPES: &str =
        "document, stylesheet, image, media, font, script, fetch, websocket, eventsource, other";
    if let Some(types) = &f.types {
        ensure!(
            !types.is_empty(),
            "types must be a list with at least one type"
        );
        for t in types {
            ensure!(
                t == "all" || TYPES.split(", ").any(|v| v == t),
                "unknown type {t}; use {TYPES} or all"
            )
        }
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
pub struct Launch {
    pub browser: String,
    pub user_data_dir: PathBuf,
    pub flags: Vec<String>,
    pub headless: bool,
    pub port: u16,
    pub network: bool,
    pub plugins: PathBuf,
    #[serde(default)]
    pub sites: Vec<String>,
}

pub fn atomic(path: &Path, bytes: impl AsRef<[u8]>) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    tmp.write_all(bytes.as_ref())?;
    tmp.persist(path)?;
    Ok(())
}

pub fn random() -> Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

pub fn secret(path: &Path) -> Result<String> {
    let key = fs::read_to_string(path)?.trim().to_string();
    ensure!(
        key.len() == 64 && key.bytes().all(|c| c.is_ascii_hexdigit()),
        "invalid {}",
        path.display()
    );
    Ok(key)
}

pub fn root(key: &str, default: &str) -> Result<PathBuf> {
    let dir = match env::var_os(key).filter(|s| !s.is_empty()) {
        Some(d) => PathBuf::from(d),
        None => PathBuf::from(env::var("HOME")?).join(default),
    };
    Ok(std::path::absolute(dir)?.join("zatypota"))
}

pub struct Profile {
    pub name: String,
    pub dir: PathBuf,
    pub config: PathBuf,
    pub plugins: PathBuf,
}

impl Profile {
    pub fn new(name: &str) -> Result<Self> {
        ensure!(plugins::valid(name), "invalid profile name {name}");
        let config = root("XDG_CONFIG_HOME", ".config")?;
        Ok(Self {
            name: name.into(),
            dir: root("XDG_DATA_HOME", ".local/share")?
                .join("profiles")
                .join(name),
            config: config.join("profiles").join(format!("{name}.json")),
            plugins: config.join("plugins"),
        })
    }

    pub fn settings(&self) -> Result<Config> {
        if !self.config.try_exists()? {
            return Ok(Config::default());
        }
        serde_json::from_slice(&fs::read(&self.config)?)
            .with_context(|| format!("invalid config {}", self.config.display()))
    }

    pub fn launch(&self) -> Result<Launch> {
        Ok(serde_json::from_slice(&fs::read(
            self.dir.join("launch.json"),
        )?)?)
    }

    pub fn token(&self) -> Result<String> {
        secret(&self.dir.join("token"))
    }
}

#[test]
fn profile_formats() {
    let config: Config = serde_json::from_slice(
        br#"{"browser":{"executable":"chrome","flags":["--test"]},"server":{"port":4312},"extension":{"sites":["localhost"]}}"#,
    )
    .unwrap();
    assert_eq!(config.browser.executable.as_deref(), Some("chrome"));
    assert_eq!(config.browser.flags, ["--test"]);
    assert_eq!(config.server.port, Some(4312));
    assert_eq!(config.extension.sites, ["localhost"]);
    assert!(serde_json::from_slice::<Config>(br#"{"port":3}"#).is_err());
    assert!(serde_json::from_slice::<Config>(br#"{"browser":"chrome"}"#).is_err());
    assert!(serde_json::from_slice::<Config>(br#"{"extension":{"site":[]}}"#).is_err());
}
