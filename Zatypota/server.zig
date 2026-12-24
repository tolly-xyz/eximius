//! The HTTP side. It decides who may talk to the browser and forwards what
//! they say; the routes themselves live in the extension.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;

const profile = @import("profile.zig");
const Bridge = @import("bridge.zig").Bridge;
const version = @import("build_options").version;

const default_timeout_ms = 30_000;
const max_timeout_ms = 10 * 60_000;
/// The extension enforces the timeout itself. The extra time lets its more
/// specific error arrive before ours.
const grace_ms = 2_000;
/// Leaves room for JSON escaping within the native messaging limit.
const max_body = 900 * 1024;
const max_plugin = 8 * 1024 * 1024;

pub const Server = struct {
    io: Io,
    gpa: Allocator,
    bridge: *Bridge,
    token: profile.Token,
    /// where the user keeps plugins, and where the extension reads them
    plugins: []const u8,
    extension_plugins: []const u8,

    pub fn run(s: *Server, listener: *Io.net.Server) Io.Cancelable!void {
        var connections: Io.Group = .init;
        defer connections.cancel(s.io);
        while (true) {
            const stream = listener.accept(s.io) catch |err| switch (err) {
                error.Canceled => return error.Canceled,
                else => {
                    std.log.warn("accept: {t}", .{err});
                    try s.io.sleep(.fromMilliseconds(50), .awake);
                    continue;
                },
            };
            connections.concurrent(s.io, serve, .{ s, stream }) catch stream.close(s.io);
        }
    }

    fn serve(s: *Server, stream: Io.net.Stream) Io.Cancelable!void {
        defer stream.close(s.io);
        var in_buffer: [16 * 1024]u8 = undefined;
        var out_buffer: [4 * 1024]u8 = undefined;
        var reader = stream.reader(s.io, &in_buffer);
        var writer = stream.writer(s.io, &out_buffer);
        var http: std.http.Server = .init(&reader.interface, &writer.interface);

        while (true) {
            var request = http.receiveHead() catch return;
            var arena: std.heap.ArenaAllocator = .init(s.gpa);
            defer arena.deinit();
            s.handle(arena.allocator(), &request) catch |err| {
                if (err != error.Dropped) std.log.warn("request failed: {t}", .{err});
                return;
            };
            if (!request.head.keep_alive) return;
        }
    }

    fn handle(s: *Server, arena: Allocator, request: *std.http.Server.Request) !void {
        switch (authorize(request, &s.token)) {
            .ok => {},
            // Web pages can probe localhost. Say nothing, so that they can't
            // tell zatypota from a closed port.
            .drop => return error.Dropped,
            .unauthorized => return fail(request, arena, .unauthorized, "missing or wrong bearer token"),
        }

        const method = @tagName(request.head.method);
        const target = try arena.dupe(u8, request.head.target);
        const timeout = timeoutFrom(target) catch
            return fail(request, arena, .bad_request, "timeout must be 1-600000 milliseconds");

        const path = target[0 .. std.mem.findScalar(u8, target, '?') orelse target.len];
        if (std.mem.eql(u8, path, "/")) {
            const text = try std.json.Stringify.valueAlloc(arena, .{
                .name = "zatypota",
                .version = version,
                .browser_pid = std.posix.getppid(),
            }, .{});
            return request.respond(text, .{ .extra_headers = &.{json_type} });
        }

        var body_buffer: [4 * 1024]u8 = undefined;
        const body_reader = try request.readerExpectContinue(&body_buffer);
        const body = body_reader.allocRemaining(arena, .limited(max_body)) catch |err| switch (err) {
            error.StreamTooLong => return fail(request, arena, .payload_too_large, "request body is over 900 KiB"),
            else => return err,
        };

        s.updatePlugin(arena, path) catch |err|
            std.log.warn("couldn't copy the plugin for {s}: {t}", .{ path, err });

        const start = Io.Clock.awake.now(s.io);
        const parsed = s.bridge.call(
            .{ .method = method, .target = target, .body = body, .timeout = timeout },
            .fromMilliseconds(timeout + grace_ms),
        ) catch |err| return switch (err) {
            error.Timeout => fail(request, arena, .gateway_timeout, "the extension didn't answer in time"),
            error.MessageTooLong => fail(request, arena, .payload_too_large, "request is too big for native messaging"),
            else => fail(request, arena, .bad_gateway, "couldn't reach the extension"),
        };
        defer parsed.deinit();
        const reply = parsed.value;
        // Not the query or the body: they can hold things that shouldn't be logged.
        std.log.info("{s} {s} {d} {d}ms", .{ method, path, reply.status, start.durationTo(Io.Clock.awake.now(s.io)).toMilliseconds() });

        var content = reply.body;
        if (reply.base64) {
            const decoder = std.base64.standard.Decoder;
            const bytes = try arena.alloc(u8, try decoder.calcSizeForSlice(content));
            try decoder.decode(bytes, content);
            content = bytes;
        }
        try request.respond(content, .{
            .status = @fromBackingInt(@intCast(reply.status)),
            .extra_headers = &.{.{ .name = "content-type", .value = reply.type }},
        });
    }

    /// Copies a plugin into the extension if it has changed, so that edits take
    /// effect right away.
    fn updatePlugin(s: *Server, arena: Allocator, path: []const u8) !void {
        const prefix = "/plugins/";
        if (!std.mem.startsWith(u8, path, prefix)) return;
        const rest = path[prefix.len..];
        const name = rest[0 .. std.mem.findScalar(u8, rest, '/') orelse return];
        if (!profile.validName(name)) return;

        const cwd = Io.Dir.cwd();
        const file = try std.fmt.allocPrint(arena, "{s}.js", .{name});
        const from = try std.fs.path.join(arena, &.{ s.plugins, file });
        const to = try std.fs.path.join(arena, &.{ s.extension_plugins, file });
        const source = cwd.readFileAlloc(s.io, from, arena, .limited(max_plugin)) catch |err| switch (err) {
            error.FileNotFound => return cwd.deleteFile(s.io, to) catch {},
            else => return err,
        };
        if (cwd.readFileAlloc(s.io, to, arena, .limited(max_plugin))) |current| {
            if (std.mem.eql(u8, current, source)) return;
        } else |_| {}
        // Replaced in one step, because another request may be reading it.
        try cwd.createDirPath(s.io, s.extension_plugins);
        var atomic = try cwd.createFileAtomic(s.io, to, .{ .replace = true });
        defer atomic.deinit(s.io);
        try atomic.file.writeStreamingAll(s.io, source);
        try atomic.replace(s.io);
    }
};

const json_type: std.http.Header = .{ .name = "content-type", .value = "application/json" };

fn fail(request: *std.http.Server.Request, arena: Allocator, status: std.http.Status, message: []const u8) !void {
    const text = try std.json.Stringify.valueAlloc(arena, .{ .@"error" = message }, .{});
    request.head.keep_alive = false; // there may be an unread body
    try request.respond(text, .{ .status = status, .extra_headers = &.{json_type}, .keep_alive = false });
}

const Verdict = enum { ok, drop, unauthorized };

fn authorize(request: *const std.http.Server.Request, token: *const profile.Token) Verdict {
    var authorized = false;
    var local = false;
    var it = request.iterateHeaders();
    while (it.next()) |header| {
        // Browsers add these to requests made by pages, and pages can't remove
        // them. (Not all of Sec-Fetch-*: Node's fetch sends Sec-Fetch-Mode.)
        if (std.ascii.eqlIgnoreCase(header.name, "origin")) return .drop;
        if (std.ascii.eqlIgnoreCase(header.name, "sec-fetch-site")) return .drop;
        // Stops DNS rebinding, where a site points its own domain at 127.0.0.1.
        if (std.ascii.eqlIgnoreCase(header.name, "host")) local = isLoopback(header.value);
        if (std.ascii.eqlIgnoreCase(header.name, "authorization")) {
            const prefix = "Bearer ";
            if (header.value.len == prefix.len + token.len and
                std.ascii.startsWithIgnoreCase(header.value, prefix))
                authorized = std.crypto.timing_safe.eql(profile.Token, header.value[prefix.len..][0..token.len].*, token.*);
        }
    }
    if (!local) return .drop;
    return if (authorized) .ok else .unauthorized;
}

fn isLoopback(host: []const u8) bool {
    const colon = std.mem.findScalarLast(u8, host, ':') orelse host.len;
    const name = host[0..colon];
    return std.mem.eql(u8, name, "127.0.0.1") or std.ascii.eqlIgnoreCase(name, "localhost");
}

fn timeoutFrom(target: []const u8) !u32 {
    const query_start = std.mem.findScalar(u8, target, '?') orelse return default_timeout_ms;
    var it = std.mem.splitScalar(u8, target[query_start + 1 ..], '&');
    while (it.next()) |pair| {
        if (!std.mem.startsWith(u8, pair, "timeout=")) continue;
        const ms = try std.fmt.parseInt(u32, pair["timeout=".len..], 10);
        if (ms == 0 or ms > max_timeout_ms) return error.OutOfRange;
        return ms;
    }
    return default_timeout_ms;
}

test timeoutFrom {
    try std.testing.expectEqual(default_timeout_ms, try timeoutFrom("/tabs"));
    try std.testing.expectEqual(500, try timeoutFrom("/tabs?a=1&timeout=500"));
    try std.testing.expectError(error.OutOfRange, timeoutFrom("/tabs?timeout=0"));
    try std.testing.expectError(error.InvalidCharacter, timeoutFrom("/tabs?timeout=soon"));
}

test isLoopback {
    try std.testing.expect(isLoopback("127.0.0.1:42069"));
    try std.testing.expect(isLoopback("localhost"));
    try std.testing.expect(!isLoopback("evil.example:42069"));
    try std.testing.expect(!isLoopback("127.0.0.1.evil.example"));
}
