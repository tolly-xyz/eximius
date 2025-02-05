const std = @import("std");

const messaging = @import("./messaging.zig");
const server = @import("./server.zig");
const PriorityQueue = std.PriorityQueue;

pub fn main() !void {
    var gpa = std.heap.GeneralPurposeAllocator(.{}){};
    const allocator = gpa.allocator();
    defer _ = gpa.deinit();

    const receiver = Receiver.create(allocator);

    var results = ResultMap.init(allocator);
    defer results.deinit();

    const server_thread = try std.Thread.spawn(.{}, server.runServer, .{&results});
    server_thread.detach();

    while (true) {
        // const parsed = receiver.receive() catch |err| {
        //     std.debug.print("{}", .{err});
        //     continue;
        // };
        {
            const parsed = try receiver.receive();
            defer parsed.deinit();

            const message = parsed.value;
            std.debug.print("INCOMING MESSAGE: {}\n", .{message});
            var result = results.get(message.id).?;
            result.update(message);
        }
    }
}

const Sender = messaging.Sender;
const Receiver = messaging.Receiver;
const ResultMap = messaging.ResultMap;
