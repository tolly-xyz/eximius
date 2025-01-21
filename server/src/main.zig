const std = @import("std");
const server = @import("./server.zig");

const IncomingMessage = struct {};

pub fn IncomingQueue(comptime T: type) type {
    return struct {
        fifo: std.fifo.LinearFifo,
        mutex: std.Thread.Mutex,

        pub const Self = @This();

        pub fn init() Self {
            return Self{
                .fifo = std.fifo.LinearFifo(T, .{ .Static = 256 }),
                .mutex = std.Thread.Mutex{},
            };
        }

        pub fn deinit(self: Self) void {
            self.fifo.deinit();
        }

        pub fn readItem(self: Self) ?T {
            self.mutex.lock();
            defer self.mutex.unlock();

            return .fifo.readItem();
        }
    };
}

pub fn main() !void {
    var gpa = std.heap.GeneralPurposeAllocator(.{}){};
    const allocator = gpa.allocator();
    defer _ = gpa.deinit();

    const stdin = std.io.getStdIn().reader();
    const stdout = std.io.getStdOut().writer();

    const server_thread = try std.Thread.spawn(.{}, server.runServer, .{});
    server_thread.detach();

    while (true) {
        const message = try getMessage(allocator, stdin);
        defer allocator.free(message);

        if (std.mem.eql(u8, message, "ping")) {
            try sendMessage(allocator, stdout, "pong");
        } else if (std.mem.eql(u8, message, "ying")) {
            try sendMessage(allocator, stdout, "yang");
        }
    }
}

fn getMessage(allocator: std.mem.Allocator, reader: anytype) ![]u8 {
    var length_bytes: [4]u8 = undefined;
    _ = try reader.readNoEof(&length_bytes);
    const length = std.mem.bytesToValue(u32, &length_bytes);

    const message = try allocator.alloc(u8, length);
    _ = try reader.readNoEof(message);

    var parsed = try std.json.parseFromSlice([]u8, allocator, message, .{});
    defer parsed.deinit();

    return try allocator.dupe(u8, parsed.value);
}

fn sendMessage(allocator: std.mem.Allocator, writer: anytype, content: []const u8) !void {
    var buf = std.ArrayList(u8).init(allocator);
    defer buf.deinit();

    try std.json.stringify(content, .{ .whitespace = .minified }, buf.writer());

    const encoded_content = buf.items;
    const length = @as(u32, @intCast(encoded_content.len));

    try writer.writeAll(&std.mem.toBytes(length));
    try writer.writeAll(encoded_content);
}
