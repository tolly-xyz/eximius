const std = @import("std");

const zap = @import("zap");

const messaging = @import("./messaging.zig");

pub const Post = struct {
    id: ?[]const u8 = null,
    username: ?[]const u8 = null,
    handle: ?[]const u8 = null,
    pfp: ?[]const u8 = null,
    verified: ?[]const u8 = null,
    date: ?[]const u8 = null,
    text: ?[]const u8 = null,
    hasMore: ?[]const u8 = null,
    replies: ?[]const u8 = null,
    reposts: ?[]const u8 = null,
    likes: ?[]const u8 = null,
    views: ?[]const u8 = null,
};

pub fn posts(r: zap.Request, post_office: *PostOffice) !void {
    std.debug.print("/posts\n", .{});
    const receipt = try post_office.send("getPosts");
    const id = receipt.id;
    var result = receipt.result;
    defer post_office.remove(id, result);

    result.wait();

    const data = result.data;

    std.debug.print("<< data: {d}\n", .{data.len});
    r.sendJson(data) catch return;
}

const OutboundMessage = messaging.OutboundMessage;
const Sender = messaging.Sender;
const InboundMessage = messaging.InboundMessage;
const PostOffice = messaging.PostOffice;
const Result = messaging.Result;
