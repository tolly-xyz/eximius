//! Posts to X through a browser that's already logged in.

const std = @import("std");
const Io = std.Io;

const config = @import("config");

const usage =
    \\usage:
    \\  xeet post TEXT       send a post
    \\  xeet post -          read the post from stdin
    \\  xeet timeline        show recent posts from your home timeline
    \\
;

pub fn main(init: std.process.Init) !void {
    const io = init.io;
    const arena = init.arena.allocator();
    const args = try init.minimal.args.toSlice(arena);

    var out_buffer: [4096]u8 = undefined;
    var stdout: Io.File.Writer = .initStreaming(.stdout(), io, &out_buffer);
    const out = &stdout.interface;

    if (args.len == 3 and std.mem.eql(u8, args[1], "post")) {
        var text: []const u8 = args[2];
        if (std.mem.eql(u8, text, "-")) {
            var in_buffer: [4096]u8 = undefined;
            var stdin: Io.File.Reader = .initStreaming(.stdin(), io, &in_buffer);
            text = try stdin.interface.allocRemaining(arena, .limited(256 * 1024));
        }
        text = std.mem.trim(u8, text, " \t\r\n");
        if (text.len == 0) std.process.fatal("nothing to post", .{});

        const body = try std.json.Stringify.valueAlloc(arena, .{ .text = text }, .{});
        const result = try call(init, struct { url: ?[]const u8 = null }, "post", body);
        try out.print("{s}\n", .{result.url orelse "posted"});
    } else if (args.len == 2 and std.mem.eql(u8, args[1], "timeline")) {
        const Post = struct { name: []const u8, handle: []const u8, time: []const u8, text: []const u8, url: []const u8 };
        for (try call(init, []Post, "timeline", "{}")) |post|
            try out.print("{s} {s} · {s}\n{s}\n{s}\n\n", .{ post.name, post.handle, post.time, post.text, post.url });
    } else {
        try out.writeAll(usage);
        try out.flush();
        std.process.exit(if (args.len == 2 and std.mem.eql(u8, args[1], "--help")) 0 else 2);
    }
    try out.flush();
}

fn call(init: std.process.Init, Result: type, action: []const u8, body: []const u8) !Result {
    const arena = init.arena.allocator();
    const port = config.port(init.environ_map) catch std.process.fatal("ZATYPOTA_PORT isn't a port number", .{});
    const token = config.readToken(init.io, arena, init.environ_map) catch
        std.process.fatal("no API token found; run `zatypota install` first", .{});

    var client: std.http.Client = .{ .allocator = init.gpa, .io = init.io };
    defer client.deinit();
    var response: Io.Writer.Allocating = .init(arena);
    const result = client.fetch(.{
        .location = .{ .url = try std.fmt.allocPrint(arena, "http://127.0.0.1:{d}/plugins/x/{s}?timeout=60000", .{ port, action }) },
        .method = .POST,
        .payload = body,
        .headers = .{
            .authorization = .{ .override = try std.fmt.allocPrint(arena, "Bearer {s}", .{&token}) },
            .content_type = .{ .override = "application/json" },
        },
        .keep_alive = false,
        .response_writer = &response.writer,
    }) catch |err| switch (err) {
        error.ConnectionRefused => std.process.fatal("nothing is listening on port {d}; is the browser running with eximius loaded?", .{port}),
        // Never retry: the post may have gone out before the connection broke.
        else => std.process.fatal("lost contact with zatypota ({t}); check whether it went through before trying again", .{err}),
    };

    const options: std.json.ParseOptions = .{ .ignore_unknown_fields = true };
    if (result.status != .ok) {
        const problem = std.json.parseFromSliceLeaky(struct { @"error": []const u8 }, arena, response.written(), options) catch
            std.process.fatal("zatypota answered {d}", .{@backingInt(result.status)});
        std.process.fatal("{s}", .{problem.@"error"});
    }
    return std.json.parseFromSliceLeaky(Result, arena, response.written(), options);
}
