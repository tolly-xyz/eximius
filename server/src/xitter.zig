const std = @import("std");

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

pub fn posts(sender: *Sender, results: *ResultMap) !InboundMessage {
    std.debug.print("/posts\n", .{});
    const message = OutboundMessage.create("getPosts");
    var result = Result{};
    try results.put(message.id, &result);
    std.debug.print("DID IT STORE???? {}\n", .{results.get(message.id).?});
    try sender.send(message);
    result.wait();
    return result.message;
}

const OutboundMessage = messaging.OutboundMessage;
const Sender = messaging.Sender;
const InboundMessage = messaging.InboundMessage;
const ResultMap = messaging.ResultMap;
const Result = messaging.Result;
