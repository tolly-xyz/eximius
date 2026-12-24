const std = @import("std");
const Io = std.Io;

const config = @import("config.zig");
const Bridge = @import("bridge.zig").Bridge;
const Server = @import("server.zig").Server;
const install = @import("install.zig");

const usage =
    \\Drive a browser over HTTP. The browser starts zatypota itself; you only
    \\need to register it.
    \\
    \\  zatypota install                        register with installed browsers
    \\  zatypota install --user-data-dir DIR    register with one browser profile
    \\  zatypota token                          print the API token
    \\  zatypota --version
    \\
    \\Set ZATYPOTA_PORT in the browser's environment to change the port (42069).
    \\Set ZATYPOTA_CONFIG_DIR, there and in your shell, to move the token.
    \\
;

pub fn main(init: std.process.Init) !void {
    const io = init.io;
    const arena = init.arena.allocator();
    const args = try init.minimal.args.toSlice(arena);

    var out_buffer: [4096]u8 = undefined;
    var stdout: Io.File.Writer = .initStreaming(.stdout(), io, &out_buffer);
    const out = &stdout.interface;

    const command: []const u8 = if (args.len > 1) args[1] else "";
    // Chrome passes the calling extension's origin as the first argument.
    if (std.mem.startsWith(u8, command, "chrome-extension://")) return host(init, out);

    if (std.mem.eql(u8, command, "install")) {
        const dir: ?[]const u8 = switch (args.len) {
            2 => null,
            4 => if (std.mem.eql(u8, args[2], "--user-data-dir")) args[3] else std.process.fatal("unknown option {s}", .{args[2]}),
            else => std.process.fatal("usage: zatypota install [--user-data-dir DIR]", .{}),
        };
        install.install(io, arena, init.environ_map, dir, out) catch |err| switch (err) {
            error.NoBrowserFound => std.process.fatal("no browser profile found; pass --user-data-dir DIR", .{}),
            else => return err,
        };
        _ = try config.ensureToken(io, arena, init.environ_map);
    } else if (std.mem.eql(u8, command, "token")) {
        try out.print("{s}\n", .{&(try config.ensureToken(io, arena, init.environ_map))});
    } else if (std.mem.eql(u8, command, "--version")) {
        try out.print("{s}\n", .{@import("build_options").version});
    } else {
        try out.writeAll(usage);
        try out.flush();
        if (command.len > 0 and !std.mem.eql(u8, command, "--help")) std.process.exit(2);
    }
    try out.flush();
}

fn host(init: std.process.Init, out: *Io.Writer) !void {
    const io = init.io;
    var bridge: Bridge = .{ .io = io, .gpa = init.gpa, .out = out };

    const port = config.port(init.environ_map) catch
        return fatal(&bridge, "ZATYPOTA_PORT isn't a port number", .{});
    const token = config.ensureToken(io, init.arena.allocator(), init.environ_map) catch |err|
        return fatal(&bridge, "couldn't read or create the API token: {t}", .{err});

    const address: Io.net.IpAddress = .{ .ip4 = .loopback(port) };
    // Reusing the address lets us restart without waiting for old connections to
    // expire. It also lets two hosts share a port and split its requests, so
    // check for another one first.
    if (address.connect(io, .{ .mode = .stream })) |other| {
        other.close(io);
        return fatal(&bridge, "port {d} is already in use; give this browser its own ZATYPOTA_PORT", .{port});
    } else |_| {}
    var listener = address.listen(io, .{ .reuse_address = true }) catch |err|
        return fatal(&bridge, "couldn't listen on 127.0.0.1:{d}: {t}", .{ port, err });
    try bridge.send(.{ .listening = port });

    var server: Server = .{ .io = io, .gpa = init.gpa, .bridge = &bridge, .token = token };
    _ = try io.concurrent(Server.run, .{ &server, &listener });

    var in_buffer: [64 * 1024]u8 = undefined;
    var stdin: Io.File.Reader = .initStreaming(.stdin(), io, &in_buffer);
    bridge.receiveAll(&stdin.interface) catch |err| std.log.err("native messaging: {t}", .{err});
    // The browser is gone, so there's nothing left to answer open requests with.
    std.process.exit(0);
}

/// Tells the extension why we're quitting, so that its popup can show it.
fn fatal(bridge: *Bridge, comptime format: []const u8, args: anytype) !void {
    const reason = try std.fmt.allocPrint(bridge.gpa, format, args);
    try bridge.send(.{ .fatal = reason });
    std.process.exit(1);
}

test {
    _ = @import("bridge.zig");
    _ = @import("config.zig");
    _ = @import("server.zig");
}
