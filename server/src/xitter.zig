const std = @import("std");
const zap = @import("zap");

pub const Post = struct {
    display_name: []const u8,
    handle: []const u8,
    text_content: []const u8,
    pfp: []const u8,
};

pub fn home(r: zap.Request) void {
    if (r.methodAsEnum() != .GET) return;
    std.debug.print("/home");
}
