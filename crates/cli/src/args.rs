use clap::{Args, Command, CommandFactory, Parser, Subcommand, ValueEnum};
use std::path::PathBuf;
use zatypota_api::{Filter, Place};

#[derive(Parser)]
#[command(name = "zaty", version, about = "Drive a browser over HTTP")]
pub struct Cli {
    /// Which browser profile to use
    #[arg(
        short,
        long,
        env = "ZATY_PROFILE",
        hide_env_values = true,
        default_value = "default",
        global = true
    )]
    pub profile: String,
    /// Which tab to use (ZATY_TAB or the current tab)
    #[arg(long, global = true)]
    pub tab: Option<String>,
    /// How long to wait for an answer (foreground default 30000 ms, jobs unlimited)
    #[arg(long, value_name = "MS", global = true, value_parser = clap::value_parser!(u64).range(1..=600000))]
    pub timeout: Option<u64>,
    #[command(subcommand)]
    pub command: Local,
}

#[derive(Subcommand)]
pub enum Local {
    /// start a browser in the background; --network lets it record traffic, and --restart reopens a running one with its tabs
    #[command(override_usage = "zaty open [PROFILE] [URL] [-- BROWSER_FLAG...]")]
    Open(OpenOptions),
    /// run an MCP server over stdio for this profile
    #[command(override_usage = "zaty mcp [-- BROWSER_FLAG...]")]
    Mcp(McpOptions),
    /// quit it
    #[command(override_usage = "zaty close [PROFILE]")]
    Close { name: Option<String> },
    /// list profiles and whether they're running
    #[command(override_usage = "zaty list")]
    List,
    /// show the browser's and server's log
    #[command(override_usage = "zaty logs [PROFILE] [-f]")]
    Logs {
        name: Option<String>,
        #[arg(short = 'f')]
        follow: bool,
    },
    /// print ZATY_URL and ZATY_TOKEN, for other HTTP clients
    #[command(override_usage = "zaty env [PROFILE]")]
    Env { name: Option<String> },
    /// print instructions for AI agents, as a SKILL.md
    #[command(override_usage = "zaty skill")]
    Skill,
    #[command(flatten)]
    Browser(Browser),
}

#[derive(Subcommand)]
pub enum Browser {
    /// go to a page, in the current tab or a new one
    #[command(override_usage = "zaty goto URL [--new]")]
    Goto {
        url: String,
        #[arg(long)]
        new: bool,
    },
    /// go back
    #[command(override_usage = "zaty back")]
    Back,
    /// go forward
    #[command(override_usage = "zaty forward")]
    Forward,
    /// reload the page
    #[command(override_usage = "zaty reload")]
    Reload,
    /// list tabs; * marks the current one
    #[command(override_usage = "zaty tabs")]
    Tabs,
    /// make a tab the current one
    #[command(override_usage = "zaty use TAB")]
    Use { number: String },
    /// close a tab
    #[command(override_usage = "zaty close-tab [TAB]")]
    CloseTab { number: Option<String> },
    /// outline the page, or part of it, with refs like [e12]
    #[command(override_usage = "zaty snapshot [TARGET]")]
    Snapshot { target: Option<String> },
    /// show only the parts of the snapshot around some text
    #[command(override_usage = "zaty find TEXT")]
    Find { text: String },
    /// print the page's plain text, or an element's
    #[command(override_usage = "zaty text [TARGET]")]
    Text { target: Option<String> },
    /// save a picture of the visible page (screenshot.png)
    #[command(override_usage = "zaty screenshot [FILE]")]
    Screenshot {
        #[arg(default_value = "screenshot.png")]
        file: String,
    },
    /// click an element or a point
    #[command(override_usage = "zaty click TARGET | X Y")]
    Click {
        #[command(flatten)]
        point: Point,
        #[arg(long)]
        double: bool,
        #[arg(long)]
        right: bool,
    },
    /// move the mouse there
    #[command(override_usage = "zaty hover TARGET | X Y")]
    Hover(Point),
    /// replace a field's content; - reads stdin
    #[command(override_usage = "zaty fill TARGET TEXT|-|--secret")]
    Fill {
        target: String,
        #[command(flatten)]
        input: TextInput,
    },
    /// type into whatever has focus; - reads stdin
    #[command(override_usage = "zaty type TEXT|-|--secret")]
    Type(TextInput),
    /// press a key, such as Enter or Control+A
    #[command(override_usage = "zaty press KEY")]
    Press { key: String },
    /// choose from a drop-down, by label or value
    #[command(override_usage = "zaty select TARGET OPTION")]
    Select { target: String, option: String },
    /// choose files for a file input
    #[command(override_usage = "zaty upload TARGET FILE...")]
    Upload {
        target: String,
        #[arg(required=true,num_args=1..=99)]
        files: Vec<PathBuf>,
    },
    /// scroll down by some pixels, or up if negative
    #[command(override_usage = "zaty scroll DISTANCE [TARGET]")]
    Scroll {
        distance: f64,
        target: Option<String>,
    },
    /// wait until the page has some text, an element or a URL
    #[command(override_usage = "zaty wait [TEXT]")]
    Wait {
        text: Option<String>,
        #[arg(long)]
        selector: Option<String>,
        #[arg(long)]
        url: Option<String>,
        #[arg(long)]
        gone: bool,
    },
    /// show or answer an alert, confirm or prompt
    #[command(override_usage = "zaty dialog [accept [TEXT] | dismiss]")]
    Dialog {
        answer: Option<Dialog>,
        text: Option<String>,
    },
    /// run code apart from the page's own scripts, or among them with --main
    #[command(override_usage = "zaty eval [--background] JAVASCRIPT")]
    Eval {
        expression: String,
        /// Print a job ID and return immediately
        #[arg(long)]
        background: bool,
        #[arg(long)]
        main: bool,
    },
    /// record fetches and live messages, list them, or print one in full; follow prints each in full as it comes
    #[command(
        override_usage = "zaty network start [URL_PART] [--type=…] | show [NUMBER] [--after=…] | stop | follow [URL_PART] [--type=…]",
        after_help = CAPTURE_WARNING,
        subcommand
    )]
    Network(Network),
    /// list or manage background jobs
    #[command(override_usage = "zaty jobs [show|follow|wait|result|cancel ID]")]
    Jobs {
        #[command(subcommand)]
        action: Option<Jobs>,
    },
    /// run a plugin's action, or say which there are; NAME=- reads stdin
    #[command(override_usage="zaty run [--background] [PLUGIN [ACTION [NAME=VALUE...]]]", after_long_help=include_str!("../../../docs/plugins.md"))]
    Run {
        /// Submit a single-value action and print its job ID
        #[arg(long, requires = "action")]
        background: bool,
        plugin: Option<String>,
        action: Option<String>,
        #[arg(num_args=0..=98)]
        args: Vec<String>,
    },
    /// make a raw API request
    #[command(override_usage = "zaty call METHOD PATH [JSON|-]")]
    Call {
        method: String,
        path: String,
        body: Option<String>,
    },
}

#[derive(Args)]
pub struct McpOptions {
    #[command(flatten)]
    pub launch: LaunchOptions,
    /// directory agents may upload files from (default: profile's uploads folder)
    #[arg(long, value_name = "PATH")]
    pub upload_dir: Option<PathBuf>,
}

#[derive(Args, Default)]
pub struct OpenOptions {
    #[arg(num_args=0..=2)]
    pub targets: Vec<String>,
    #[command(flatten)]
    pub launch: LaunchOptions,
    /// Record traffic in the new tab from its first request (implies --network)
    #[arg(long)]
    pub capture: bool,
    /// Only record URLs containing this string
    #[arg(long = "match", requires = "capture")]
    pub url_part: Option<String>,
    /// Comma-separated traffic types for --capture
    #[arg(long = "type", value_delimiter = ',', requires = "capture")]
    pub types: Option<Vec<String>>,
    #[arg(long)]
    pub restart: bool,
}

#[derive(Args, Default, Clone, PartialEq, Eq)]
pub struct LaunchOptions {
    #[arg(last = true, allow_hyphen_values = true)]
    pub flags: Vec<String>,
    #[arg(long, conflicts_with = "headed")]
    pub headless: bool,
    #[arg(long)]
    pub headed: bool,
    #[arg(long)]
    pub network: bool,
    #[arg(long)]
    pub port: Option<u16>,
    #[arg(long)]
    pub browser: Option<String>,
    #[arg(long)]
    pub user_data_dir: Option<PathBuf>,
}

#[derive(Args)]
pub struct Point {
    target_or_x: String,
    y: Option<f64>,
}

impl Point {
    pub fn place(self) -> anyhow::Result<Place> {
        let (target, x) = match self.y {
            Some(_) => (None, Some(self.target_or_x.parse()?)),
            None => (Some(self.target_or_x), None),
        };
        Ok(Place {
            target,
            x,
            y: self.y,
            button: None,
            count: None,
        })
    }
}

#[derive(Args)]
pub struct TextInput {
    pub text: Option<String>,
    #[arg(long)]
    pub submit: bool,
    #[arg(long)]
    pub secret: bool,
}

#[derive(Clone, Copy, ValueEnum)]
pub enum Dialog {
    Accept,
    Dismiss,
}

const CAPTURE_WARNING: &str = "Avoid following or recording two tabs at once. If both request the same URL at about\n\
    the same time, zaty can show the wrong tab's response even if you follow only one.";

#[derive(Subcommand)]
pub enum Jobs {
    Show {
        id: String,
    },
    Follow {
        id: String,
    },
    /// Print the terminal summary. A wait timeout leaves the job running.
    Wait {
        id: String,
    },
    Result {
        id: String,
    },
    Cancel {
        id: String,
    },
}

#[derive(Subcommand)]
pub enum Network {
    #[command(after_help = CAPTURE_WARNING)]
    Start(Capture),
    Show {
        number: Option<u32>,
        #[arg(long)]
        after: Option<u32>,
    },
    Stop,
    #[command(after_help = CAPTURE_WARNING)]
    Follow(Capture),
}

#[derive(Args, Clone)]
pub struct Capture {
    url_part: Option<String>,
    #[arg(long = "type", value_delimiter = ',')]
    types: Option<Vec<String>>,
}

impl From<Capture> for Filter {
    fn from(input: Capture) -> Self {
        Self {
            r#match: input.url_part,
            types: input.types,
        }
    }
}

pub fn command() -> Command {
    // Preserve negative positional values, including expressions such as `eval -1`.
    let cmd = Cli::command().mut_subcommands(|command| {
        command.mut_args(|arg| {
            if arg.is_positional() {
                arg.allow_negative_numbers(true)
            } else {
                arg
            }
        })
    });
    // The skill and top-level help both include the full command grammar.
    // Render into a growable string so even the longest synopsis stays intact.
    let mut help = String::from("{about}\n\n{usage-heading} {usage}\n\nCommands:\n");
    for command in cmd.get_subcommands() {
        let usage = command.clone().render_usage().to_string();
        help.push_str("  ");
        help.push_str(usage.trim_start_matches("Usage: "));
        for arg in command.get_arguments() {
            if let Some(name) = arg.get_long() {
                let flag = format!("--{name}");
                if !usage.contains(&flag) {
                    help.push_str(" [");
                    help.push_str(&flag);
                    if arg.get_action().takes_values() {
                        help.push_str("=…");
                    }
                    help.push(']');
                }
            }
        }
        if let Some(about) = command.get_about() {
            help.push_str("\n      ");
            help.push_str(&about.to_string());
        }
        help.push('\n');
    }
    help.push_str("\nA TARGET is a ref from the last snapshot, like e12, or a CSS selector.\n\nOptions:\n{options}");
    cmd.help_template(help)
}
