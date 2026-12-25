//! Sets up a profile's extension and starts a browser with it.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const cwd = Io.Dir.cwd;
const fatal = std.process.fatal;

const profiles = @import("profile.zig");
const traffic = @import("traffic.zig");
const Client = @import("client.zig").Client;
const Profile = profiles.Profile;

/// Built by `bun run build`.
const extension_tar = @embedFile("extension.tar");
const host_name = "xyz.tolly.zatypota";
/// Tells the native host, which the browser starts, which profile it's for.
pub const profile_env = "ZATY_PROFILE_DIR";
const start_timeout_ms = 30_000;

pub fn open(init: std.process.Init, profile: Profile, conf: profiles.Config, tabs: enum { fresh, restored }) !void {
    const io = init.io;
    const arena = init.arena.allocator();
    try profile.create(io, arena);

    const user_data_dir = if (conf.user_data_dir) |dir| try absolute(init, dir) else try profile.path(arena, "browser");
    if (browserRunning(io, arena, user_data_dir))
        fatal("a browser is already using {s}; close it first", .{user_data_dir});
    const port = try profile.port(io, arena, conf);
    if (profiles.listening(io, port))
        fatal("port {d} is already in use; pass --port or set one in {s}", .{ port, try profile.configPath(arena) });

    const browser = conf.browser orelse findBrowser(init) orelse
        fatal("couldn't find Chromium; pass --browser or set it in {s}", .{try profile.configPath(arena)});
    const extension = try profile.path(arena, "extension");
    try unpack(io, arena, profile, extension, conf);
    try register(io, arena, profile, user_data_dir);

    var argv: std.ArrayList([]const u8) = .empty;
    try argv.appendSlice(arena, &.{
        browser,
        try std.fmt.allocPrint(arena, "--user-data-dir={s}", .{user_data_dir}),
        try std.fmt.allocPrint(arena, "--load-extension={s}", .{extension}),
        // The debugger banner makes the toolbar taller, which pages can measure.
        "--silent-debugger-extension-api",
        "--no-first-run",
        "--no-default-browser-check",
    });
    if (conf.headless) try argv.appendSlice(arena, &.{
        "--headless=new",
        // Without these, it says it's headless and has an 800x600 screen.
        try userAgentFlag(init, browser),
        "--screen-info={1920x1080}",
        "--window-size=1280,960",
    });
    if (tabs == .restored) try argv.append(arena, "--restore-last-session");
    if (!conf.network) removePipe(io, arena, profile);
    const pipe = if (conf.network) try makePipe(io, arena, profile) else null;
    defer if (pipe) |file| file.close(io);
    if (pipe != null) try argv.appendSlice(arena, &.{
        try std.fmt.allocPrint(arena, "--log-net-log={s}", .{try profile.path(arena, traffic.pipe_path)}),
        "--net-log-capture-mode=Everything",
        // Shows no warning about those flags, which would move the page down.
        "--test-type",
    });
    try argv.appendSlice(arena, conf.flags);
    // Otherwise bodies may still be compressed in the log.
    if (pipe != null) try argv.append(arena, try disableFeature(arena, "RendererSideContentDecoding", conf.flags));

    try profile.saveLaunch(io, arena, .{
        .port = port,
        .headless = conf.headless,
        .browser = browser,
        .user_data_dir = user_data_dir,
        .plugins = try profile.dirs.plugins(arena),
        .network = conf.network,
        .flags = conf.flags,
    });

    try profile.setFailure(io, arena, null);
    const log = try cwd().createFile(io, try profile.path(arena, "log"), .{ .permissions = .fromMode(0o600) });
    defer log.close(io);
    try init.environ_map.put(profile_env, profile.dir);
    var child = std.process.spawn(io, .{
        .argv = argv.items,
        .environ_map = init.environ_map,
        .stdin = .ignore,
        .stdout = .{ .file = log },
        .stderr = .{ .file = log },
        .pgid = 0, // so that Ctrl-C in this terminal doesn't reach it
    }) catch |err| fatal("couldn't start {s}: {t}", .{ browser, err });

    const pid = child.id.?;
    var exited: Io.Event = .unset;
    _ = try io.concurrent(waitForExit, .{ io, &child, &exited });
    const client: Client = .{ .init = init, .profile = profile };
    var waited: u32 = 0;
    while (!client.running()) : (waited += 50) {
        if (exited.isSet()) fatal("the browser quit right away; see `zaty logs {s}`", .{profile.name});
        const problem: ?[]const u8 = profile.failure(io, arena) orelse
            if (waited > start_timeout_ms) "the extension didn't connect" else null;
        if (problem) |reason| {
            removePipe(io, arena, profile);
            std.posix.kill(pid, .TERM) catch {};
            fatal("{s}; see `zaty logs {s}`", .{ reason, profile.name });
        }
        try io.sleep(.fromMilliseconds(50), .awake);
    }
}

/// Makes the pipe that the browser writes its traffic log into. Until we close it,
/// it has a reader: the browser wouldn't start without one, and neither would the
/// host, which is the one that reads it.
pub fn makePipe(io: Io, arena: Allocator, profile: Profile) !Io.File {
    removePipe(io, arena, profile);
    try cwd().createDirPath(io, try profile.path(arena, traffic.pipe_dir));
    const path = try profile.path(arena, traffic.pipe_path);
    const result = std.process.run(arena, io, .{ .argv = &.{ "mkfifo", "-m", "600", path } }) catch null;
    if (result) |ran| if (ran.term == .exited and ran.term.exited == 0)
        return try cwd().openFile(io, path, .{ .mode = .read_write });
    fatal("couldn't create a pipe in {s}, which recording traffic needs; is there a `mkfifo`?", .{profile.dir});
}

/// If the browser found no reader, it would wait for one forever.
fn removePipe(io: Io, arena: Allocator, profile: Profile) void {
    cwd().deleteTree(io, profile.path(arena, traffic.pipe_dir) catch return) catch {};
    cwd().deleteFile(io, profile.path(arena, traffic.open_pipe_path) catch return) catch {};
}

/// Chromium only looks at the last list of these.
fn disableFeature(arena: Allocator, feature: []const u8, flags: []const []const u8) ![]const u8 {
    const prefix = "--disable-features=";
    var others: []const u8 = "";
    for (flags) |flag| others = std.mem.cutPrefix(u8, flag, prefix) orelse others;
    return std.fmt.allocPrint(arena, prefix ++ "{s}{s}{s}", .{ feature, if (others.len > 0) "," else "", others });
}

fn waitForExit(io: Io, child: *std.process.Child, exited: *Io.Event) void {
    _ = child.wait(io) catch {};
    exited.set(io);
}

/// Asks the browser to quit, and waits until it has.
pub fn close(client: Client) !void {
    const io = client.init.io;
    const arena = client.init.arena.allocator();
    const status = client.status() orelse fatal("{s} isn't running", .{client.profile.name});
    const launch = try client.profile.launch(io, arena);
    try std.posix.kill(status.browser_pid, .TERM);
    for (0..200) |_| {
        if (!profiles.listening(io, launch.port) and !browserRunning(io, arena, launch.user_data_dir)) return;
        try io.sleep(.fromMilliseconds(50), .awake);
    }
    fatal("the browser (process {d}) hasn't quit after 10 seconds", .{status.browser_pid});
}

/// Chromium listens on a socket in its data directory while it's running.
fn browserRunning(io: Io, arena: Allocator, user_data_dir: []const u8) bool {
    const link = std.fs.path.join(arena, &.{ user_data_dir, "SingletonSocket" }) catch return false;
    var buffer: [Io.Dir.max_path_bytes]u8 = undefined;
    const len = cwd().readLink(io, link, &buffer) catch return false;
    const address = Io.net.UnixAddress.init(buffer[0..len]) catch return false;
    const stream = address.connect(io) catch return false;
    stream.close(io);
    return true;
}

fn absolute(init: std.process.Init, path: []const u8) ![]const u8 {
    const arena = init.arena.allocator();
    if (std.mem.startsWith(u8, path, "~/"))
        return std.fs.path.join(arena, &.{ init.environ_map.get("HOME") orelse return error.NoHomeDirectory, path[2..] });
    try cwd().createDirPath(init.io, path);
    return cwd().realPathFileAlloc(init.io, path, arena);
}

fn findBrowser(init: std.process.Init) ?[]const u8 {
    const arena = init.arena.allocator();
    var dirs = std.mem.splitScalar(u8, init.environ_map.get("PATH") orelse "", ':');
    while (dirs.next()) |dir| for ([_][]const u8{ "chromium", "chromium-browser" }) |name| {
        const path = std.fs.path.join(arena, &.{ dir, name }) catch return null;
        cwd().access(init.io, path, .{ .execute = true }) catch continue;
        return path;
    };
    const mac = "/Applications/Chromium.app/Contents/MacOS/Chromium";
    cwd().access(init.io, mac, .{ .execute = true }) catch return null;
    return mac;
}

/// The user agent that this browser has when it isn't headless.
fn userAgentFlag(init: std.process.Init, browser: []const u8) ![]const u8 {
    const arena = init.arena.allocator();
    const result = std.process.run(arena, init.io, .{
        .argv = &.{ browser, "--version" },
        .timeout = .{ .duration = .{ .raw = .fromSeconds(10), .clock = .awake } },
    }) catch |err| fatal("couldn't run {s} --version: {t}", .{ browser, err });
    const major = majorVersion(result.stdout) orelse
        fatal("couldn't find a version in the output of {s} --version", .{browser});
    const platform = if (@import("builtin").os.tag == .macos) "Macintosh; Intel Mac OS X 10_15_7" else "X11; Linux x86_64";
    return std.fmt.allocPrint(
        arena,
        "--user-agent=Mozilla/5.0 ({s}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{s}.0.0.0 Safari/537.36",
        .{ platform, major },
    );
}

fn majorVersion(text: []const u8) ?[]const u8 {
    const start = std.mem.findAny(u8, text, "0123456789") orelse return null;
    const end = std.mem.findScalarPos(u8, text, start, '.') orelse return null;
    for (text[start..end]) |c| if (!std.ascii.isDigit(c)) return null;
    return text[start..end];
}

/// Writes out the extension, under an ID that only this profile has.
fn unpack(io: Io, arena: Allocator, profile: Profile, dir_path: []const u8, conf: profiles.Config) !void {
    try cwd().deleteTree(io, dir_path);
    var dir = try cwd().createDirPathOpen(io, dir_path, .{});
    defer dir.close(io);
    var tar: Io.Reader = .fixed(extension_tar);
    try std.tar.extract(io, dir, &tar, .{});

    // Chromium caches the background script under its name, and would keep running
    // an older version. It needs a name that was never used, and a new version.
    const build = try buildNumber(io, arena, profile, extension_tar, conf.network);
    const script = try std.fmt.allocPrint(arena, "background-{d}.js", .{build});
    try dir.rename("background.js", dir, script, io);

    const text = try dir.readFileAlloc(io, "manifest.json", arena, .limited(1024 * 1024));
    var manifest = try std.json.parseFromSliceLeaky(std.json.Value, arena, text, .{});
    try manifest.object.put(arena, "key", .{ .string = try extensionKey(io, arena, profile) });
    try manifest.object.put(arena, "version", .{ .string = try std.fmt.allocPrint(arena, "1.{d}", .{build}) });
    // With this, requests take a detour, which pages have a slight chance to notice.
    if (conf.network) try manifest.object.getPtr("permissions").?.array.append(.{ .string = "webRequest" });
    try manifest.object.getPtr("background").?.object.put(arena, "service_worker", .{ .string = script });
    try dir.writeFile(io, .{ .sub_path = "manifest.json", .data = try std.json.Stringify.valueAlloc(arena, manifest, .{}) });
    try dir.writeFile(io, .{ .sub_path = "settings.json", .data = try std.json.Stringify.valueAlloc(arena, .{ .sites = conf.sites }, .{}) });
}

/// Chromium derives the extension's ID from this. It's meant to be a public key,
/// but any bytes will do. It's from a secret of the profile's, so that sites can't
/// know the ID. The ID must never change, or plugins would lose what they stored.
fn extensionKey(io: Io, arena: Allocator, profile: Profile) ![]const u8 {
    const path = try profile.path(arena, "extension-secret");
    const secret = cwd().readFileAlloc(io, path, arena, .limited(1024)) catch |err| switch (err) {
        error.FileNotFound => secret: {
            var bytes: [32]u8 = undefined;
            try io.randomSecure(&bytes);
            const hex = try arena.dupe(u8, &std.fmt.bytesToHex(bytes, .lower));
            try cwd().writeFile(io, .{ .sub_path = path, .data = hex, .flags = .{ .permissions = .fromMode(0o600) } });
            break :secret hex;
        },
        else => return err,
    };
    return deriveKey(arena, secret);
}

fn deriveKey(arena: Allocator, secret: []const u8) ![]const u8 {
    var hash: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(secret, &hash, .{});
    const encoder = std.base64.standard.Encoder;
    const key = try arena.alloc(u8, encoder.calcSize(32));
    return encoder.encode(key, &hash);
}

/// Counts the changes to the extension that this profile has seen. Going back to
/// an older one counts too, and so does a change to whether it can watch requests:
/// Chromium remembers that, unless there's a new version.
fn buildNumber(io: Io, arena: Allocator, profile: Profile, content: []const u8, network: bool) !u16 {
    const Build = struct { number: u16, sha256: []const u8 };
    var hash: [32]u8 = undefined;
    var hasher: std.crypto.hash.sha2.Sha256 = .init(.{});
    hasher.update(content);
    if (network) hasher.update("network");
    hasher.final(&hash);
    const hex = std.fmt.bytesToHex(hash, .lower);

    const path = try profile.path(arena, "extension-build.json");
    var number: u16 = 1;
    if (cwd().readFileAlloc(io, path, arena, .limited(1024))) |text| {
        const last = try std.json.parseFromSliceLeaky(Build, arena, text, .{});
        if (std.mem.eql(u8, last.sha256, &hex)) return last.number;
        number = last.number + 1;
    } else |err| if (err != error.FileNotFound) return err;
    const build: Build = .{ .number = number, .sha256 = &hex };
    try cwd().writeFile(io, .{ .sub_path = path, .data = try std.json.Stringify.valueAlloc(arena, build, .{}) });
    return number;
}

fn extensionId(key: []const u8) ![32]u8 {
    var bytes: [1024]u8 = undefined;
    const decoder = std.base64.standard.Decoder;
    const len = try decoder.calcSizeForSlice(key);
    try decoder.decode(bytes[0..len], key);
    var hash: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(bytes[0..len], &hash, .{});
    var id: [32]u8 = undefined;
    for (hash[0..16], 0..) |byte, i| {
        id[i * 2] = 'a' + (byte >> 4);
        id[i * 2 + 1] = 'a' + (byte & 15);
    }
    return id;
}

/// Lets the extension start zaty as its native messaging host.
fn register(io: Io, arena: Allocator, profile: Profile, user_data_dir: []const u8) !void {
    const id = try extensionId(try extensionKey(io, arena, profile));
    const manifest = try std.json.Stringify.valueAlloc(arena, .{
        .name = host_name,
        .description = "Drives this browser over HTTP",
        .path = try std.process.executablePathAlloc(io, arena),
        .type = "stdio",
        .allowed_origins = &[_][]const u8{try std.fmt.allocPrint(arena, "chrome-extension://{s}/", .{&id})},
    }, .{});
    const dir = try std.fs.path.join(arena, &.{ user_data_dir, "NativeMessagingHosts" });
    try cwd().createDirPath(io, dir);
    // The browser looks hosts up by file name, so it has to match the name inside.
    try cwd().writeFile(io, .{ .sub_path = try std.fs.path.join(arena, &.{ dir, host_name ++ ".json" }), .data = manifest });
}

test extensionId {
    // The ID that Chromium gave this key.
    try std.testing.expectEqualStrings("jfofdaeaolmfpagaomacojjnahhcbnmd", &(try extensionId("MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAyHbO5N9vKnA7zHvzM2jl4AWtTn1EtBU1vScVr1BVxEZTKyJ1EZmHWrGk7zzfWygbtgRzYXHmTFRT0WB/ACSUkzJUwfGWh3tS86QjPxmRmLtWA0GbUkT/JJmddB/s6UZpgNRj3+r2cs2WNtPNa9KMTDpzyfyJIXyXWpQcI6RXD+vJYz7VfJGBCHeT318XCfo7zPO8ISZR0FL8SBD7VpsFok8TXi22WMmF6XdfecsFiDrruFbK5CehNcgKm04RhzkGtBRPiBQxI89cMg8FF36Abk6uJvHALu2prxirZezxnoTBMaI8m/sUkPuD32J1i7B8JMtFtmtNyGCKL/FQtPDg8wIDAQAB")));
}

test deriveKey {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const key = try deriveKey(arena.allocator(), "secret");
    try std.testing.expectEqualStrings(key, try deriveKey(arena.allocator(), "secret"));
    try std.testing.expect(!std.mem.eql(u8, key, try deriveKey(arena.allocator(), "other")));
}

test majorVersion {
    try std.testing.expectEqualStrings("159", majorVersion("Chromium 159.0.8154.112 \n").?);
    try std.testing.expectEqual(null, majorVersion("Chromium"));
}

test disableFeature {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    try std.testing.expectEqualStrings("--disable-features=A", try disableFeature(arena.allocator(), "A", &.{"--mute-audio"}));
    try std.testing.expectEqualStrings(
        "--disable-features=A,C,D",
        try disableFeature(arena.allocator(), "A", &.{ "--disable-features=B", "--disable-features=C,D" }),
    );
}
