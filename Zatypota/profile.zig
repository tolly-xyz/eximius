//! A profile is a named setup: which browser to run, on which browser data and
//! port. Its config is the user's to write, and optional. Everything zaty itself
//! writes goes in its data directory.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const cwd = Io.Dir.cwd;

pub const default_name = "default";
const default_port = 42069;

/// ~/.config/zatypota/profiles/NAME.json
pub const Config = struct {
    browser: ?[]const u8 = null,
    user_data_dir: ?[]const u8 = null,
    port: ?u16 = null,
    headless: bool = false,
    /// whether its traffic can be recorded, which pages have a slight chance to notice
    network: bool = false,
    /// extra browser flags
    flags: []const []const u8 = &.{},
    /// If there are any, the only sites that zaty will open, read or act on.
    sites: []const []const u8 = &.{},
};

/// What the browser was last started with.
pub const Launch = struct {
    port: u16,
    headless: bool,
    browser: []const u8,
    user_data_dir: []const u8,
    plugins: []const u8,
    network: bool = false,
    flags: []const []const u8 = &.{},
};

pub const Token = [64]u8;

pub const Dirs = struct {
    config: []const u8,
    data: []const u8,

    pub fn init(arena: Allocator, env: *const std.process.Environ.Map) !Dirs {
        return .{
            .config = try xdg(arena, env, "XDG_CONFIG_HOME", ".config"),
            .data = try xdg(arena, env, "XDG_DATA_HOME", ".local/share"),
        };
    }

    fn xdg(arena: Allocator, env: *const std.process.Environ.Map, name: []const u8, fallback: []const u8) ![]const u8 {
        if (env.get(name)) |base| {
            if (std.fs.path.isAbsolute(base)) return join(arena, &.{ base, "zatypota" });
        }
        const home = env.get("HOME") orelse return error.NoHomeDirectory;
        return join(arena, &.{ home, fallback, "zatypota" });
    }

    pub fn plugins(dirs: Dirs, arena: Allocator) ![]const u8 {
        return join(arena, &.{ dirs.config, "plugins" });
    }

    /// Every profile that has a config or has been opened, sorted.
    pub fn names(dirs: Dirs, io: Io, arena: Allocator) ![]const []const u8 {
        var found: std.StringArrayHashMapUnmanaged(void) = .empty;
        try found.put(arena, default_name, {});
        for ([_][]const u8{ dirs.config, dirs.data }) |base| {
            const path = try join(arena, &.{ base, "profiles" });
            var dir = cwd().openDir(io, path, .{ .iterate = true }) catch continue;
            defer dir.close(io);
            var it = dir.iterate();
            while (try it.next(io)) |entry| {
                const name = if (std.mem.endsWith(u8, entry.name, ".json")) entry.name[0 .. entry.name.len - 5] else entry.name;
                if (validName(name)) try found.put(arena, try arena.dupe(u8, name), {});
            }
        }
        const list = found.keys();
        std.mem.sort([]const u8, list, {}, struct {
            fn lessThan(_: void, a: []const u8, b: []const u8) bool {
                return std.mem.lessThan(u8, a, b);
            }
        }.lessThan);
        return list;
    }
};

pub const Profile = struct {
    name: []const u8,
    dirs: Dirs,
    /// holds the token, port, log, unpacked extension and, by default, the browser's data
    dir: []const u8,

    pub fn init(arena: Allocator, dirs: Dirs, name: []const u8) !Profile {
        if (!validName(name)) return error.BadProfileName;
        return .{ .name = name, .dirs = dirs, .dir = try join(arena, &.{ dirs.data, "profiles", name }) };
    }

    pub fn path(p: Profile, arena: Allocator, name: []const u8) ![]const u8 {
        return join(arena, &.{ p.dir, name });
    }

    pub fn configPath(p: Profile, arena: Allocator) ![]const u8 {
        const file = try std.fmt.allocPrint(arena, "{s}.json", .{p.name});
        return join(arena, &.{ p.dirs.config, "profiles", file });
    }

    pub fn config(p: Profile, io: Io, arena: Allocator) !Config {
        const file = try p.configPath(arena);
        const text = cwd().readFileAlloc(io, file, arena, .limited(1024 * 1024)) catch |err| switch (err) {
            error.FileNotFound => return .{},
            else => return err,
        };
        var scanner: std.json.Scanner = .initCompleteInput(arena, text);
        var diagnostics: std.json.Diagnostics = .{};
        scanner.enableDiagnostics(&diagnostics);
        return std.json.parseFromTokenSourceLeaky(Config, arena, &scanner, .{}) catch |err|
            std.process.fatal("{s}:{d}: {t}", .{ file, diagnostics.getLine(), err });
    }

    pub fn launch(p: Profile, io: Io, arena: Allocator) !Launch {
        const text = try cwd().readFileAlloc(io, try p.path(arena, "launch.json"), arena, .limited(64 * 1024));
        return std.json.parseFromSliceLeaky(Launch, arena, text, .{ .ignore_unknown_fields = true });
    }

    pub fn saveLaunch(p: Profile, io: Io, arena: Allocator, value: Launch) !void {
        const text = try std.json.Stringify.valueAlloc(arena, value, .{});
        try cwd().writeFile(io, .{ .sub_path = try p.path(arena, "launch.json"), .data = text });
    }

    /// Why the server couldn't start, for `zaty open` to report.
    pub fn failure(p: Profile, io: Io, arena: Allocator) ?[]const u8 {
        return cwd().readFileAlloc(io, p.path(arena, "failure") catch return null, arena, .limited(4096)) catch null;
    }

    pub fn setFailure(p: Profile, io: Io, arena: Allocator, reason: ?[]const u8) !void {
        const file = try p.path(arena, "failure");
        if (reason) |text| return cwd().writeFile(io, .{ .sub_path = file, .data = text });
        cwd().deleteFile(io, file) catch |err| if (err != error.FileNotFound) return err;
    }

    pub fn token(p: Profile, io: Io, arena: Allocator) !Token {
        const text = try cwd().readFileAlloc(io, try p.path(arena, "token"), arena, .limited(1024));
        const trimmed = std.mem.trim(u8, text, " \t\r\n");
        if (trimmed.len != @typeInfo(Token).array.len) return error.MalformedToken;
        return trimmed[0..@typeInfo(Token).array.len].*;
    }

    /// Creates the data directory, readable only by the user, and the token.
    pub fn create(p: Profile, io: Io, arena: Allocator) !void {
        _ = try cwd().createDirPathStatus(io, p.dir, .fromMode(0o700));
        if (p.token(io, arena)) |_| return else |err| if (err != error.FileNotFound) return err;
        var secret: [32]u8 = undefined;
        try io.randomSecure(&secret);
        try cwd().writeFile(io, .{
            .sub_path = try p.path(arena, "token"),
            .data = &std.fmt.bytesToHex(secret, .lower),
            .flags = .{ .permissions = .fromMode(0o600) },
        });
    }

    /// The port this profile was given the first time it was opened.
    fn savedPort(p: Profile, io: Io, arena: Allocator) ?u16 {
        const text = cwd().readFileAlloc(io, p.path(arena, "port") catch return null, arena, .limited(16)) catch return null;
        return std.fmt.parseInt(u16, std.mem.trim(u8, text, " \n"), 10) catch null;
    }

    pub fn port(p: Profile, io: Io, arena: Allocator, conf: Config) !u16 {
        if (conf.port) |chosen| return chosen;
        if (std.mem.eql(u8, p.name, default_name)) return default_port;
        if (p.savedPort(io, arena)) |saved| return saved;

        // Two profiles opened at the same moment mustn't pick the same one.
        const lock = try cwd().createFile(io, try join(arena, &.{ p.dirs.data, "ports.lock" }), .{ .lock = .exclusive });
        defer lock.close(io);
        var taken: std.ArrayList(u16) = .empty;
        for (try p.dirs.names(io, arena)) |name| {
            const other: Profile = try .init(arena, p.dirs, name);
            if (other.savedPort(io, arena)) |value| try taken.append(arena, value);
        }
        var candidate: u16 = default_port + 1;
        while (std.mem.findScalar(u16, taken.items, candidate) != null or listening(io, candidate)) candidate += 1;
        try cwd().writeFile(io, .{
            .sub_path = try p.path(arena, "port"),
            .data = try std.fmt.allocPrint(arena, "{d}\n", .{candidate}),
        });
        return candidate;
    }
};

pub fn listening(io: Io, port: u16) bool {
    const address: Io.net.IpAddress = .{ .ip4 = .loopback(port) };
    const stream = address.connect(io, .{ .mode = .stream }) catch return false;
    stream.close(io);
    return true;
}

/// Names become file names, so keep them simple.
pub fn validName(name: []const u8) bool {
    if (name.len == 0 or name.len > 64) return false;
    for (name) |c| if (!std.ascii.isAlphanumeric(c) and c != '-' and c != '_') return false;
    return true;
}

fn join(arena: Allocator, parts: []const []const u8) ![]const u8 {
    return std.fs.path.join(arena, parts);
}

test validName {
    try std.testing.expect(validName("work-2"));
    try std.testing.expect(!validName(""));
    try std.testing.expect(!validName("../work"));
}

test "profiles get their own token and port" {
    const io = std.testing.io;
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const root = try tmp.dir.realPathFileAlloc(io, ".", arena);
    const dirs: Dirs = .{ .config = try join(arena, &.{ root, "c" }), .data = try join(arena, &.{ root, "d" }) };

    const a: Profile = try .init(arena, dirs, "a");
    const b: Profile = try .init(arena, dirs, "b");
    try a.create(io, arena);
    try b.create(io, arena);
    const token_a = try a.token(io, arena);
    try std.testing.expect(!std.mem.eql(u8, &token_a, &(try b.token(io, arena))));
    try a.create(io, arena);
    try std.testing.expectEqualStrings(&token_a, &(try a.token(io, arena)));

    const port_a = try a.port(io, arena, .{});
    try std.testing.expect(port_a > default_port);
    try std.testing.expectEqual(port_a, try a.port(io, arena, .{}));
    try std.testing.expect(port_a != try b.port(io, arena, .{}));
    try std.testing.expectEqual(5, try a.port(io, arena, .{ .port = 5 }));

    const names = try dirs.names(io, arena);
    try std.testing.expectEqual(3, names.len);
    try std.testing.expectEqualStrings("a", names[0]);
}
