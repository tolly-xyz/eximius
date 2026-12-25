//! Talks to a running profile.

const std = @import("std");
const Io = std.Io;

const Profile = @import("profile.zig").Profile;

pub const Status = struct {
    version: []const u8,
    browser_pid: std.posix.pid_t,
    /// whether it can record traffic
    network: bool = false,
};

pub const Reply = struct {
    status: std.http.Status,
    body: []const u8,
};

pub const Client = struct {
    init: std.process.Init,
    profile: Profile,

    /// Makes a request. If the reply comes in lines, this hands over each one as it
    /// arrives, and returns an empty body.
    pub fn request(
        c: Client,
        method: std.http.Method,
        target: []const u8,
        body: ?[]const u8,
        context: anytype,
        onLine: fn (@TypeOf(context), []const u8) anyerror!void,
    ) !Reply {
        const io = c.init.io;
        const arena = c.init.arena.allocator();
        const launch = c.profile.launch(io, arena) catch |err| switch (err) {
            error.FileNotFound => return error.NotRunning,
            else => return err,
        };
        const token = try c.profile.token(io, arena);

        var http: std.http.Client = .{ .allocator = c.init.gpa, .io = io };
        defer http.deinit();
        const url = try std.fmt.allocPrint(arena, "http://127.0.0.1:{d}{s}", .{ launch.port, target });
        var sent = http.request(method, try .parse(url), .{
            .redirect_behavior = .unhandled,
            .headers = .{
                .authorization = .{ .override = try std.fmt.allocPrint(arena, "Bearer {s}", .{&token}) },
                .content_type = .{ .override = "application/json" },
            },
            .keep_alive = false,
        }) catch |err| switch (err) {
            error.ConnectionRefused => return error.NotRunning,
            else => return err,
        };
        defer sent.deinit();
        if (method.requestHasBody())
            try sent.sendBodyComplete(try arena.dupe(u8, body orelse "{}"))
        else
            try sent.sendBodiless();

        var response = try sent.receiveHead(&.{});
        const reply_status = response.head.status;
        const in_lines = std.mem.eql(u8, response.head.content_type orelse "", "application/x-ndjson");
        const reader = response.reader(try arena.alloc(u8, 64 * 1024));
        var received: Io.Writer.Allocating = .init(arena);
        while (in_lines) {
            received.clearRetainingCapacity();
            _ = reader.streamDelimiter(&received.writer, '\n') catch |err| switch (err) {
                error.EndOfStream => if (received.written().len == 0) break else return error.CutOff,
                else => return err,
            };
            reader.toss(1);
            // An empty one is only a sign of life.
            if (received.written().len > 0) try onLine(context, received.written());
        }
        _ = try reader.streamRemaining(&received.writer);
        return .{ .status = reply_status, .body = received.written() };
    }

    pub fn status(c: Client) ?Status {
        const reply = c.request(.GET, "/", null, {}, ignore) catch return null;
        if (reply.status != .ok) return null;
        return std.json.parseFromSliceLeaky(Status, c.init.arena.allocator(), reply.body, .{
            .ignore_unknown_fields = true,
        }) catch null;
    }

    fn ignore(_: void, _: []const u8) !void {}

    pub fn running(c: Client) bool {
        return c.status() != null;
    }
};
