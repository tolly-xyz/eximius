const std = @import("std");
const builtin = @import("builtin");

const xitter = @import("./xitter.zig");

const native_endian = builtin.cpu.arch.endian();

pub const OutboundMessage = struct {
    id: usize,
    action: []const u8,
};

pub const InboundMessage = struct {
    id: usize,
    data: []u8,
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

// TODO: Can this be replaced with std.io.StreamSource?
pub const Result = struct {
    ready: std.Thread.ResetEvent = .{},
    data: []u8 = &[_]u8{},

    const Self = @This();

    pub fn wait(self: *Self) void {
        std.debug.print("waiting...\n", .{});
        self.ready.wait();
    }

    pub fn set(self: *Self) void {
        self.ready.set();
    }
};

pub fn AtomicHashMap(K: type, V: type) type {
    return struct {
        map: std.AutoHashMap(K, V),
        mutex: std.Thread.Mutex = .{},

        pub const Self = @This();

        pub fn init(allocator: Allocator) Self {
            return .{
                .map = std.AutoHashMap(K, V).init(allocator),
                .mutex = std.Thread.Mutex{},
            };
        }

        pub fn deinit(self: *Self) void {
            self.map.deinit();
        }

        pub fn put(self: *Self, key: K, value: V) Allocator.Error!void {
            std.debug.print("PUTTING\n", .{});
            defer std.debug.print("PUT\n", .{});
            self.mutex.lock();
            defer self.mutex.unlock();
            try self.map.put(key, value);
        }

        pub fn get(self: *Self, key: K) ?V {
            std.debug.print("GETTING\n", .{});
            defer std.debug.print("GOT\n", .{});
            self.mutex.lock();
            defer self.mutex.unlock();
            return self.map.get(key);
        }

        pub fn remove(self: *Self, key: K) bool {
            self.mutex.lock();
            defer self.mutex.unlock();
            return self.map.remove(key);
        }
    };
}

pub const PostOffice = struct {
    allocator: Allocator,
    counter: std.atomic.Value(usize),
    reader: Reader,
    sender: Sender,
    map: AtomicHashMap(usize, *Result),

    pub const Self = @This();

    pub fn init(allocator: Allocator) Self {
        return .{
            .allocator = allocator,
            .counter = std.atomic.Value(usize).init(0),
            .map = AtomicHashMap(usize, *Result).init(allocator),
            .reader = std.io.getStdIn().reader(),
            .sender = Sender.init(allocator),
        };
    }

    pub fn deinit(self: *Self) void {
        self.map.deinit();
        self.sender.deinit();
    }

    pub fn send(self: *Self, action: []const u8) !struct { id: usize, result: *Result } {
        const id = self.counter.fetchAdd(1, .monotonic);
        const outbound = OutboundMessage{
            .id = id,
            .action = action,
        };

        const result = try self.allocator.create(Result);
        result.* = .{};
        try self.map.put(id, result);
        std.debug.print("STORED RESULT: {}\n", .{result});

        self.sender.send(outbound) catch |err| {
            std.debug.print("Failed to send message: {}", .{err});
            _ = self.map.remove(id);
        };
        return .{ .id = id, .result = result };
    }

    pub fn remove(self: *Self, id: usize, result: *Result) void {
        _ = self.map.remove(id);
        self.allocator.free(result.data);
    }

    pub fn receive(self: *Self) !void {
        const length = try self.reader.readInt(u32, native_endian);
        std.debug.print("MESSAGE RECEIVED: {d}\n", .{length});

        const message = try self.allocator.alloc(u8, length);
        defer self.allocator.free(message);
        _ = try self.reader.readNoEof(message);

        const parsed = try std.json.parseFromSlice(
            InboundMessage,
            self.allocator,
            message,
            .{},
        );
        defer parsed.deinit();

        const value = parsed.value;
        const id = value.id;
        const data = value.data;
        std.debug.print("MESSAGE: {d} {s}\n", .{ id, data });

        const result = self.map.get(id).?;
        result.data = try self.allocator.dupe(u8, data);
        result.set();
    }
};

const Reader = std.fs.File.Reader;
const Writer = std.fs.File.Writer;
const Allocator = std.mem.Allocator;
