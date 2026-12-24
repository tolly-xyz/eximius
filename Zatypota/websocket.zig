//! One direction of a WebSocket: turns bytes into messages, unpacking them if needed.

const std = @import("std");
const Allocator = std.mem.Allocator;
const flate = std.compress.flate;

pub const max_message = 64 * 1024 * 1024;

pub const Message = struct { text: bool, body: []const u8 };

pub const Reader = struct {
    /// whether frames have to be masked, as those of browsers are
    masked: bool,
    /// bytes of a frame that isn't complete
    pending: std.ArrayList(u8) = .empty,
    /// frames of a message that isn't complete
    parts: std.ArrayList(u8) = .empty,
    opcode: u4 = 0,
    packed_up: bool = false,
    /// what the other side's compressor may refer back to
    window: std.ArrayList(u8) = .empty,
    unpacked: std.ArrayList(u8) = .empty,
    closed: bool = false,

    pub fn deinit(r: *Reader, gpa: Allocator) void {
        r.pending.deinit(gpa);
        r.parts.deinit(gpa);
        r.window.deinit(gpa);
        r.unpacked.deinit(gpa);
    }

    pub fn add(r: *Reader, gpa: Allocator, bytes: []const u8) !void {
        if (r.pending.items.len + bytes.len > max_message + 16) return error.TooLong;
        try r.pending.appendSlice(gpa, bytes);
    }

    /// The next complete message, which stays valid until the next call.
    pub fn next(r: *Reader, gpa: Allocator) !?Message {
        // Taking frames off the front is only done once, to keep this linear.
        var at: usize = 0;
        defer {
            const rest = r.pending.items[at..];
            std.mem.copyForwards(u8, r.pending.items[0..rest.len], rest);
            r.pending.shrinkRetainingCapacity(rest.len);
            if (rest.len == 0 and r.pending.capacity > 1024 * 1024) r.pending.clearAndFree(gpa);
        }
        if (r.opcode == 0) r.parts.clearRetainingCapacity();
        while (true) {
            const left = r.pending.items[at..];
            if (left.len < 2) return null;
            const final = left[0] & 0x80 != 0;
            const reserved = left[0] & 0x70;
            const opcode: u4 = @truncate(left[0]);
            const masked = left[1] & 0x80 != 0;
            // Anything else means that these bytes aren't what we think they are.
            if (reserved & 0x30 != 0 or (opcode > 2 and opcode < 8) or opcode > 10 or masked != r.masked) return error.NotAFrame;

            const short = left[1] & 0x7f;
            const size_len: usize = switch (short) {
                126 => 2,
                127 => 8,
                else => 0,
            };
            const head = 2 + size_len + @as(usize, if (masked) 4 else 0);
            if (left.len < head) return null;
            const len: u64 = switch (size_len) {
                2 => std.mem.readInt(u16, left[2..4], .big),
                8 => std.mem.readInt(u64, left[2..10], .big),
                else => short,
            };
            if (len > max_message) return error.TooLong;
            if (left.len - head < len) return null;
            const payload = left[head..][0..@intCast(len)];
            if (masked) for (payload, 0..) |*byte, i| {
                byte.* ^= left[head - 4 ..][i % 4];
            };
            at += head + payload.len;

            if (opcode >= 8) {
                if (opcode == 8) r.closed = true;
                continue;
            }
            if ((opcode == 0) == (r.opcode == 0)) return error.NotAFrame;
            if (opcode != 0) {
                r.opcode = opcode;
                r.packed_up = reserved != 0;
            }
            if (r.parts.items.len + payload.len > max_message) return error.TooLong;
            try r.parts.appendSlice(gpa, payload);
            if (!final) continue;

            const text = r.opcode == 1;
            r.opcode = 0;
            return .{ .text = text, .body = if (r.packed_up) try r.unpack(gpa) else r.parts.items };
        }
    }

    /// Messages can refer back to earlier ones. As the decoder can't go on after its
    /// input ran out, each one starts by giving it those, as a block that isn't
    /// compressed.
    fn unpack(r: *Reader, gpa: Allocator) ![]const u8 {
        const past = r.window.items;
        const past_len: u16 = @intCast(past.len);
        var input: std.ArrayList(u8) = .empty;
        defer input.deinit(gpa);
        try input.append(gpa, 0);
        try input.appendSlice(gpa, &std.mem.toBytes(std.mem.nativeToLittle(u16, past_len)));
        try input.appendSlice(gpa, &std.mem.toBytes(std.mem.nativeToLittle(u16, ~past_len)));
        try input.appendSlice(gpa, past);
        try input.appendSlice(gpa, r.parts.items);
        // The first four end the message, but are always left out. The rest is an
        // empty last block.
        try input.appendSlice(gpa, &.{ 0, 0, 0xff, 0xff, 1, 0, 0, 0xff, 0xff });

        var in: std.Io.Reader = .fixed(input.items);
        const buffer = try gpa.alloc(u8, flate.max_window_len);
        defer gpa.free(buffer);
        var decompress: flate.Decompress = .init(&in, .raw, buffer);
        decompress.reader.discardAll(past.len) catch return error.NotAFrame;
        r.unpacked.clearRetainingCapacity();
        decompress.reader.appendRemaining(gpa, &r.unpacked, .limited(max_message)) catch |err| return switch (err) {
            error.StreamTooLong => error.TooLong,
            error.OutOfMemory => error.OutOfMemory,
            error.ReadFailed => error.NotAFrame,
        };

        const body = r.unpacked.items;
        const keep = 32 * 1024;
        if (body.len >= keep) {
            r.window.clearRetainingCapacity();
            try r.window.appendSlice(gpa, body[body.len - keep ..]);
        } else {
            const drop = (past.len + body.len) -| keep;
            std.mem.copyForwards(u8, r.window.items[0 .. past.len - drop], r.window.items[drop..]);
            r.window.shrinkRetainingCapacity(past.len - drop);
            try r.window.appendSlice(gpa, body);
        }
        return body;
    }
};

const testing = std.testing;

fn expectNext(r: *Reader, text: bool, body: []const u8) !void {
    const message = (try r.next(testing.allocator)).?;
    try testing.expectEqual(text, message.text);
    try testing.expectEqualStrings(body, message.body);
}

test "messages in pieces, with others in between" {
    var r: Reader = .{ .masked = false };
    defer r.deinit(testing.allocator);
    const bytes = "\x01\x02he" ++ "\x89\x01p" ++ "\x80\x03llo" ++ "\x82\x02\xff\x00" ++ "\x81\x00" ++ "\x88\x00";
    // One byte at a time, and then all at once.
    var count: usize = 0;
    for (bytes) |byte| {
        try r.add(testing.allocator, &.{byte});
        const message = try r.next(testing.allocator) orelse continue;
        const expected: Message = switch (count) {
            0 => .{ .text = true, .body = "hello" },
            1 => .{ .text = false, .body = "\xff\x00" },
            else => .{ .text = true, .body = "" },
        };
        try testing.expectEqual(expected.text, message.text);
        try testing.expectEqualStrings(expected.body, message.body);
        count += 1;
    }
    try testing.expectEqual(3, count);
    try testing.expect(r.closed);
    try r.add(testing.allocator, bytes);
    try expectNext(&r, true, "hello");
    try expectNext(&r, false, "\xff\x00");
    try expectNext(&r, true, "");
    try testing.expectEqual(null, try r.next(testing.allocator));
    try testing.expectEqual(0, r.pending.items.len);
}

test "masked messages" {
    var r: Reader = .{ .masked = true };
    defer r.deinit(testing.allocator);
    // from RFC 6455
    try r.add(testing.allocator, "\x81\x85\x37\xfa\x21\x3d\x7f\x9f\x4d\x51\x58");
    try expectNext(&r, true, "Hello");
    try r.add(testing.allocator, "\x81\x05Hello");
    try testing.expectError(error.NotAFrame, r.next(testing.allocator));
}

test "compressed messages that refer to earlier ones" {
    var r: Reader = .{ .masked = false };
    defer r.deinit(testing.allocator);
    // from RFC 7692: the same text twice, the second time as a reference
    try r.add(testing.allocator, "\xc1\x07\xf2\x48\xcd\xc9\xc9\x07\x00" ++ "\xc1\x05\xf2\x00\x11\x00\x00");
    try expectNext(&r, true, "Hello");
    try expectNext(&r, true, "Hello");
    // two frames, and one with a block that isn't compressed
    try r.add(testing.allocator, "\x41\x03\xf2\x48\xcd" ++ "\x80\x04\xc9\xc9\x07\x00" ++ "\xc1\x0b\x00\x05\x00\xfa\xff\x48\x65\x6c\x6c\x6f\x00");
    try expectNext(&r, true, "Hello");
    try expectNext(&r, true, "Hello");
}
