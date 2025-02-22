const std = @import("std");

const zap = @import("zap");

const messaging = @import("./messaging.zig");
const xitter = @import("./xitter.zig");

const HandlerContext = struct {
    post_office: *PostOffice,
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

    xitter.posts(r, ctx.post_office) catch |err| {
        return std.debug.print("POSTS ERROR: {}\n", .{err});
    };
}

fn on_request(post_office: *PostOffice) *const fn (zap.Request) void {
    ctx = HandlerContext{
        .post_office = post_office,
    };
    return handler;
}

pub fn runServer(post_office: *PostOffice) !void {
    var listener = zap.HttpListener.init(.{
        .port = 42069,
        .on_request = on_request(post_office),
        .log = false,
    });
    try listener.listen();

    std.debug.print("Listening on http://localhost:42069\n", .{});

    // start worker threads
    zap.start(.{
        .threads = 2,
        .workers = 1, // user map cannot be shared among multiple worker processes
    });
}

const Sender = messaging.Sender;
const PostOffice = messaging.PostOffice;
