use clap::{Arg, ArgAction, Command};
pub fn command() -> Command {
    let cmd = Command::new("zaty")
        .version(env!("CARGO_PKG_VERSION"))
        .about("Drive a browser over HTTP")
        .subcommand_required(true)
        .arg_required_else_help(true)
        .arg(
            Arg::new("profile")
                .short('p')
                .long("profile")
                .env("ZATY_PROFILE")
                .hide_env_values(true)
                .help("Which browser profile to use")
                .default_value("default")
                .global(true),
        )
        .arg(
            Arg::new("tab")
                .long("tab")
                .help("Which tab to use (ZATY_TAB or the current tab)")
                .global(true),
        )
        .arg(
            Arg::new("timeout")
                .long("timeout")
                .value_name("MS")
                .help("How long to wait for an answer (default 30000 ms)")
                .global(true)
                .value_parser(clap::value_parser!(u64).range(1..=600000)),
        );

    // Keep the printed command grammar next to positional limits and flags.
    fn sub(name: &'static str, usage: &str, help: &'static str, min: usize, max: usize) -> Command {
        let mut sub = Command::new(name)
            .about(help)
            .override_usage(format!("zaty {name} {usage}").trim_end().to_owned());
        if max > 0 {
            sub = sub.arg(
                Arg::new("args")
                    .num_args(min..=max)
                    .required(min != 0)
                    .allow_negative_numbers(true),
            );
        }
        sub
    }
    fn flag(name: &'static str) -> Arg {
        Arg::new(name).long(name).action(ArgAction::SetTrue)
    }
    fn option(name: &'static str) -> Arg {
        Arg::new(name).long(name)
    }
    let commands = [
        sub("open", "[PROFILE] [URL] [-- BROWSER_FLAG...]",
            "start a browser in the background; --network lets it record traffic, and --restart reopens a running one with its tabs", 0, 2)
            .arg(Arg::new("flags").last(true).num_args(0..).allow_hyphen_values(true))
            .arg(flag("headless"))
            .arg(flag("headed"))
            .arg(flag("network"))
            .arg(flag("restart"))
            .arg(option("port"))
            .arg(option("browser"))
            .arg(option("user-data-dir")),
        sub("close", "[PROFILE]",
            "quit it", 0, 1),
        sub("list", "",
            "list profiles and whether they're running", 0, 0),
        sub("logs", "[PROFILE] [-f]",
            "show the browser's and server's log", 0, 1)
            .arg(Arg::new("f").short('f').action(ArgAction::SetTrue)),
        sub("env", "[PROFILE]",
            "print ZATY_URL and ZATY_TOKEN, for other HTTP clients", 0, 1),
        sub("skill", "",
            "print instructions for AI agents, as a SKILL.md", 0, 0),
        sub("goto", "URL [--new]",
            "go to a page, in the current tab or a new one", 1, 1)
            .arg(flag("new")),
        sub("back", "",
            "go back", 0, 0),
        sub("forward", "",
            "go forward", 0, 0),
        sub("reload", "",
            "reload the page", 0, 0),
        sub("tabs", "",
            "list tabs; * marks the current one", 0, 0),
        sub("use", "TAB",
            "make a tab the current one", 1, 1),
        sub("close-tab", "[TAB]",
            "close a tab", 0, 1),
        sub("snapshot", "[TARGET]",
            "outline the page, or part of it, with refs like [e12]", 0, 1),
        sub("find", "TEXT",
            "show only the parts of the snapshot around some text", 1, 1),
        sub("text", "[TARGET]",
            "print the page's plain text, or an element's", 0, 1),
        sub("screenshot", "[FILE]",
            "save a picture of the visible page (screenshot.png)", 0, 1),
        sub("click", "TARGET | X Y",
            "click an element or a point", 1, 2)
            .arg(flag("double"))
            .arg(flag("right")),
        sub("hover", "TARGET | X Y",
            "move the mouse there", 1, 2),
        sub("fill", "TARGET TEXT|-|--secret",
            "replace a field's content; - reads stdin", 1, 2)
            .arg(flag("submit"))
            .arg(flag("secret")),
        sub("type", "TEXT|-|--secret",
            "type into whatever has focus; - reads stdin", 0, 1)
            .arg(flag("submit"))
            .arg(flag("secret")),
        sub("press", "KEY",
            "press a key, such as Enter or Control+A", 1, 1),
        sub("select", "TARGET OPTION",
            "choose from a drop-down, by label or value", 2, 2),
        sub("upload", "TARGET FILE...",
            "choose files for a file input", 2, 100),
        sub("scroll", "DISTANCE [TARGET]",
            "scroll down by some pixels, or up if negative", 1, 2),
        sub("wait", "[TEXT]",
            "wait until the page has some text, an element or a URL", 0, 1)
            .arg(option("selector"))
            .arg(option("url"))
            .arg(flag("gone")),
        sub("dialog", "[accept [TEXT] | dismiss]",
            "show or answer an alert, confirm or prompt", 0, 2),
        sub("eval", "JAVASCRIPT",
            "run code apart from the page's own scripts, or among them with --main", 1, 1)
            .arg(flag("main")),
        sub("network", "start [URL_PART] | show [NUMBER] | stop | follow [URL_PART]",
            "record fetches and live messages, list them, or print one in full; follow prints each in full as it comes", 1, 2)
            .arg(option("type"))
            .arg(option("after")),
        sub("run", "[PLUGIN [ACTION [NAME=VALUE...]]]",
            "run a plugin's action, or say which there are; NAME=- reads stdin", 0, 100)
            .after_long_help(include_str!("../../../docs/plugins.md")),
        sub("call", "METHOD PATH [JSON|-]",
            "make a raw API request", 2, 3),
    ];

    // The skill and top-level help both include the full command grammar.
    // Render into a growable string so even the longest synopsis stays intact.
    let mut help = String::from("{about}\n\n{usage-heading} {usage}\n\nCommands:\n");
    for command in &commands {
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
    cmd.subcommands(commands).help_template(help)
}
