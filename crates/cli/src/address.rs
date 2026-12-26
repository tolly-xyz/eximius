use anyhow::{Context, Result, bail, ensure};
use url::{Host, ParseError, Url};
use zatypota_common::plugins;

pub fn open_args(args: &[impl AsRef<str>]) -> Result<(Option<&str>, Option<String>)> {
    // A lone profile name is ambiguous with a single-label DNS name.
    let (profile, target) = match args {
        [] => return Ok((None, None)),
        [name] if plugins::valid(name.as_ref()) => return Ok((Some(name.as_ref()), None)),
        [target] => (None, target),
        [name, target] | [target, name] if plugins::valid(name.as_ref()) => {
            (Some(name.as_ref()), target)
        }
        _ => bail!("usage: zaty open [PROFILE] [URL]"),
    };
    Ok((profile, Some(parse(target.as_ref())?)))
}

pub fn parse(input: &str) -> Result<String> {
    let input = input.trim();
    match Url::parse(input) {
        Ok(url) => {
            // WHATWG parses localhost:3000/path as an opaque URL with scheme
            // "localhost". Prefer host:port for a numeric first path segment.
            let first = url.path().split('/').next().unwrap_or_default();
            let host_port = url.cannot_be_a_base()
                && url.scheme() != "tel"
                && (first.bytes().all(|c| c.is_ascii_digit())
                    || url.scheme() == "localhost"
                    || url.scheme().contains('.'));
            if !host_port {
                return Ok(input.to_owned());
            }
        }
        Err(ParseError::RelativeUrlWithoutBase) => {}
        Err(err) => return Err(err).context("invalid URL"),
    }
    let target = input.strip_prefix("//").unwrap_or(input);
    ensure!(
        !target.starts_with('/') && !target.is_empty(),
        "expected a host or URL"
    );
    let url = Url::parse(&format!("https://{target}")).context("invalid host or port")?;
    let local = match url.host() {
        Some(Host::Domain(name)) => {
            let name = name.trim_end_matches('.');
            name == "localhost" || name.ends_with(".localhost")
        }
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => bail!("expected a host"),
    };
    // Keep the original port even if it was the temporary scheme's default.
    let scheme = if local { "http" } else { "https" };
    Ok(format!("{scheme}://{target}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        for (input, expected) in [
            ("localhost:3000", "http://localhost:3000"),
            ("intranet:3000/assets", "https://intranet:3000/assets"),
            ("example.org", "https://example.org"),
            ("dev.localhost:443/path", "http://dev.localhost:443/path"),
            ("127.0.0.1:8080/x", "http://127.0.0.1:8080/x"),
            ("[::1]:9000?q=a:b", "http://[::1]:9000?q=a:b"),
            ("example.com:8443/x", "https://example.com:8443/x"),
            (
                "example.com/a:b?next=http://x",
                "https://example.com/a:b?next=http://x",
            ),
            ("https://localhost:3000", "https://localhost:3000"),
            ("http://example.com", "http://example.com"),
            ("about:blank", "about:blank"),
            ("data:text/plain,hello", "data:text/plain,hello"),
            ("file:///tmp/index.html", "file:///tmp/index.html"),
            ("tel:1234", "tel:1234"),
        ] {
            assert_eq!(parse(input).unwrap(), expected);
            assert_eq!(open_args(&[input]).unwrap(), (None, Some(expected.into())));
        }
        for input in [
            "localhost:65536",
            "example.org:abc",
            "[::1",
            "http://",
            "/path",
            "bad host",
        ] {
            assert!(parse(input).is_err(), "{input}");
        }
    }

    #[test]
    fn separates_profiles_from_urls() {
        assert_eq!(open_args(&["work"]).unwrap(), (Some("work"), None));
        for args in [["work", "localhost:3000"], ["localhost:3000", "work"]] {
            assert_eq!(
                open_args(&args).unwrap(),
                (Some("work"), Some("http://localhost:3000".into()))
            );
        }
        assert!(open_args(&["example.org", "https://example.net"]).is_err());
    }
}
