use std::process::Command;

fn output(arg: &str) -> String {
    let result = Command::new(env!("CARGO_BIN_EXE_zaty"))
        .arg(arg)
        .env_remove("ZATY_PROFILE")
        .env_remove("ZATY_TAB")
        .output()
        .unwrap();
    assert!(result.status.success(), "{:?}", result.stderr);
    String::from_utf8(result.stdout).unwrap()
}

#[test]
fn help_and_skill_include_the_full_open_command() {
    let help = output("--help");
    let open = help
        .lines()
        .find(|line| line.contains("zaty open "))
        .unwrap();
    assert!(open.contains("[--user-data-dir=…]"), "{open}");
    let skill = output("skill");
    assert!(skill.contains("## All commands"));
    assert!(skill.contains(help.trim()));
    assert!(skill.trim_end().ends_with("```"));
}

#[test]
fn invalid_network_options_fail_before_launching() {
    for args in [
        &["start", "--after", "5"][..],
        &["follow", "--after", "5"],
        &["stop", "extra"],
        &["show", "--type", "fetch"],
        &["show", "--after", "oops"],
        &["show", "--after", "4294967296"],
        &["show", "-1"],
    ] {
        let result = Command::new(env!("CARGO_BIN_EXE_zaty"))
            .arg("network")
            .args(args)
            .output()
            .unwrap();
        assert_eq!(result.status.code(), Some(2), "{args:?}");
    }
}
