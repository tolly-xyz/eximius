//! The command line. `commands` is the one list of what zaty can do: argument
//! checking, help and the agent skill all come from it.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const fatal = std.process.fatal;

const plugins = @import("plugins.zig");
const profiles = @import("profile.zig");
const launcher = @import("launcher.zig");
const Client = @import("client.zig").Client;
const Profile = profiles.Profile;

const Command = struct {
    name: []const u8,
    /// arguments, as shown in help
    usage: []const u8 = "",
    help: []const u8,
    min: usize = 0,
    max: usize = 0,
    /// allowed options; the ones ending in "=" take a value
    options: []const []const u8 = &.{},
    run: *const fn (*Cli) anyerror!void,
};

const commands = [_]Command{
    .{ .name = "open", .usage = "[PROFILE] [URL] [-- BROWSER_FLAG...]", .help = "start a browser in the background; --network lets it record traffic, and --restart reopens a running one with its tabs", .max = 2, .options = &.{ "headless", "headed", "network", "restart", "port=", "browser=", "user-data-dir=" }, .run = open },
    .{ .name = "close", .usage = "[PROFILE]", .help = "quit it", .max = 1, .run = close },
    .{ .name = "list", .help = "list profiles and whether they're running", .run = list },
    .{ .name = "logs", .usage = "[PROFILE] [-f]", .help = "show the browser's and server's log", .max = 1, .options = &.{"f"}, .run = logs },
    .{ .name = "env", .usage = "[PROFILE]", .help = "print ZATY_URL and ZATY_TOKEN, for other HTTP clients", .max = 1, .run = environment },
    .{ .name = "skill", .help = "print instructions for AI agents, as a SKILL.md", .run = skill },

    .{ .name = "goto", .usage = "URL [--new]", .help = "go to a page, in the current tab or a new one", .min = 1, .max = 1, .options = &.{"new"}, .run = goto },
    .{ .name = "back", .help = "go back", .run = history },
    .{ .name = "forward", .help = "go forward", .run = history },
    .{ .name = "reload", .help = "reload the page", .run = history },
    .{ .name = "tabs", .help = "list tabs; * marks the current one", .run = tabs },
    .{ .name = "use", .usage = "TAB", .help = "make a tab the current one", .min = 1, .max = 1, .run = use },
    .{ .name = "close-tab", .usage = "[TAB]", .help = "close a tab", .max = 1, .run = closeTab },

    .{ .name = "snapshot", .usage = "[TARGET]", .help = "outline the page, or part of it, with refs like [e12]", .max = 1, .run = snapshot },
    .{ .name = "find", .usage = "TEXT", .help = "show only the parts of the snapshot around some text", .min = 1, .max = 1, .run = snapshot },
    .{ .name = "text", .usage = "[TARGET]", .help = "print the page's plain text, or an element's", .max = 1, .run = text },
    .{ .name = "screenshot", .usage = "[FILE]", .help = "save a picture of the visible page (screenshot.png)", .max = 1, .run = screenshot },

    .{ .name = "click", .usage = "TARGET | X Y", .help = "click an element or a point", .min = 1, .max = 2, .options = &.{ "double", "right" }, .run = click },
    .{ .name = "hover", .usage = "TARGET | X Y", .help = "move the mouse there", .min = 1, .max = 2, .run = click },
    .{ .name = "fill", .usage = "TARGET TEXT|-|--secret", .help = "replace a field's content; - reads stdin", .min = 1, .max = 2, .options = &.{ "submit", "secret" }, .run = fill },
    .{ .name = "type", .usage = "TEXT|-|--secret", .help = "type into whatever has focus; - reads stdin", .max = 1, .options = &.{ "submit", "secret" }, .run = fill },
    .{ .name = "press", .usage = "KEY", .help = "press a key, such as Enter or Control+A", .min = 1, .max = 1, .run = press },
    .{ .name = "select", .usage = "TARGET OPTION", .help = "choose from a drop-down, by label or value", .min = 2, .max = 2, .run = select },
    .{ .name = "upload", .usage = "TARGET FILE...", .help = "choose files for a file input", .min = 2, .max = 100, .run = upload },
    .{ .name = "scroll", .usage = "DISTANCE [TARGET]", .help = "scroll down by some pixels, or up if negative", .min = 1, .max = 2, .run = scroll },
    .{ .name = "wait", .usage = "[TEXT]", .help = "wait until the page has some text, an element or a URL", .max = 1, .options = &.{ "selector=", "url=", "gone" }, .run = wait },
    .{ .name = "dialog", .usage = "[accept [TEXT] | dismiss]", .help = "show or answer an alert, confirm or prompt", .max = 2, .run = dialog },

    .{ .name = "eval", .usage = "JAVASCRIPT", .help = "run code apart from the page's own scripts, or among them with --main", .min = 1, .max = 1, .options = &.{"main"}, .run = eval },
    .{ .name = "network", .usage = "start [URL_PART] | show [NUMBER] | stop | follow [URL_PART]", .help = "record fetches and live messages, list them, or print one in full; follow prints each in full as it comes", .min = 1, .max = 2, .options = &.{ "type=", "after=" }, .run = network },
    .{ .name = "run", .usage = "[PLUGIN [ACTION [NAME=VALUE...]]]", .help = "run a plugin's action, or say which there are; NAME=- reads stdin", .max = 100, .run = runPlugin },
    .{ .name = "call", .usage = "METHOD PATH [JSON|-]", .help = "make a raw API request", .min = 2, .max = 3, .run = call },
};

/// These work with every command.
const global_options = [_][]const u8{ "p=", "tab=", "timeout=", "help" };

const Cli = struct {
    init: std.process.Init,
    io: Io,
    arena: Allocator,
    out: *Io.Writer,
    command: *const Command,
    args: []const []const u8,
    /// everything after --
    rest: []const []const u8,
    options: std.StringHashMapUnmanaged([]const u8),
    dirs: profiles.Dirs,
    /// whether anything has been printed of what may go on forever
    streaming: bool = false,
    /// whether we started the browser
    started: bool = false,

    fn arg(c: *Cli, index: usize) ?[]const u8 {
        return if (index < c.args.len) c.args[index] else null;
    }

    fn has(c: *Cli, name: []const u8) bool {
        return c.options.contains(name);
    }

    fn profile(c: *Cli, positional: ?[]const u8) !Profile {
        const name = positional orelse c.options.get("p") orelse
            c.init.environ_map.get("ZATY_PROFILE") orelse profiles.default_name;
        return Profile.init(c.arena, c.dirs, name) catch
            fatal("{s} isn't a profile name; use letters, digits, - and _", .{name});
    }

    fn client(c: *Cli) !Client {
        return .{ .init = c.init, .profile = try c.profile(null) };
    }

    fn tab(c: *Cli) []const u8 {
        const id = c.options.get("tab") orelse c.init.environ_map.get("ZATY_TAB") orelse return "current";
        return checkTab(id);
    }

    fn json(c: *Cli, value: anytype) ![]const u8 {
        return std.json.Stringify.valueAlloc(c.arena, value, .{ .emit_null_optional_fields = false });
    }

    fn stdin(c: *Cli) ![]const u8 {
        var buffer: [4096]u8 = undefined;
        var reader: Io.File.Reader = .initStreaming(.stdin(), c.io, &buffer);
        const all = try reader.interface.allocRemaining(c.arena, .limited(900 * 1024));
        // Commands end their output with a newline that isn't part of it.
        return if (std.mem.endsWith(u8, all, "\n")) all[0 .. all.len - 1] else all;
    }

    /// Makes a request, or explains why it failed and exits.
    fn request(c: *Cli, method: std.http.Method, path: []const u8, body: ?[]const u8) ![]const u8 {
        return c.send(method, path, body, printNow);
    }

    /// The same, for answers that can come in lines, one after another.
    fn send(c: *Cli, method: std.http.Method, path: []const u8, body: ?[]const u8, onLine: fn (*Cli, []const u8) anyerror!void) ![]const u8 {
        const target_client = try c.client();
        const separator: u8 = if (std.mem.findScalar(u8, path, '?') == null) '?' else '&';
        const target = if (c.options.get("timeout")) |ms|
            try std.fmt.allocPrint(c.arena, "{s}{c}timeout={s}", .{ path, separator, ms })
        else
            path;
        const reply = target_client.request(method, target, body, c, onLine) catch |err| switch (err) {
            error.NotRunning => fatal("{0s} isn't running; start it with `zaty open {0s}`", .{target_client.profile.name}),
            error.CutOff => fatal("the answer was cut off", .{}),
            // Never retried: whatever it asked for may have happened.
            else => fatal("lost contact with the browser: {t}", .{err}),
        };
        if (reply.status != .ok) c.failed(reply.body);
        return reply.body;
    }

    fn failed(c: *Cli, body: []const u8) noreturn {
        const Problem = struct { @"error": []const u8, status: u16 = 0 };
        const problem = std.json.parseFromSliceLeaky(Problem, c.arena, body, .{ .ignore_unknown_fields = true }) catch
            fatal("unexpected answer: {s}", .{body});
        std.log.err("{s}", .{problem.@"error"});
        std.process.exit(if (problem.status == 504) 124 else 1); // like `timeout`
    }

    /// Prints something that may have more coming after it.
    fn printNow(c: *Cli, line: []const u8) !void {
        c.printLine(line) catch cantPrint();
        c.out.flush() catch cantPrint();
        if (c.streaming) return;
        c.streaming = true;
        // So that `| head -n 1` ends right away, and not once there's more to print.
        _ = try c.io.concurrent(exitWithReader, .{});
    }

    fn cantPrint() noreturn {
        if (readerGone(0)) std.process.exit(0);
        fatal("couldn't write the output", .{});
    }

    fn exitWithReader() void {
        if (readerGone(-1)) std.process.exit(0);
    }

    fn readerGone(wait_ms: i32) bool {
        var fds = [_]std.posix.pollfd{.{ .fd = 1, .events = 0, .revents = 0 }};
        _ = std.posix.poll(&fds, wait_ms) catch return false;
        return fds[0].revents != 0;
    }

    fn tabPath(c: *Cli, route: []const u8) ![]const u8 {
        return std.fmt.allocPrint(c.arena, "/tabs/{s}/{s}", .{ c.tab(), route });
    }

    fn tabRequest(c: *Cli, method: std.http.Method, route: []const u8, body: ?[]const u8) ![]const u8 {
        return c.request(method, try c.tabPath(route), body);
    }

    /// Does something to the page, then says where that led.
    fn act(c: *Cli, route: []const u8, body: anytype) !void {
        try c.printTab(try c.tabRequest(.POST, route, try c.json(body)));
    }

    fn printTab(c: *Cli, reply: []const u8) !void {
        const result = try std.json.parseFromSliceLeaky(Tab, c.arena, reply, .{ .ignore_unknown_fields = true });
        if (result.closed) return c.out.writeAll("the tab closed\n");
        try c.out.print("{s}\n{s}\n", .{ result.title, result.url });
        for (result.opened) |id| try c.out.print("opened tab {d}; `zaty use {d}` switches to it\n", .{ id, id });
    }

    fn printLine(c: *Cli, line: []const u8) !void {
        try c.out.writeAll(line);
        if (!std.mem.endsWith(u8, line, "\n")) try c.out.writeByte('\n');
    }
};

const Tab = struct {
    id: u64 = 0,
    title: []const u8 = "",
    url: []const u8 = "",
    current: bool = false,
    closed: bool = false,
    opened: []const u64 = &.{},
};

pub fn run(init: std.process.Init, args: []const []const u8) !void {
    const arena = init.arena.allocator();
    // Without one of these, the first connection would take its place, and get
    // whatever we print.
    for (0..3) |fd| if (std.posix.errno(std.posix.system.fcntl(@intCast(fd), std.posix.F.GETFD, @as(usize, 0))) == .BADF) {
        _ = try Io.Dir.openFileAbsolute(init.io, "/dev/null", .{ .mode = .read_write });
    };
    var out_buffer: [4096]u8 = undefined;
    var stdout: Io.File.Writer = .initStreaming(.stdout(), init.io, &out_buffer);
    const out = &stdout.interface;
    defer out.flush() catch {};

    // -p may come first, as in `zaty -p work click e5`.
    var name_index: usize = 0;
    if (args.len > 2 and std.mem.eql(u8, args[0], "-p")) name_index = 2;
    const name = if (name_index < args.len) args[name_index] else "--help";
    if (std.mem.eql(u8, name, "--help") or std.mem.eql(u8, name, "help")) return printHelp(out);
    if (std.mem.eql(u8, name, "--version"))
        return out.print("{s}\n", .{@import("build_options").version});
    const command = for (&commands) |*command| {
        if (std.mem.eql(u8, command.name, name)) break command;
    } else fatal("unknown command {s}; see `zaty --help`", .{name});

    var parsed = parse(arena, command, args[name_index + 1 ..]) catch |err| switch (err) {
        error.Usage => fatal("usage: zaty {s} {s}", .{ command.name, command.usage }),
        else => return err,
    };
    if (name_index > 0) try parsed.options.put(arena, "p", args[1]);
    if (parsed.options.contains("help")) {
        try printCommand(out, command);
        if (command.run == &runPlugin) try out.writeAll("\n" ++ @embedFile("plugins.md"));
        return;
    }

    var cli: Cli = .{
        .init = init,
        .io = init.io,
        .arena = arena,
        .out = out,
        .command = command,
        .args = parsed.args,
        .rest = parsed.rest,
        .options = parsed.options,
        .dirs = try .init(arena, init.environ_map),
    };
    try command.run(&cli);
    // Rather than wait for exitWithReader, or for the browser, which outlives us
    if (cli.streaming or cli.started) {
        try out.flush();
        std.process.exit(0);
    }
}

const Parsed = struct {
    args: []const []const u8,
    rest: []const []const u8,
    options: std.StringHashMapUnmanaged([]const u8),
};

fn parse(arena: Allocator, command: *const Command, args: []const []const u8) !Parsed {
    var positional: std.ArrayList([]const u8) = .empty;
    var options: std.StringHashMapUnmanaged([]const u8) = .empty;
    var rest: []const []const u8 = &.{};
    var i: usize = 0;
    while (i < args.len) : (i += 1) {
        const arg = args[i];
        if (std.mem.eql(u8, arg, "--")) {
            // Only `open` has a use for these. Elsewhere, it lets text start with a dash.
            if (command.run == &open) rest = args[i + 1 ..] else try positional.appendSlice(arena, args[i + 1 ..]);
            break;
        }
        const is_option = arg.len > 1 and arg[0] == '-' and !std.ascii.isDigit(arg[1]);
        if (!is_option) {
            try positional.append(arena, arg);
            continue;
        }
        const stripped = std.mem.trimStart(u8, arg, "-");
        const equals = std.mem.findScalar(u8, stripped, '=');
        const name = stripped[0 .. equals orelse stripped.len];
        const takes_value = optionKind(command, name) orelse {
            std.log.err("unknown option {s}", .{arg});
            return error.Usage;
        };
        if (!takes_value) {
            if (equals != null) return error.Usage;
            try options.put(arena, name, "");
        } else if (equals) |at| {
            try options.put(arena, name, stripped[at + 1 ..]);
        } else {
            i += 1;
            if (i == args.len) return error.Usage;
            try options.put(arena, name, args[i]);
        }
    }
    if (!options.contains("help") and
        (positional.items.len < command.min or positional.items.len > command.max)) return error.Usage;
    return .{ .args = positional.items, .rest = rest, .options = options };
}

/// Whether an option takes a value, or null if there's no such option.
fn optionKind(command: *const Command, name: []const u8) ?bool {
    for ([_][]const []const u8{ command.options, &global_options }) |list_of_options| {
        for (list_of_options) |option| {
            const takes_value = std.mem.endsWith(u8, option, "=");
            if (std.mem.eql(u8, name, option[0 .. option.len - @intFromBool(takes_value)])) return takes_value;
        }
    }
    return null;
}

fn printCommand(out: *Io.Writer, command: *const Command) !void {
    try out.print("  zaty {s}", .{command.name});
    if (command.usage.len > 0) try out.print(" {s}", .{command.usage});
    for (command.options) |option| {
        if (std.mem.eql(u8, option, "f") or std.mem.find(u8, command.usage, option) != null) continue;
        try out.print(" [--{s}{s}]", .{ option, if (std.mem.endsWith(u8, option, "=")) "…" else "" });
    }
    try out.print("\n      {s}\n", .{command.help});
}

fn printHelp(out: *Io.Writer) !void {
    try out.writeAll("Drives a real Chromium browser.\n\n");
    for (&commands) |*command| try printCommand(out, command);
    try out.writeAll(
        \\
        \\A TARGET is a ref from the last snapshot, like e12, or a CSS selector.
        \\
        \\With any command:
        \\  -p PROFILE      which browser (or ZATY_PROFILE; "default" if neither)
        \\  --tab TAB       which tab (or ZATY_TAB; the current one if neither)
        \\  --timeout MS    how long to wait for an answer (30000)
        \\
    );
}

fn skill(c: *Cli) !void {
    try c.out.writeAll(@embedFile("skill.md"));
    try c.out.writeAll("\n## All commands\n\n```\n");
    try printHelp(c.out);
    try c.out.writeAll("```\n");
}

// Running browsers

fn isUrl(text_value: []const u8) bool {
    return std.mem.findScalar(u8, text_value, ':') != null;
}

fn open(c: *Cli) !void {
    var url: ?[]const u8 = null;
    var name: ?[]const u8 = null;
    for (c.args) |value| {
        const slot = if (isUrl(value)) &url else &name;
        if (slot.* != null) fatal("usage: zaty open {s}", .{c.command.usage});
        slot.* = value;
    }
    const profile = try c.profile(name);
    try c.options.put(c.arena, "p", profile.name);
    if (c.has("headless") and c.has("headed")) fatal("--headless and --headed contradict each other", .{});

    const client = try c.client();
    const status = client.status();
    const again = if (status) |now| c.has("restart") or (c.has("network") and !now.network) else false;
    var conf = if (again) try runningConfig(c, profile) else try profile.config(c.io, c.arena);
    if (c.has("network")) conf.network = true;
    if (c.has("headless")) conf.headless = true;
    if (c.has("headed")) conf.headless = false;
    if (c.options.get("browser")) |value| conf.browser = value;
    if (c.options.get("user-data-dir")) |value| conf.user_data_dir = value;
    if (c.options.get("port")) |value| conf.port = std.fmt.parseInt(u16, value, 10) catch fatal("{s} isn't a port", .{value});
    conf.flags = try std.mem.concat(c.arena, []const u8, &.{ conf.flags, c.rest });

    if (again) {
        try restart(c, client, conf);
    } else if (status != null) {
        const launch = try profile.launch(c.io, c.arena);
        if (launch.headless != conf.headless)
            fatal("{0s} is already running {1s}; `zaty close {0s}` first", .{ profile.name, if (launch.headless) "headless" else "with a window" });
        try c.out.print("{s} is already running\n", .{profile.name});
    } else try launcher.open(c.init, profile, conf, .fresh);

    const launch = try profile.launch(c.io, c.arena);
    try c.out.print("url: http://127.0.0.1:{d}\nlog: {s}\n", .{ launch.port, try profile.path(c.arena, "log") });
    if (url) |value| try c.printTab(try c.request(.POST, "/tabs", try c.json(.{ .url = value })));
    c.started = true;
}

/// What a running browser was opened with. Only `network` is as if it was opened now.
fn runningConfig(c: *Cli, profile: Profile) !profiles.Config {
    var conf = try profile.config(c.io, c.arena);
    const launch = try profile.launch(c.io, c.arena);
    conf.browser = launch.browser;
    conf.user_data_dir = launch.user_data_dir;
    conf.port = launch.port;
    conf.headless = launch.headless;
    conf.flags = launch.flags;
    return conf;
}

/// Closes the browser and opens it differently, with the same tabs. Asks first if
/// there's anything in them.
fn restart(c: *Cli, client: Client, conf: profiles.Config) !void {
    const name = client.profile.name;
    const before = try allTabs(c);
    var used: usize = 0;
    for (before) |tab| used += @intFromBool(!isBlank(tab.url));

    // Anything that would keep it from opening again has to come up now.
    const env = c.init.environ_map;
    if (!conf.headless and @import("builtin").os.tag == .linux and !env.contains("DISPLAY") and !env.contains("WAYLAND_DISPLAY"))
        fatal("{s} has to restart for this, but its window can't be opened from here; run this on its desktop", .{name});
    if (used > 0 and !c.has("restart")) {
        const what = "{s} is open, but not in a way that it can record traffic. It has to restart for that. " ++
            "Its {d} tab{s} will open again, but what's going on in them ends, and unsaved changes may be lost.";
        const args = .{ name, used, if (used == 1) "" else "s" };
        if (!try Io.File.stdin().isTty(c.io)) fatal(what ++ " `zaty open {s} --network --restart` does it.", args ++ .{name});
        std.debug.print(what ++ "\nRestart it now? [y/N] ", args);
        var buffer: [256]u8 = undefined;
        var reader: Io.File.Reader = .initStreaming(.stdin(), c.io, &buffer);
        const answer = std.mem.trim(u8, reader.interface.takeDelimiter('\n') catch null orelse "", " \r");
        if (!std.ascii.eqlIgnoreCase(answer, "y") and !std.ascii.eqlIgnoreCase(answer, "yes")) fatal("left it as it is", .{});
    }

    // Fails here, rather than once the browser is closed.
    if (conf.network) (try launcher.makePipe(c.io, c.arena, client.profile)).close(c.io);

    // Chromium saves its open tabs 2.5 seconds after they change, but not when it quits.
    if (used > 0) try c.io.sleep(.fromSeconds(3), .awake);
    try launcher.close(client);
    try launcher.open(c.init, client.profile, conf, if (used > 0) .restored else .fresh);
    c.started = true;
    if (used == 0) return;

    var after = try allTabs(c);
    for (0..100) |_| {
        if (after.len >= before.len) break;
        try c.io.sleep(.fromMilliseconds(50), .awake);
        after = try allTabs(c);
    }
    // They have new numbers, but come in the same order.
    const chosen = c.tab();
    for (before, 0..) |tab, i| {
        if (i >= after.len) {
            std.log.warn("this tab didn't come back: {s}", .{tab.url});
            continue;
        }
        const id = try std.fmt.allocPrint(c.arena, "{d}", .{after[i].id});
        if (tab.current) _ = try c.request(.POST, try std.fmt.allocPrint(c.arena, "/tabs/{s}/use", .{id}), null);
        if (std.mem.eql(u8, chosen, try std.fmt.allocPrint(c.arena, "{d}", .{tab.id}))) try c.options.put(c.arena, "tab", id);
    }
    std.debug.print("restarted {s}; its tabs have new numbers\n", .{name});
}

fn isBlank(url: []const u8) bool {
    for ([_][]const u8{ "", "about:blank", "chrome://newtab/", "chrome://new-tab-page/" }) |blank|
        if (std.mem.eql(u8, url, blank)) return true;
    return false;
}

/// Makes sure that the browser is one that can record traffic. That's not how it
/// opens otherwise, as pages have a slight chance to notice.
fn allowRecording(c: *Cli) !void {
    const client = try c.client();
    if (client.status()) |status| {
        if (status.network) return;
        var conf = try runningConfig(c, client.profile);
        conf.network = true;
        return restart(c, client, conf);
    }
    var conf = try client.profile.config(c.io, c.arena);
    conf.network = true;
    try launcher.open(c.init, client.profile, conf, .fresh);
    c.started = true;
    std.debug.print("opened {s}\n", .{client.profile.name});
}

fn close(c: *Cli) !void {
    try launcher.close(.{ .init = c.init, .profile = try c.profile(c.arg(0)) });
}

fn list(c: *Cli) !void {
    for (try c.dirs.names(c.io, c.arena)) |name| {
        const profile = try c.profile(name);
        const client: Client = .{ .init = c.init, .profile = profile };
        if (client.running()) {
            const launch = try profile.launch(c.io, c.arena);
            try c.out.print("{s: <16} port {d}  {s}  {s}{s}\n", .{ name, launch.port, if (launch.headless) "headless" else "headed  ", launch.browser, if (launch.network) "  can record" else "" });
        } else try c.out.print("{s: <16} not running\n", .{name});
    }
}

fn logs(c: *Cli) !void {
    const path = try (try c.profile(c.arg(0))).path(c.arena, "log");
    const follow = [_][]const u8{ "tail", "-n", "+1", "-f", path };
    const once = [_][]const u8{ "tail", "-n", "+1", path };
    const err = std.process.replace(c.io, .{ .argv = if (c.has("f")) &follow else &once });
    fatal("couldn't run tail: {t}", .{err});
}

fn environment(c: *Cli) !void {
    const profile = try c.profile(c.arg(0));
    const client: Client = .{ .init = c.init, .profile = profile };
    if (!client.running()) fatal("{0s} isn't running; start it with `zaty open {0s}`", .{profile.name});
    const launch = try profile.launch(c.io, c.arena);
    try c.out.print("export ZATY_URL=http://127.0.0.1:{d}\nexport ZATY_TOKEN={s}\n", .{ launch.port, &(try profile.token(c.io, c.arena)) });
}

// Tabs

fn checkTab(id: []const u8) []const u8 {
    if (std.mem.eql(u8, id, "current")) return id;
    for (id) |char| if (!std.ascii.isDigit(char)) fatal("{s} isn't a tab; see `zaty tabs`", .{id});
    if (id.len == 0) fatal("a tab can't be empty; see `zaty tabs`", .{});
    return id;
}

fn goto(c: *Cli) !void {
    // "example.com" is what people type; "about:blank" and "file:///x" are complete.
    const url = if (isUrl(c.args[0])) c.args[0] else try std.fmt.allocPrint(c.arena, "https://{s}", .{c.args[0]});
    const body = try c.json(.{ .url = url });
    const pinned = c.has("tab") or c.init.environ_map.contains("ZATY_TAB");
    if (!c.has("new")) {
        for (try allTabs(c)) |tab| if (tab.current or pinned) return c.printTab(try c.tabRequest(.POST, "navigate", body));
    }
    try c.printTab(try c.request(.POST, "/tabs", body));
}

fn history(c: *Cli) !void {
    try c.act("navigate", .{ .to = c.command.name });
}

fn allTabs(c: *Cli) ![]const Tab {
    return std.json.parseFromSliceLeaky([]const Tab, c.arena, try c.request(.GET, "/tabs", null), .{ .ignore_unknown_fields = true });
}

fn tabs(c: *Cli) !void {
    for (try allTabs(c)) |tab|
        try c.out.print("{s} {d}  {s}  {s}\n", .{ if (tab.current) "*" else " ", tab.id, tab.title, tab.url });
}

fn use(c: *Cli) !void {
    try c.options.put(c.arena, "tab", c.args[0]);
    try c.act("use", struct {}{}); // .{} would be a list
}

fn closeTab(c: *Cli) !void {
    if (c.arg(0)) |id| try c.options.put(c.arena, "tab", id);
    _ = try c.tabRequest(.DELETE, "", null);
}

// Reading

fn snapshot(c: *Cli) !void {
    const key = if (std.mem.eql(u8, c.command.name, "find")) "find" else "target";
    const route = if (c.arg(0)) |value| try std.fmt.allocPrint(c.arena, "snapshot?{s}={s}", .{ key, try encode(c.arena, value) }) else "snapshot";
    try c.printLine(try c.tabRequest(.GET, route, null));
}

fn text(c: *Cli) !void {
    const route = if (c.arg(0)) |value| try std.fmt.allocPrint(c.arena, "text?target={s}", .{try encode(c.arena, value)}) else "text";
    try c.printLine(try c.tabRequest(.GET, route, null));
}

fn screenshot(c: *Cli) !void {
    const path = c.arg(0) orelse "screenshot.png";
    const lower = try std.ascii.allocLowerString(c.arena, path);
    const jpeg = std.mem.endsWith(u8, lower, ".jpg") or std.mem.endsWith(u8, lower, ".jpeg");
    const picture = try c.tabRequest(.GET, if (jpeg) "screenshot?format=jpeg" else "screenshot", null);
    Io.Dir.cwd().writeFile(c.io, .{ .sub_path = path, .data = picture }) catch |err| fatal("couldn't write {s}: {t}", .{ path, err });
    try c.out.print("{s}\n", .{path});
}

// Acting

fn click(c: *Cli) !void {
    const point: ?[2]f64 = if (c.args.len == 2) .{ try number(c.args[0]), try number(c.args[1]) } else null;
    try c.act(c.command.name, .{
        .target = if (point == null) c.args[0] else null,
        .x = if (point) |p| p[0] else null,
        .y = if (point) |p| p[1] else null,
        .button = if (c.has("right")) "right" else null,
        .count = if (c.has("double")) @as(u8, 2) else null,
    });
}

fn number(value: []const u8) !f64 {
    return std.fmt.parseFloat(f64, value) catch fatal("{s} isn't a number", .{value});
}

fn fill(c: *Cli) !void {
    const fills = std.mem.eql(u8, c.command.name, "fill");
    const given = c.arg(if (fills) 1 else 0);
    const secret = c.has("secret");
    if (secret and given != null) fatal("--secret reads the text from stdin, so that it stays out of the command", .{});
    if (!secret and given == null) fatal("usage: zaty {s} {s}", .{ c.command.name, c.command.usage });
    const from_stdin = secret or std.mem.eql(u8, given.?, "-");
    try c.act("type", .{
        .target = if (fills) c.args[0] else null,
        .text = if (from_stdin) try c.stdin() else given.?,
        .clear = fills,
        .secret = secret,
        .submit = c.has("submit"),
    });
}

fn press(c: *Cli) !void {
    try c.act("press", .{ .key = c.args[0] });
}

fn select(c: *Cli) !void {
    try c.act("select", .{ .target = c.args[0], .option = c.args[1] });
}

fn upload(c: *Cli) !void {
    const files = try c.arena.dupe([]const u8, c.args[1..]);
    for (files) |*file| file.* = Io.Dir.cwd().realPathFileAlloc(c.io, file.*, c.arena) catch |err|
        fatal("couldn't find {s}: {t}", .{ file.*, err });
    try c.act("upload", .{ .target = c.args[0], .files = files });
}

fn scroll(c: *Cli) !void {
    try c.act("scroll", .{ .dy = try number(c.args[0]), .target = c.arg(1) });
}

fn wait(c: *Cli) !void {
    if (c.arg(0) == null and !c.has("selector") and !c.has("url")) fatal("say what to wait for: TEXT, --selector or --url", .{});
    try c.act("wait", .{
        .text = c.arg(0),
        .selector = c.options.get("selector"),
        .url = c.options.get("url"),
        .gone = c.has("gone"),
    });
}

fn dialog(c: *Cli) !void {
    const answer = c.arg(0) orelse return c.printLine(try c.tabRequest(.GET, "dialog", null));
    const accept = std.mem.eql(u8, answer, "accept");
    if (!accept and !std.mem.eql(u8, answer, "dismiss")) fatal("usage: zaty dialog {s}", .{c.command.usage});
    try c.act("dialog", .{ .accept = accept, .text = c.arg(1) });
}

// Everything else

fn eval(c: *Cli) !void {
    const world = if (c.has("main")) "main" else "isolated";
    try c.printLine(try c.tabRequest(.POST, "eval", try c.json(.{ .expression = c.args[0], .world = world })));
}

fn network(c: *Cli) !void {
    const types = c.options.get("type");
    if (std.mem.eql(u8, c.args[0], "start") or std.mem.eql(u8, c.args[0], "follow")) {
        try allowRecording(c);
        // It can start before there's a page.
        if (std.mem.eql(u8, c.tab(), "current")) for (try allTabs(c)) |tab| {
            if (tab.current) break;
        } else {
            _ = try c.request(.POST, "/tabs", "{\"url\":\"about:blank\"}");
        };
    }
    if (std.mem.eql(u8, c.args[0], "start")) {
        _ = try c.tabRequest(.POST, "network", try c.json(.{
            .match = c.arg(1),
            .types = if (types) |list_of_types| try plugins.split(c.arena, list_of_types) else null,
        }));
    } else if (std.mem.eql(u8, c.args[0], "stop")) {
        _ = try c.tabRequest(.DELETE, "network", null);
    } else if (std.mem.eql(u8, c.args[0], "show")) {
        if (c.arg(1)) |id| try printEntry(c, id) else try listEntries(c);
    } else if (std.mem.eql(u8, c.args[0], "follow")) {
        var route: Io.Writer.Allocating = .init(c.arena);
        try route.writer.writeAll("network?follow");
        if (c.arg(1)) |part| try route.writer.print("&match={s}", .{try encode(c.arena, part)});
        if (types) |list_of_types| try route.writer.print("&types={s}", .{try encode(c.arena, list_of_types)});
        _ = try c.send(.GET, try c.tabPath(route.written()), null, printResult);
    } else fatal("usage: zaty network {s}", .{c.command.usage});
}

const Entry = struct {
    id: u64,
    type: []const u8,
    url: []const u8 = "(unknown URL)",
    method: ?[]const u8 = null,
    status: ?u16 = null,
    direction: ?[]const u8 = null,
    event: ?[]const u8 = null,
    size: u64 = 0,
    binary: bool = false,
    preview: []const u8 = "",
    missing: ?[]const u8 = null,
    body: ?[]const u8 = null,
    base64: bool = false,
};

/// Without --after, only this many, to keep it short.
const listed_entries = 50;

fn listEntries(c: *Cli) !void {
    const after = c.options.get("after");
    const route = if (after) |id| try std.fmt.allocPrint(c.arena, "network?after={s}", .{try encode(c.arena, id)}) else "network";
    const reply = try c.tabRequest(.GET, route, null);
    const List = struct { entries: []const Entry, missing: u64 };
    const list_of = try std.json.parseFromSliceLeaky(List, c.arena, reply, .{ .ignore_unknown_fields = true });

    if (list_of.missing > 0) try c.out.print("({d} had to make room for newer ones)\n", .{list_of.missing});
    var entries = list_of.entries;
    if (after == null and entries.len > listed_entries) {
        try c.out.print("({d} older; --after 0 shows them)\n", .{entries.len - listed_entries});
        entries = entries[entries.len - listed_entries ..];
    }
    for (entries) |entry| try printSummary(c, entry);
    if (entries.len == 0) try c.out.writeAll("nothing yet\n");
}

fn printSummary(c: *Cli, entry: Entry) !void {
    try c.out.print("{d}  {s}  ", .{ entry.id, entry.type });
    if (entry.direction) |direction| try c.out.print("{s}  ", .{direction}) else //
    try c.out.print("{s} {d}  ", .{ entry.method orelse "", entry.status orelse 0 });
    try c.out.print("{s}  {d} B  ", .{ entry.url, entry.size });
    if (entry.event) |event| try c.out.print("{s}: ", .{event});
    try c.out.print("{s}\n", .{if (entry.missing) |why| why else if (entry.binary) "(binary)" else entry.preview});
}

/// Only the body, so that it can be piped to something that understands it.
fn printEntry(c: *Cli, id: []const u8) !void {
    const reply = try c.tabRequest(.GET, try std.fmt.allocPrint(c.arena, "network?id={s}", .{try encode(c.arena, id)}), null);
    const entry = try std.json.parseFromSliceLeaky(Entry, c.arena, reply, .{ .ignore_unknown_fields = true });
    const body = entry.body orelse fatal("{s} has no body", .{id});
    if (!entry.base64) return c.printLine(body);
    const decoder = std.base64.standard.Decoder;
    const bytes = try c.arena.alloc(u8, try decoder.calcSizeForSlice(body));
    try decoder.decode(bytes, body);
    try c.out.writeAll(bytes);
}

fn runPlugin(c: *Cli) !void {
    if (c.args.len < 2) return describePlugins(c);
    for (try plugins.all(c.io, c.arena, try c.dirs.plugins(c.arena))) |plugin| if (std.mem.eql(u8, plugin.name, c.args[0])) {
        if (plugin.action(c.args[1])) |action| if (action.network != null) try allowRecording(c);
    };
    var values: std.json.ObjectMap = .empty;
    var read_stdin = false;
    for (c.args[2..]) |pair| {
        const equals = std.mem.findScalar(u8, pair, '=') orelse fatal("{s} should be NAME=VALUE", .{pair});
        var value = pair[equals + 1 ..];
        if (std.mem.eql(u8, value, "-")) {
            if (read_stdin) fatal("only one argument can come from stdin", .{});
            read_stdin = true;
            value = try c.stdin();
        }
        try values.put(c.arena, pair[0..equals], .{ .string = value });
    }
    var path: Io.Writer.Allocating = .init(c.arena);
    try path.writer.print("/plugins/{s}/{s}?log", .{ try encode(c.arena, c.args[0]), try encode(c.arena, c.args[1]) });
    // ZATY_TAB only replaces the current tab, which not every action uses.
    if (c.has("tab")) try path.writer.print("&tab={s}", .{c.tab()}) else //
    if (c.init.environ_map.contains("ZATY_TAB")) try path.writer.print("&current={s}", .{c.tab()});
    _ = try c.send(.POST, path.written(), try c.json(std.json.Value{ .object = values }), printResult);
}

fn describePlugins(c: *Cli) !void {
    const dir = try c.dirs.plugins(c.arena);
    const all = try plugins.all(c.io, c.arena, dir);
    if (c.arg(0)) |name| {
        const found = for (all) |plugin| {
            if (std.mem.eql(u8, plugin.name, name)) break plugin;
        } else fatal("{s}", .{try plugins.noPlugin(c.arena, dir, all, name)});
        if (found.@"error") |problem| fatal("{s}", .{problem});
        return plugins.write(c.out, found);
    }
    if (all.len == 0) return c.out.print("There are no plugins in {s}. `zaty run --help` explains how to write one.\n", .{dir});
    try plugins.writeAll(c.out, all);
    try c.out.writeAll("\n`zaty run PLUGIN` tells you more about a plugin's actions.\n");
}

/// A line is {"value":…}, {"log":"…"} or, only at the end, {"error":"…"}. Results
/// go to stdout and everything about them to stderr, so that they stay apart.
fn printResult(c: *Cli, line: []const u8) !void {
    const start = "{\"value\":";
    if (std.mem.startsWith(u8, line, start)) return c.printNow(line[start.len .. line.len - 1]);
    const entry = std.json.parseFromSlice(struct { log: []const u8 }, c.init.gpa, line, .{}) catch c.failed(line);
    defer entry.deinit();
    std.debug.print("{s}\n", .{entry.value.log});
}

fn call(c: *Cli) !void {
    const method = std.meta.stringToEnum(std.http.Method, c.args[0]) orelse fatal("{s} isn't an HTTP method", .{c.args[0]});
    if (c.args[1][0] != '/') fatal("the path must start with /", .{});
    const body = if (c.arg(2)) |value| if (std.mem.eql(u8, value, "-")) try c.stdin() else value else null;
    try c.out.writeAll(try c.request(method, c.args[1], body));
}

fn encode(arena: Allocator, value: []const u8) ![]const u8 {
    var result: Io.Writer.Allocating = .init(arena);
    for (value) |char| {
        if (std.ascii.isAlphanumeric(char)) try result.writer.writeByte(char) else try result.writer.print("%{X:0>2}", .{char});
    }
    return result.written();
}

fn find(name: []const u8) *const Command {
    for (&commands) |*command| if (std.mem.eql(u8, command.name, name)) return command;
    unreachable;
}

test parse {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    const opened = try parse(arena, find("open"), &.{ "work", "--port=5", "--headless", "--", "--no-sandbox" });
    try std.testing.expectEqualStrings("work", opened.args[0]);
    try std.testing.expectEqualStrings("5", opened.options.get("port").?);
    try std.testing.expect(opened.options.contains("headless"));
    try std.testing.expectEqualStrings("--no-sandbox", opened.rest[0]);

    const scrolled = try parse(arena, find("scroll"), &.{ "-300", "-p", "work" });
    try std.testing.expectEqualStrings("-300", scrolled.args[0]);
    try std.testing.expectEqualStrings("work", scrolled.options.get("p").?);

    const dashed = try parse(arena, find("fill"), &.{ "e1", "--", "--text" });
    try std.testing.expectEqualStrings("--text", dashed.args[1]);

    try std.testing.expectError(error.Usage, parse(arena, find("click"), &.{}));
    try std.testing.expectError(error.Usage, parse(arena, find("press"), &.{ "Enter", "--timeout" }));
}

test encode {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    try std.testing.expectEqualStrings("a%20%26%C3%A9", try encode(arena.allocator(), "a &é"));
}

test printHelp {
    var out: Io.Writer.Allocating = .init(std.testing.allocator);
    defer out.deinit();
    try printHelp(&out.writer);
    try std.testing.expect(std.mem.find(u8, out.written(), "zaty open ") != null);
    try std.testing.expect(std.mem.find(u8, out.written(), "[--user-data-dir=…]") != null);
}
