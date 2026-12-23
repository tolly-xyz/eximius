//! Chrome native messaging: a u32 length in native byte order, then that many
//! bytes of JSON. Requests carry an ID, and replies are matched back by it.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;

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
};

const Pending = struct {
    done: Io.Event = .unset,
    response: ?std.json.Parsed(Response) = null,
};

pub const Bridge = struct {
    io: Io,
    gpa: Allocator,
    out: *Io.Writer,
    out_mutex: Io.Mutex = .init,
    pending: std.AutoHashMapUnmanaged(u64, *Pending) = .empty,
    pending_mutex: Io.Mutex = .init,
    next_id: std.atomic.Value(u64) = .init(1),

    pub fn send(b: *Bridge, message: anytype) !void {
        const text = try std.json.Stringify.valueAlloc(b.gpa, message, .{});
        defer b.gpa.free(text);
        if (text.len > max_outbound) return error.MessageTooLong;

        b.out_mutex.lockUncancelable(b.io);
        defer b.out_mutex.unlock(b.io);
        try b.out.writeInt(u32, @intCast(text.len), native_endian);
        try b.out.writeAll(text);
        try b.out.flush();
    }

    /// Sends a request to the extension and waits for its reply. The caller
    /// owns the result.
    pub fn call(b: *Bridge, request: Request, wait: Io.Duration) !std.json.Parsed(Response) {
        const id = b.next_id.fetchAdd(1, .monotonic);
        var pending: Pending = .{};
        {
            b.pending_mutex.lockUncancelable(b.io);
            defer b.pending_mutex.unlock(b.io);
            try b.pending.put(b.gpa, id, &pending);
        }

        b.send(.{
            .id = id,
            .method = request.method,
            .target = request.target,
            .body = request.body,
            .timeout = request.timeout,
        }) catch |err| {
            _ = b.forget(id);
            return err;
        };

        pending.done.waitTimeout(b.io, .{ .duration = .{ .raw = wait, .clock = .awake } }) catch |err| {
            // If the entry is already gone, the reply landed as we gave up.
            if (b.forget(id)) return err;
        };
        return pending.response.?;
    }

    fn forget(b: *Bridge, id: u64) bool {
        b.pending_mutex.lockUncancelable(b.io);
        defer b.pending_mutex.unlock(b.io);
        return b.pending.remove(id);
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
        const parsed = try std.json.parseFromSlice(Response, b.gpa, text, .{
            .allocate = .alloc_always,
            .ignore_unknown_fields = true,
        });
        errdefer parsed.deinit();

        // `pending` lives on the caller's stack, so stay locked until it's set.
        b.pending_mutex.lockUncancelable(b.io);
        defer b.pending_mutex.unlock(b.io);
        const entry = b.pending.fetchRemove(parsed.value.id) orelse return error.NobodyWaiting;
        entry.value.response = parsed;
        entry.value.done.set(b.io);
    }
};

fn frame(comptime text: []const u8) [4 + text.len]u8 {
    return std.mem.toBytes(@as(u32, text.len)) ++ text[0..text.len].*;
}

test "bad messages don't stop good ones" {
    std.testing.log_level = .err;
    const io = std.testing.io;
    var sent: Io.Writer.Allocating = .init(std.testing.allocator);
    defer sent.deinit();
    var b: Bridge = .{ .io = io, .gpa = std.testing.allocator, .out = &sent.writer };
    defer b.pending.deinit(std.testing.allocator);

    var pending: Pending = .{};
    try b.pending.put(b.gpa, 1, &pending);

    const input = comptime frame("{\"foo\":\"BAR\"}") ++ frame("not json") ++
        frame("{\"id\":99}") ++ frame("{\"id\":1,\"status\":404,\"extra\":true,\"body\":\"hi\"}");
    var in: Io.Reader = .fixed(&input);
    try b.receiveAll(&in);

    try std.testing.expect(pending.done.isSet());
    defer pending.response.?.deinit();
    try std.testing.expectEqual(404, pending.response.?.value.status);
    try std.testing.expectEqualStrings("hi", pending.response.?.value.body);
}

test "an unanswered call times out and leaves nothing behind" {
    var sent: Io.Writer.Allocating = .init(std.testing.allocator);
    defer sent.deinit();
    var b: Bridge = .{ .io = std.testing.io, .gpa = std.testing.allocator, .out = &sent.writer };
    defer b.pending.deinit(std.testing.allocator);

    try std.testing.expectError(error.Timeout, b.call(
        .{ .method = "GET", .target = "/tabs", .body = "", .timeout = 1 },
        .fromMilliseconds(5),
    ));
    try std.testing.expectEqual(0, b.pending.count());

    const text = sent.written();
    try std.testing.expectEqual(text.len - 4, std.mem.readInt(u32, text[0..4], native_endian));
}
