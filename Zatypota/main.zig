const std = @import("std");
const Io = std.Io;

const Bridge = @import("bridge.zig").Bridge;
const Server = @import("server.zig").Server;
const traffic = @import("traffic.zig");
const profiles = @import("profile.zig");
const launcher = @import("launcher.zig");
const cli = @import("cli.zig");

// In release builds too, so that `zaty logs` has something to show.
pub const std_options: std.Options = .{ .log_level = .info };

pub fn main(init: std.process.Init) !void {
    const args = try init.minimal.args.toSlice(init.arena.allocator());
    // Browsers pass the calling extension's origin as the first argument.
    if (args.len > 1 and std.mem.startsWith(u8, args[1], "chrome-extension://")) return host(init);
    return cli.run(init, args[1..]);
}

/// The native messaging host, which the browser starts and stops.
fn host(init: std.process.Init) !void {
    const io = init.io;
    const arena = init.arena.allocator();
    var out_buffer: [64 * 1024]u8 = undefined;
    var stdout: Io.File.Writer = .initStreaming(.stdout(), io, &out_buffer);
    var bridge: Bridge = .{ .io = io, .gpa = init.gpa, .out = &stdout.interface };

    const dir = init.environ_map.get(launcher.profile_env) orelse
        return fail(&bridge, null, "this browser wasn't started with `zaty open`", .{});
    const profile: profiles.Profile = .{
        .name = std.fs.path.basename(dir),
        .dirs = undefined, // the browser may have a different HOME, so use saved paths
        .dir = dir,
    };
    // Before anything that can fail, as the browser may be waiting for it. It's only
    // there if we're meant to record.
    var log: traffic.Traffic = try .init(io, init.gpa, &bridge);
    if (traffic.Traffic.open(io, arena, profile)) |file| {
        _ = try io.concurrent(traffic.Traffic.run, .{ &log, profile, file });
    } else |err| {
        if (err != error.FileNotFound) std.log.warn("couldn't open the browser's traffic log: {t}", .{err});
        log.problem = traffic.broken;
    }
    bridge.traffic = &log;
    const launch = profile.launch(io, arena) catch |err| return fail(&bridge, profile, "couldn't read launch.json: {t}", .{err});
    const token = profile.token(io, arena) catch |err| return fail(&bridge, profile, "couldn't read the token: {t}", .{err});

    // Reusing the address lets us restart without waiting for old connections to
    // expire. It also lets two hosts share a port and split its requests, so
    // check for another one first.
    if (profiles.listening(io, launch.port)) return fail(&bridge, profile, "port {d} is already in use", .{launch.port});
    const address: Io.net.IpAddress = .{ .ip4 = .loopback(launch.port) };
    var listener = address.listen(io, .{ .reuse_address = true }) catch |err|
        return fail(&bridge, profile, "couldn't listen on 127.0.0.1:{d}: {t}", .{ launch.port, err });
    try bridge.send(.{ .listening = launch.port, .push = if (launch.network) @as([]const u8, &log.push_path) else null });
    std.log.info("listening on 127.0.0.1:{d}", .{launch.port});

    var server: Server = .{
        .io = io,
        .gpa = init.gpa,
        .bridge = &bridge,
        .traffic = &log,
        .network = launch.network,
        .token = token,
        .plugins = launch.plugins,
        .extension_plugins = try profile.path(arena, "extension/plugins"),
    };
    _ = try io.concurrent(Server.run, .{ &server, &listener });

    var in_buffer: [64 * 1024]u8 = undefined;
    var stdin: Io.File.Reader = .initStreaming(.stdin(), io, &in_buffer);
    bridge.receiveAll(&stdin.interface) catch |err| std.log.err("native messaging: {t}", .{err});
    // The browser is gone, so there's nothing left to answer open requests with.
    std.process.exit(0);
}

/// Reports a startup problem to the log, `zaty open` and the extension's popup.
fn fail(bridge: *Bridge, profile: ?profiles.Profile, comptime format: []const u8, args: anytype) !void {
    const reason = try std.fmt.allocPrint(bridge.gpa, format, args);
    std.log.err("{s}", .{reason});
    if (profile) |p| p.setFailure(bridge.io, bridge.gpa, reason) catch {};
    try bridge.send(.{ .fatal = reason });
    std.process.exit(1);
}

test {
    _ = @import("bridge.zig");
    _ = @import("cli.zig");
    _ = @import("launcher.zig");
    _ = @import("plugins.zig");
    _ = @import("profile.zig");
    _ = @import("server.zig");
    _ = @import("traffic.zig");
    _ = @import("websocket.zig");
}
