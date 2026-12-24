//! Chrome native messaging: a u32 length in native byte order, then that many
//! bytes of JSON. Requests carry an ID, and replies are matched back by it.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;

const Traffic = @import("traffic.zig").Traffic;

const native_endian = @import("builtin").cpu.arch.endian();

/// Chrome kills the connection if a host sends more than this in one message.
pub const max_outbound = 1024 * 1024;
const max_inbound = 64 * 1024 * 1024;

pub const Request = struct {
    method: []const u8,
    /// path and query
    target: []const u8,
    /// JSON text, or empty
    body: []const u8,
    /// milliseconds the extension has to answer
    timeout: u32,
};

pub const Response = struct {
    id: u64,
    status: u16 = 200,
    type: []const u8 = "application/json",
    body: []const u8 = "",
    base64: bool = false,
    /// whether `next` would get more of the same reply
    more: bool = false,
};
pub const Reply = std.json.Parsed(Response);

/// A request that's being answered.
pub const Call = struct {
    id: u64 = 0,
    /// set when there's a reply, or nobody left to give it to
    wake: Io.Event = .unset,
    reply: ?Reply = null,
    client_gone: bool = false,
};

pub const Bridge = struct {
    io: Io,
    gpa: Allocator,
    out: *Io.Writer,
    out_mutex: Io.Mutex = .init,
    /// everything the extension still has something to say about
    calls: std.AutoHashMapUnmanaged(u64, *Call) = .empty,
    calls_mutex: Io.Mutex = .init,
    next_id: std.atomic.Value(u64) = .init(1),
    /// gets what the extension says about traffic
    traffic: ?*Traffic = null,

    pub fn send(b: *Bridge, message: anytype) !void {
        const text = try std.json.Stringify.valueAlloc(b.gpa, message, .{ .emit_null_optional_fields = false });
        defer b.gpa.free(text);
        if (text.len > max_outbound) return error.MessageTooLong;

        b.out_mutex.lockUncancelable(b.io);
        defer b.out_mutex.unlock(b.io);
        try b.out.writeInt(u32, @intCast(text.len), native_endian);
        try b.out.writeAll(text);
        try b.out.flush();
    }

    /// Sends a request to the extension. `finish` has to follow.
    pub fn start(b: *Bridge, call: *Call, request: Request) !void {
        call.* = .{ .id = b.next_id.fetchAdd(1, .monotonic) };
        {
            b.calls_mutex.lockUncancelable(b.io);
            defer b.calls_mutex.unlock(b.io);
            try b.calls.put(b.gpa, call.id, call);
        }
        errdefer _ = b.forget(call);
        try b.send(.{
            .id = call.id,
            .method = request.method,
            .target = request.target,
            .body = request.body,
            .timeout = request.timeout,
        });
    }

    /// After a reply with `more`, asks for the next part.
    pub fn next(b: *Bridge, call: *Call) !void {
        try b.send(.{ .id = call.id, .next = true });
    }

    /// Waits for what `start` or `next` asked for. The caller owns it. After a
    /// timeout, it can be called again.
    pub fn receive(b: *Bridge, call: *Call, wait: Io.Duration) !Reply {
        try call.wake.waitTimeout(b.io, .{ .duration = .{ .raw = wait, .clock = .awake } });
        b.calls_mutex.lockUncancelable(b.io);
        defer b.calls_mutex.unlock(b.io);
        if (call.client_gone) return error.ClientGone;
        defer call.reply = null;
        call.wake.reset();
        return call.reply.?;
    }

    /// Makes `receive` fail, because there's nobody left to answer.
    pub fn clientGone(b: *Bridge, call: *Call) void {
        b.calls_mutex.lockUncancelable(b.io);
        defer b.calls_mutex.unlock(b.io);
        call.client_gone = true;
        call.wake.set(b.io);
    }

    /// If the extension isn't done yet, this stops it.
    pub fn finish(b: *Bridge, call: *Call) void {
        if (b.forget(call)) b.send(.{ .id = call.id, .cancel = true }) catch {};
        if (call.reply) |reply| reply.deinit();
    }

    fn forget(b: *Bridge, call: *Call) bool {
        b.calls_mutex.lockUncancelable(b.io);
        defer b.calls_mutex.unlock(b.io);
        return b.calls.remove(call.id);
    }

    /// Delivers replies until the browser closes the pipe.
    pub fn receiveAll(b: *Bridge, in: *Io.Reader) !void {
        while (true) {
            const len = in.takeInt(u32, native_endian) catch |err| switch (err) {
                error.EndOfStream => return,
                else => return err,
            };
            if (len > max_inbound) return error.MessageTooLong;
            const text = try in.readAllocAll(b.gpa, len);
            defer b.gpa.free(text);
            b.deliver(text) catch |err|
                std.log.warn("ignoring a message from the extension: {t}", .{err});
        }
    }

    fn deliver(b: *Bridge, text: []const u8) !void {
        if (b.traffic) |traffic| if (std.mem.startsWith(u8, text, "{\"traffic\":")) return traffic.order(text);
        const parsed = try std.json.parseFromSlice(Response, b.gpa, text, .{
            .allocate = .alloc_always,
            .ignore_unknown_fields = true,
        });
        errdefer parsed.deinit();

        // The call lives on another task's stack, so stay locked while using it.
        b.calls_mutex.lockUncancelable(b.io);
        defer b.calls_mutex.unlock(b.io);
        const call = b.calls.get(parsed.value.id) orelse return error.NobodyWaiting;
        if (call.reply != null) return error.NobodyAsked;
        call.reply = parsed;
        if (!parsed.value.more) _ = b.calls.remove(call.id);
        call.wake.set(b.io);
    }
};

fn frame(comptime text: []const u8) [4 + text.len]u8 {
    return std.mem.toBytes(@as(u32, text.len)) ++ text[0..text.len].*;
}

test "bad messages don't stop good ones" {
    std.testing.log_level = .err;
    var sent: Io.Writer.Allocating = .init(std.testing.allocator);
    defer sent.deinit();
    var b: Bridge = .{ .io = std.testing.io, .gpa = std.testing.allocator, .out = &sent.writer };
    defer b.calls.deinit(std.testing.allocator);
    var call: Call = undefined;
    try b.start(&call, .{ .method = "GET", .target = "/", .body = "", .timeout = 1 });
    defer b.finish(&call);

    const input = comptime frame("{\"foo\":\"BAR\"}") ++ frame("not json") ++
        frame("{\"id\":99}") ++ frame("{\"id\":1,\"status\":404,\"extra\":true,\"body\":\"hi\"}");
    var in: Io.Reader = .fixed(&input);
    try b.receiveAll(&in);

    const reply = try b.receive(&call, .fromMilliseconds(5));
    defer reply.deinit();
    try std.testing.expectEqual(404, reply.value.status);
    try std.testing.expectEqualStrings("hi", reply.value.body);
}

test "an unanswered call times out, and tells the extension to stop" {
    var sent: Io.Writer.Allocating = .init(std.testing.allocator);
    defer sent.deinit();
    var b: Bridge = .{ .io = std.testing.io, .gpa = std.testing.allocator, .out = &sent.writer };
    defer b.calls.deinit(std.testing.allocator);
    var call: Call = undefined;
    try b.start(&call, .{ .method = "GET", .target = "/tabs", .body = "", .timeout = 1 });
    try std.testing.expectError(error.Timeout, b.receive(&call, .fromMilliseconds(5)));
    b.finish(&call);
    try std.testing.expectEqual(0, b.calls.count());
    try std.testing.expect(std.mem.endsWith(u8, sent.written(), "{\"id\":1,\"cancel\":true}"));
}
