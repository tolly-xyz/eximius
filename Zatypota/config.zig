//! Where the API token lives and which port to use.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const EnvMap = std.process.Environ.Map;

pub const default_port: u16 = 42069;
pub const token_len = 64;
pub const Token = [token_len]u8;

pub fn port(env: *const EnvMap) !u16 {
    const text = env.get("ZATYPOTA_PORT") orelse return default_port;
    return std.fmt.parseInt(u16, text, 10) catch error.InvalidPort;
}

pub fn dir(arena: Allocator, env: *const EnvMap) ![]const u8 {
    // For browsers that start zatypota with a different HOME than your shell's.
    if (env.get("ZATYPOTA_CONFIG_DIR")) |path| return path;
    if (env.get("XDG_CONFIG_HOME")) |base| {
        if (base.len > 0) return std.fs.path.join(arena, &.{ base, "eximius" });
    }
    const home = env.get("HOME") orelse return error.NoHomeDirectory;
    return std.fs.path.join(arena, &.{ home, ".config", "eximius" });
}

pub fn readToken(io: Io, arena: Allocator, env: *const EnvMap) !Token {
    const path = try std.fs.path.join(arena, &.{ try dir(arena, env), "token" });
    const text = try Io.Dir.cwd().readFileAlloc(io, path, arena, .limited(1024));
    const trimmed = std.mem.trim(u8, text, " \t\r\n");
    if (trimmed.len != token_len) return error.MalformedToken;
    return trimmed[0..token_len].*;
}

/// Reads the token, creating it (readable only by the user) on first use.
pub fn ensureToken(io: Io, arena: Allocator, env: *const EnvMap) !Token {
    return readToken(io, arena, env) catch |err| switch (err) {
        error.FileNotFound => {
            var secret: [token_len / 2]u8 = undefined;
            try io.randomSecure(&secret);
            const token = std.fmt.bytesToHex(secret, .lower);

            const parent = try dir(arena, env);
            try Io.Dir.cwd().createDirPath(io, parent);
            Io.Dir.cwd().writeFile(io, .{
                .sub_path = try std.fs.path.join(arena, &.{ parent, "token" }),
                .data = &token,
                .flags = .{ .exclusive = true, .permissions = .fromMode(0o600) },
            }) catch |write_err| switch (write_err) {
                // another browser profile's host got there first
                error.PathAlreadyExists => return readToken(io, arena, env),
                else => return write_err,
            };
            return token;
        },
        else => return err,
    };
}

test port {
    var env = EnvMap.init(std.testing.allocator);
    defer env.deinit();
    try std.testing.expectEqual(default_port, try port(&env));
    try env.put("ZATYPOTA_PORT", "8080");
    try std.testing.expectEqual(8080, try port(&env));
    try env.put("ZATYPOTA_PORT", "nope");
    try std.testing.expectError(error.InvalidPort, port(&env));
}

test ensureToken {
    const io = std.testing.io;
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    var env = EnvMap.init(std.testing.allocator);
    defer env.deinit();
    try env.put("XDG_CONFIG_HOME", try tmp.dir.realPathFileAlloc(io, ".", arena));

    try std.testing.expectError(error.FileNotFound, readToken(io, arena, &env));
    const created = try ensureToken(io, arena, &env);
    try std.testing.expectEqualStrings(&created, &(try ensureToken(io, arena, &env)));
}
