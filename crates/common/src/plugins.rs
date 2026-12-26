use anyhow::{Context, Result, bail, ensure};
use std::{fs, path::Path};
use zatypota_api::{Action, Argument, Filter, Plugin};
pub fn valid(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}
fn words(line: &str) -> (&str, &str) {
    let (word, rest) = line
        .trim()
        .split_once(char::is_whitespace)
        .unwrap_or((line.trim(), ""));
    (word, rest.trim())
}
fn line(actions: &mut Vec<Action>, text: &str) -> Result<()> {
    let Some(text) = text.trim().strip_prefix("//") else {
        return Ok(());
    };
    let (tag, rest) = words(text);
    let (word, description) = words(rest);
    if tag == "@action" {
        ensure!(!word.is_empty(), "@action needs a name");
        ensure!(
            valid(word),
            "an action can't be called {word}; use letters, digits, - and _"
        );
        ensure!(
            !actions.iter().any(|a| a.name == word),
            "there's another action called {word}"
        );
        let (url, after) = words(description);
        let address = url.contains("://").then(|| url.to_string());
        if address.is_some() {
            ensure!(
                !url.trim_end_matches('*').contains('*'),
                "a * can only be at the end of an address"
            );
            ensure!(
                url.matches('{').count() == url.matches('}').count(),
                "the address has a {{ without a }}"
            );
            for name in placeholders(url) {
                ensure!(valid(name), "{{{name}}} should be the name of an argument")
            }
        }
        actions.push(Action {
            name: word.into(),
            description: if address.is_some() {
                after
            } else {
                description
            }
            .into(),
            address,
            args: vec![],
            network: None,
        });
        return Ok(());
    }
    if !matches!(tag, "@network" | "@arg") {
        return Ok(());
    }
    let action = actions
        .last_mut()
        .with_context(|| format!("{tag} should be below the @action that it's about"))?;
    if tag == "@arg" {
        let name = word
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(word);
        ensure!(!word.is_empty(), "@arg needs a name");
        ensure!(
            valid(name),
            "an argument can't be called {name}; use letters, digits, - and _"
        );
        ensure!(
            !action.args.iter().any(|a| a.name == name),
            "{name} already has a line"
        );
        action.args.push(Argument {
            name: name.into(),
            description: description.into(),
            required: word == name,
        });
    } else {
        let mut filter = Filter {
            r#match: None,
            types: None,
        };
        let mut args = rest.split_whitespace();
        while let Some(w) = args.next() {
            let types = if w == "--type" {
                Some(args.next().context("--type needs a list")?)
            } else {
                w.strip_prefix("--type=")
            };
            if let Some(list) = types {
                anyhow::ensure!(!list.is_empty(), "--type needs a list");
                filter.types = Some(list.split(',').map(String::from).collect());
            } else if filter.r#match.is_none() {
                filter.r#match = Some(w.into())
            } else {
                bail!("@network takes [URL_PART] [--type LIST]")
            }
        }
        action.network = Some(filter);
    }
    Ok(())
}
fn placeholders(s: &str) -> impl Iterator<Item = &str> {
    s.split('{')
        .skip(1)
        .filter_map(|s| s.split_once('}').map(|v| v.0))
}
pub fn parse(name: &str, source: &str) -> Plugin {
    let mut p = Plugin {
        name: name.into(),
        actions: vec![],
        error: None,
    };
    for (i, text) in source.lines().enumerate() {
        if let Err(e) = line(&mut p.actions, text) {
            p.error = Some(format!("{name}.js:{}: {e}", i + 1));
            p.actions.clear();
            return p;
        }
    }
    for a in &mut p.actions {
        for key in placeholders(a.address.as_deref().unwrap_or_default()) {
            if !a.args.iter().any(|k| k.name == key) {
                a.args.push(Argument {
                    name: key.into(),
                    required: false,
                    description: String::new(),
                })
            }
        }
    }
    p
}
/// Enforce the same source limit for discovery and invocation.
pub fn source(path: &Path) -> Result<String> {
    use std::io::Read;
    const LIMIT: u64 = 8 * 1024 * 1024;
    let mut text = String::new();
    let file = fs::File::open(path)?;
    ensure!(file.metadata()?.is_file(), "expected a regular file");
    file.take(LIMIT + 1).read_to_string(&mut text)?;
    ensure!(text.len() <= LIMIT as usize, "plugin exceeds 8 MiB");
    Ok(text)
}
pub fn all(dir: &Path) -> Result<Vec<Plugin>> {
    let mut out = vec![];
    if dir.try_exists()? {
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            if let Some(name) = path
                .file_name()
                .and_then(|s| s.to_str())
                .and_then(|s| s.strip_suffix(".js"))
                .filter(|s| valid(s))
            {
                out.push(match source(&path) {
                    Ok(text) => parse(name, &text),
                    Err(e) => Plugin {
                        name: name.into(),
                        actions: vec![],
                        error: Some(format!("couldn't read {}: {e}", path.display())),
                    },
                });
            }
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}
pub fn names<'a>(items: impl Iterator<Item = &'a str>) -> String {
    let v: Vec<_> = items.collect();
    match v.split_last() {
        Some((last, others)) if !others.is_empty() => format!("{} and {last}", others.join(", ")),
        _ => v.join(""),
    }
}
pub fn missing(dir: &Path, list: &[Plugin], name: &str) -> String {
    if list.is_empty() {
        format!("there are no plugins in {}", dir.display())
    } else {
        format!(
            "there's no plugin called {name}, only {}",
            names(list.iter().map(|p| p.name.as_str()))
        )
    }
}
pub fn action<'a>(p: &'a Plugin, name: &str) -> Result<&'a Action> {
    if let Some(e) = &p.error {
        bail!("{e}")
    }
    ensure!(!p.actions.is_empty(), "{}.js has no @action lines", p.name);
    p.actions.iter().find(|a| a.name == name).with_context(|| {
        format!(
            "{} has no action called {name}, only {}",
            p.name,
            names(p.actions.iter().map(|a| a.name.as_str()))
        )
    })
}
pub fn check(plugin: &str, a: &Action, args: &serde_json::Value) -> Result<()> {
    let label = format!("{plugin} {}", a.name);
    for k in args
        .as_object()
        .context("the request body must be a JSON object")?
        .keys()
    {
        ensure!(
            !a.args.is_empty(),
            "{label} takes no arguments; {plugin}.js has no @arg lines for it"
        );
        ensure!(
            a.args.iter().any(|arg| &arg.name == k),
            "{label} takes {}, not {k}; see the @arg lines in {plugin}.js",
            names(a.args.iter().map(|v| v.name.as_str()))
        );
    }
    for arg in &a.args {
        let k = &arg.name;
        let val = &args[k];
        if val.is_null() {
            let d = &arg.description;
            ensure!(
                !arg.required,
                "{label} needs {k}{}{d}",
                if d.is_empty() { "" } else { ": " }
            )
        } else if placeholders(a.address.as_deref().unwrap_or_default()).any(|s| s == k) {
            ensure!(val != "", "{k} is empty");
            ensure!(
                val.is_string() || val.is_number(),
                "{k} should be text or a number"
            )
        }
    }
    Ok(())
}

#[test]
fn describes_actions_and_validates_arguments() {
    let p = parse(
        "demo",
        "// @action load https://example.test/{id} Open\n// @arg text Required\n// @network abc --type fetch,document\n",
    );
    let a = action(&p, "load").unwrap();
    assert_eq!(a.args[1].name, "id");
    assert!(!a.args[1].required);
    assert_eq!(
        a.network.as_ref().unwrap().types.as_ref().unwrap(),
        &["fetch", "document"]
    );
    let alt = parse(
        "demo",
        "// @action load\n// @network --type=fetch,document abc\n",
    );
    let filter = action(&alt, "load").unwrap().network.as_ref().unwrap();
    assert_eq!(filter.r#match.as_deref(), Some("abc"));
    assert_eq!(filter.types, a.network.as_ref().unwrap().types);
    for args in [
        serde_json::json!({}),
        serde_json::json!({"text":"a","id":""}),
        serde_json::json!({"text":"a","other":1}),
    ] {
        assert!(check("demo", a, &args).is_err());
    }
    assert!(check("demo", a, &serde_json::json!({"text":"a","id":2})).is_ok());
    assert!(
        parse("demo", "// @arg orphan")
            .error
            .unwrap()
            .contains("demo.js:1")
    );
}
