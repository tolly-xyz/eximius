//! Talks to a running profile.

const std = @import("std");
const Io = std.Io;

const Profile = @import("profile.zig").Profile;

pub const Status = struct {
    version: []const u8,
    browser_pid: std.posix.pid_t,
};

pub const Reply = struct {
    status: std.http.Status,
    body: []const u8,
};

pub const Client = struct {
    init: std.process.Init,
    profile: Profile,

    pub fn request(c: Client, method: std.http.Method, target: []const u8, body: ?[]const u8) !Reply {
        const io = c.init.io;
        const arena = c.init.arena.allocator();
        const launch = c.profile.launch(io, arena) catch |err| switch (err) {
            error.FileNotFound => return error.NotRunning,
            else => return err,
        };
        const token = try c.profile.token(io, arena);

        var http: std.http.Client = .{ .allocator = c.init.gpa, .io = io };
        defer http.deinit();
        var response: Io.Writer.Allocating = .init(arena);
        const result = http.fetch(.{
            .location = .{ .url = try std.fmt.allocPrint(arena, "http://127.0.0.1:{d}{s}", .{ launch.port, target }) },
            .raw_uri = true,
            .method = method,
            .payload = if (method.requestHasBody()) body orelse "{}" else null,
            .headers = .{
                .authorization = .{ .override = try std.fmt.allocPrint(arena, "Bearer {s}", .{&token}) },
                .content_type = .{ .override = "application/json" },
            },
            .keep_alive = false,
            .response_writer = &response.writer,
        }) catch |err| switch (err) {
            error.ConnectionRefused => return error.NotRunning,
            else => return err,
        };
        return .{ .status = result.status, .body = response.written() };
    }

    pub fn status(c: Client) ?Status {
        const reply = c.request(.GET, "/", null) catch return null;
        if (reply.status != .ok) return null;
        return std.json.parseFromSliceLeaky(Status, c.init.arena.allocator(), reply.body, .{
            .ignore_unknown_fields = true,
        }) catch null;
    }

    pub fn running(c: Client) bool {
        return c.status() != null;
    }
};
