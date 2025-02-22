const std = @import("std");

const messaging = @import("./messaging.zig");
const server = @import("./server.zig");
const PriorityQueue = std.PriorityQueue;

pub fn main() !void {
    var gpa = std.heap.GeneralPurposeAllocator(.{}){};
    const allocator = gpa.allocator();
    defer _ = gpa.deinit();

    var post_office = PostOffice.init(allocator);

    const server_thread = try std.Thread.spawn(
        .{},
        server.runServer,
        .{&post_office},
    );
    server_thread.detach();

    while (true) {
        try post_office.receive();
    }
}

const InboundMessage = messaging.InboundMessage;
const Sender = messaging.Sender;
const PostOffice = messaging.PostOffice;
