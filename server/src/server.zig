const std = @import("std");

const zap = @import("zap");

const messaging = @import("./messaging.zig");
const xitter = @import("./xitter.zig");

const HandlerContext = struct {
    sender: *Sender,
    results: *ResultMap,
};

var ctx: HandlerContext = undefined;

fn handler(r: zap.Request) void {
    if (r.path == null) {
        r.setStatus(zap.StatusCode.not_found);
        return r.sendBody("") catch return;
    }
    if (r.methodAsEnum() != zap.Method.GET) {
        r.setStatus(zap.StatusCode.method_not_allowed);
        return r.sendBody("") catch return;
    }
    if (!std.mem.startsWith(u8, r.path.?, "/posts/")) return;

    const data = xitter.posts(ctx.sender, ctx.results) catch |err| {
        return std.debug.print("{}", .{err});
    };
    var buf: [100]u8 = undefined;
    var json_to_send: []const u8 = undefined;
    if (zap.stringifyBuf(&buf, data, .{})) |json| {
        json_to_send = json;
    } else {
        json_to_send = "null";
    }
    std.debug.print("<< json: {s}\n", .{json_to_send});
    r.sendJson(json_to_send) catch return;
}

fn on_request(sender: *Sender, results: *ResultMap) *const fn (zap.Request) void {
    ctx = HandlerContext{
        .sender = sender,
        .results = results,
    };
    return handler;
}

pub fn runServer(results: ResultMap) !void {
    var gpa = std.heap.GeneralPurposeAllocator(.{}){};
    const allocator = gpa.allocator();
    defer _ = gpa.deinit();
    var sender = Sender.init(allocator);
    var r = results;

    var listener = zap.HttpListener.init(.{
        .port = 42069,
        .on_request = on_request(&sender, &r),
        .log = false,
    });
    try listener.listen();

    std.debug.print(
        \\ Listening on 0.0.0.0:42069
        \\ 
        \\ Check out:
        \\ http://localhost:42069/user/1   # -- first user
        \\ http://localhost:42069/user/2   # -- second user
        \\ http://localhost:42069/user/3   # -- non-existing user
        \\
    , .{});

    // start worker threads
    zap.start(.{
        .threads = 2,
        .workers = 1, // user map cannot be shared among multiple worker processes
    });
}

const Sender = messaging.Sender;
const Receiver = messaging.Receiver;
const ResultMap = messaging.ResultMap;
