//! The HTTP side. It decides who may talk to the browser and forwards what
//! they say; the routes themselves live in the extension. Only what plugins can do
//! is known here, because it says so in the user's files.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;

const plugins = @import("plugins.zig");
const profile = @import("profile.zig");
const Traffic = @import("traffic.zig").Traffic;
const Bridge = @import("bridge.zig").Bridge;
const Call = @import("bridge.zig").Call;
const version = @import("build_options").version;

const default_timeout_ms = 30_000;
const max_timeout_ms = 10 * 60_000;
/// The extension enforces the timeout itself. The extra time lets its more
/// specific error arrive before ours.
const grace_ms = 2_000;
/// A blank line after this much silence keeps clients from giving up.
const heartbeat_ms = 15_000;
/// Leaves room for JSON escaping within the native messaging limit.
const max_body = 900 * 1024;

pub const Server = struct {
    io: Io,
    gpa: Allocator,
    bridge: *Bridge,
    traffic: *Traffic,
    /// whether the browser was opened to record it
    network: bool,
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
            s.handle(arena.allocator(), &request, &reader.interface) catch |err| {
                if (err != error.Dropped) std.log.warn("request failed: {t}", .{err});
                return;
            };
            if (!request.head.keep_alive) return;
        }
    }

    fn handle(s: *Server, arena: Allocator, request: *std.http.Server.Request, connection: *Io.Reader) !void {
        // Our own extension. Its requests look like those of a page, but no page
        // knows this path.
        if (std.mem.eql(u8, request.head.target, &s.traffic.push_path)) return s.push(request);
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
                .network = s.network,
            }, .{});
            return request.respond(text, .{ .extra_headers = &.{json_type} });
        }

        var body_buffer: [4 * 1024]u8 = undefined;
        const body_reader = try request.readerExpectContinue(&body_buffer);
        var body: []const u8 = body_reader.allocRemaining(arena, .limited(max_body)) catch |err| switch (err) {
            error.StreamTooLong => return fail(request, arena, .payload_too_large, "request body is over 900 KiB"),
            else => return err,
        };

        if (request.head.method == .GET and std.mem.eql(u8, path, "/plugins")) {
            const all = try plugins.all(s.io, arena, s.plugins);
            const text = try std.json.Stringify.valueAlloc(arena, all, .{ .emit_null_optional_fields = false });
            return request.respond(text, .{ .extra_headers = &.{json_type} });
        }
        if (request.head.method == .POST and std.mem.startsWith(u8, path, "/plugins/")) {
            var names = std.mem.splitScalar(u8, path["/plugins/".len..], '/');
            const name = try decode(arena, names.first());
            if (names.next()) |action| switch (try s.preparePlugin(arena, name, try decode(arena, action), body)) {
                .body => |prepared| body = prepared,
                .problem => |found| return fail(request, arena, found[0], found[1]),
            };
        }

        const start = Io.Clock.awake.now(s.io);
        var call: Call = undefined;
        s.bridge.start(&call, .{ .method = method, .target = target, .body = body, .timeout = timeout }) catch |err|
            return switch (err) {
                error.MessageTooLong => fail(request, arena, .payload_too_large, "request is too big for native messaging"),
                else => fail(request, arena, .bad_gateway, "couldn't reach the extension"),
            };
        defer s.bridge.finish(&call);
        // Without this, work would go on in the browser after its client gave up.
        var watcher = try s.io.concurrent(watchClient, .{ s, connection, &call });
        defer watcher.cancel(s.io);

        const parsed = s.bridge.receive(&call, .fromMilliseconds(timeout + grace_ms)) catch |err| return switch (err) {
            error.Timeout => fail(request, arena, .gateway_timeout, "the extension didn't answer in time"),
            else => error.Dropped,
        };
        defer parsed.deinit();
        const reply = parsed.value;
        // Not the query or the body: they can hold things that shouldn't be logged.
        std.log.info("{s} {s} {d} {d}ms", .{ method, path, reply.status, start.durationTo(Io.Clock.awake.now(s.io)).toMilliseconds() });

        if (reply.more) return s.respondInParts(request, &call, reply.type);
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

    /// See `Traffic.push`.
    fn push(s: *Server, request: *std.http.Server.Request) !void {
        var buffer: [64]u8 = undefined;
        request.head.keep_alive = false;
        var out = try request.respondStreaming(&buffer, .{
            .respond_options = .{
                // Without these, Chromium waits for more, to find out what it is.
                .extra_headers = &.{
                    .{ .name = "content-type", .value = "application/octet-stream" },
                    .{ .name = "x-content-type-options", .value = "nosniff" },
                    .{ .name = "cache-control", .value = "no-store" },
                },
                .keep_alive = false,
            },
        });
        try out.flush();
        s.traffic.push(&out) catch return error.Dropped;
    }

    /// Passes on one part after another. Asking for the next one only when the
    /// client has taken the last is what makes a slow client slow down the page.
    fn respondInParts(s: *Server, request: *std.http.Server.Request, call: *Call, content_type: []const u8) !void {
        var buffer: [16 * 1024]u8 = undefined;
        request.head.keep_alive = false;
        var out = try request.respondStreaming(&buffer, .{ .respond_options = .{
            .extra_headers = &.{.{ .name = "content-type", .value = content_type }},
            .keep_alive = false,
        } });
        try out.flush();
        while (true) {
            try s.bridge.next(call);
            const part = while (true) break s.bridge.receive(call, .fromMilliseconds(heartbeat_ms)) catch |err| switch (err) {
                error.Timeout => {
                    try writePart(&out, "\n");
                    continue;
                },
                else => return error.Dropped,
            };
            defer part.deinit();
            try writePart(&out, part.value.body);
            if (!part.value.more) return out.end();
        }
    }

    fn writePart(out: *std.http.BodyWriter, text: []const u8) !void {
        try out.writer.writeAll(text);
        try out.writer.flush(); // into a chunk
        try out.flush(); // and off to the client
    }

    /// Clients have nothing more to say, so this ends when they leave.
    fn watchClient(s: *Server, connection: *Io.Reader, call: *Call) void {
        const had = connection.bufferedLen();
        while (connection.bufferedLen() == had) connection.fillMore() catch return s.bridge.clientGone(call);
    }

    /// Checks what an action is given, and adds what the extension has to know about
    /// it. The plugin is read again every time, so that edits take effect right away.
    fn preparePlugin(s: *Server, arena: Allocator, name: []const u8, action_name: []const u8, body: []const u8) !Prepared {
        const plugin = try plugins.read(s.io, arena, s.plugins, name) orelse
            return refuse(.not_found, try plugins.noPlugin(arena, s.plugins, try plugins.all(s.io, arena, s.plugins), name));
        if (plugin.@"error") |text| return refuse(.unprocessable_entity, text);
        const action = plugin.action(action_name) orelse
            return refuse(.not_found, try plugins.noAction(arena, plugin, action_name));

        const args = if (body.len == 0) "{}" else body;
        const parsed = std.json.parseFromSliceLeaky(std.json.Value, arena, args, .{}) catch |err| switch (err) {
            error.OutOfMemory => |e| return e,
            else => return refuse(.bad_request, "the request body isn't valid JSON"),
        };
        if (parsed != .object) return refuse(.bad_request, "the request body must be a JSON object");
        if (try plugins.check(arena, plugin, action, parsed.object)) |text| return refuse(.bad_request, text);

        try s.copyPlugin(arena, plugin);
        const about = try std.json.Stringify.valueAlloc(arena, .{
            .address = action.address,
            .network = action.network,
        }, .{ .emit_null_optional_fields = false });
        return .{ .body = try std.fmt.allocPrint(arena, "{{\"action\":{s},\"args\":{s}}}", .{ about, args }) };
    }

    /// Puts a plugin where the extension can read it, unless it's already there.
    fn copyPlugin(s: *Server, arena: Allocator, plugin: plugins.Plugin) !void {
        const cwd = Io.Dir.cwd();
        const to = try std.fmt.allocPrint(arena, "{s}/{s}.js", .{ s.extension_plugins, plugin.name });
        // In a function, so that it can run again in the same page.
        const script = try std.fmt.allocPrint(arena, "zatyPlugins[\"{s}\"] = (zaty, console) => {{\n{s}\n}};\n", .{ plugin.name, plugin.source });
        if (cwd.readFileAlloc(s.io, to, arena, .unlimited)) |current| {
            if (std.mem.eql(u8, current, script)) return;
        } else |_| {}
        // Replaced in one step, because another request may be reading it.
        try cwd.createDirPath(s.io, s.extension_plugins);
        var atomic = try cwd.createFileAtomic(s.io, to, .{ .replace = true });
        defer atomic.deinit(s.io);
        try atomic.file.writeStreamingAll(s.io, script);
        try atomic.replace(s.io);
    }
};

fn decode(arena: Allocator, name: []const u8) ![]const u8 {
    return std.Uri.percentDecodeInPlace(try arena.dupe(u8, name));
}

const Prepared = union(enum) { body: []const u8, problem: struct { std.http.Status, []const u8 } };

fn refuse(status: std.http.Status, message: []const u8) Prepared {
    return .{ .problem = .{ status, message } };
}

const json_type: std.http.Header = .{ .name = "content-type", .value = "application/json" };

fn fail(request: *std.http.Server.Request, arena: Allocator, status: std.http.Status, message: []const u8) !void {
    const text = try std.json.Stringify.valueAlloc(arena, .{ .@"error" = message, .status = @backingInt(status) }, .{});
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
