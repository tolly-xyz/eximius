const std = @import("std");
const xitter = @import("./xitter.zig");

var counter = std.atomic.Value(usize).init(0);

pub const OutboundMessage = struct {
    id: usize,
    action: []const u8,
    pub fn create(action: []const u8) OutboundMessage {
        return OutboundMessage{ .action = action, .id = counter.fetchAdd(1, .monotonic) };
    }
};

pub const Sender = struct {
    allocator: Allocator,
    writer: Writer = std.io.getStdOut().writer(),
    mutex: std.Thread.Mutex = .{},

    pub const Self = @This();

    pub fn init(allocator: Allocator) Self {
        return Self{ .allocator = allocator };
    }

    pub fn send(self: *Self, message: OutboundMessage) !void {
        var buf = std.ArrayList(u8).init(self.allocator);
        defer buf.deinit();

        try std.json.stringify(message, .{ .whitespace = .minified }, buf.writer());

        const encoded_content = buf.items;
        const length = @as(u32, @intCast(encoded_content.len));

        self.mutex.lock();
        defer self.mutex.unlock();
        try self.writer.writeAll(&std.mem.toBytes(length));
        try self.writer.writeAll(encoded_content);
    }
};

pub const InboundMessage = struct {
    data: []const u8,
    id: usize,
};

// pub fn MessageQueue(comptime T: type) type {
//     return struct {
//         fifo: std.fifo.LinearFifo(T, .Dynamic),
//         mutex: std.Thread.Mutex,
//
//         pub const Self = @This();
//
//         pub fn init(allocator: std.mem.Allocator) Self {
//             // TODO: can we use MemoryPool as the allocator here?
//             return Self{
//                 .fifo = std.fifo.LinearFifo(T, .Dynamic).init(allocator),
//                 .mutex = std.Thread.Mutex{},
//             };
//         }
//
//         pub fn deinit(self: Self) void {
//             self.fifo.deinit();
//         }
//
//         pub fn add(self: Self, item: T) !void {
//             self.mutex.lock();
//             defer self.mutex.unlock();
//             return self.fifo.writeItem(item);
//         }
//
//         pub fn remove(self: Self) ?T {
//             self.mutex.lock();
//             defer self.mutex.unlock();
//             return self.fifo.readItem();
//         }
//     };
// }
//
pub const ResultMap = struct {
    map: std.AutoHashMap(usize, InboundMessage),
    mutex: std.Thread.Mutex = .{},

    pub const Self = @This();

    pub fn init(allocator: std.mem.Allocator) Self {
        return .{
            .map = std.AutoHashMap(usize, InboundMessage).init(allocator),
            .mutex = std.Thread.Mutex{},
        };
    }

    pub fn deinit(self: *Self) void {
        self.map.deinit();
    }

    pub fn put(self: *Self, message: InboundMessage) std.mem.Allocator.Error!void {
        self.mutex.lock();
        defer self.mutex.unlock();
        try self.map.put(message.id, message);
    }

    pub fn get(self: *Self, key: usize) ?InboundMessage {
        self.mutex.lock();
        defer self.mutex.unlock();
        return self.map.get(key);
    }

    pub fn contains(self: Self, key: usize) bool {
        self.mutex.lock();
        defer self.mutex.unlock();
        return self.map.contains(key);
    }

    pub fn remove(self: Self, key: usize) bool {
        self.mutex.lock();
        defer self.mutex.unlock();
        return self.map.remove(key);
    }
};

pub const Receiver = struct {
    allocator: Allocator,
    reader: Reader = std.io.getStdIn().reader(),

    const Self = @This();

    pub fn init(allocator: Allocator) Self {
        return Self{
            .allocator = allocator,
        };
    }

    pub fn receive(self: Self) !std.json.Parsed(InboundMessage) {
        var length_bytes: [4]u8 = undefined;
        _ = try self.reader.readNoEof(&length_bytes);
        const length = std.mem.bytesToValue(u32, &length_bytes);

        const message = try self.allocator.alloc(u8, length);
        defer self.allocator.free(message);
        _ = try self.reader.readNoEof(message);

        return try std.json.parseFromSlice(InboundMessage, self.allocator, message, .{});
    }
};

pub fn getMessage(allocator: std.mem.Allocator, reader: Reader) !std.json.Parsed(InboundMessage) {
    var length_bytes: [4]u8 = undefined;
    _ = try reader.readNoEof(&length_bytes);
    const length = std.mem.bytesToValue(u32, &length_bytes);

    const message = try allocator.alloc(u8, length);
    defer allocator.free(message);
    _ = try reader.readNoEof(message);

    return try std.json.parseFromSlice(InboundMessage, allocator, message, .{});
}

const Reader = std.fs.File.Reader;
const Writer = std.fs.File.Writer;
const Allocator = std.mem.Allocator;
