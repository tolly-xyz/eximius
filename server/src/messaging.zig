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
    id: usize,
    data: []std.json.Value,
};

pub const Result = struct {
    ready: std.Thread.ResetEvent = .{},
    message: InboundMessage = undefined,

    pub const Self = @This();

    pub fn update(self: *Self, message: InboundMessage) void {
        self.message = message;
        std.debug.print("{}", .{message});
        self.ready.set();
    }

    pub fn wait(self: *Self) void {
        std.debug.print("waiting...\n", .{});
        self.ready.wait();
    }
};

pub const ResultMap = struct {
    map: std.AutoHashMap(usize, *Result),
    mutex: std.Thread.Mutex = .{},

    pub const Self = @This();

    pub fn init(allocator: Allocator) Self {
        return .{
            .map = std.AutoHashMap(usize, *Result).init(allocator),
            .mutex = std.Thread.Mutex{},
        };
    }

    pub fn deinit(self: *Self) void {
        self.map.deinit();
    }

    pub fn put(self: *Self, key: usize, result: *Result) Allocator.Error!void {
        self.mutex.lock();
        defer self.mutex.unlock();
        try self.map.put(key, result);
    }

    pub fn get(self: *Self, key: usize) ?*Result {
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

    pub fn create(allocator: Allocator) Self {
        return Self{
            .allocator = allocator,
        };
    }

    pub fn receive(self: Self) !std.json.Parsed(InboundMessage) {
        std.debug.print("RECEIVING\n", .{});
        var length_bytes: [4]u8 = undefined;
        _ = try self.reader.readNoEof(&length_bytes);
        const length = std.mem.readPackedIntNative(u32, &length_bytes, 0);

        std.debug.print("MESSAGE LENGTH: {}\n", .{length});

        const message = try self.allocator.alloc(u8, length);
        defer self.allocator.free(message);
        _ = try self.reader.readNoEof(message);

        std.debug.print("{s}\n", .{message});

        return try std.json.parseFromSlice(InboundMessage, self.allocator, message, .{});
    }
};

const Reader = std.fs.File.Reader;
const Writer = std.fs.File.Writer;
const Allocator = std.mem.Allocator;
