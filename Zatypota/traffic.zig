//! Reads what sites send and receive from Chromium's own log of it (its NetLog),
//! which `zaty open` has it write into a pipe. Unlike turning on the debugger's
//! network events, that's something pages can't notice.
//!
//! The log covers the whole browser and doesn't know about tabs. The extension does,
//! and claims the responses it wants: it says what it knows about one, and gets the
//! body or the messages. What nobody claims is thrown away.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;

const profiles = @import("profile.zig");
const websocket = @import("websocket.zig");
const Bridge = @import("bridge.zig").Bridge;

/// Where the browser finds the pipe when it starts, and only then.
pub const pipe_dir = "traffic";
pub const pipe_path = pipe_dir ++ "/log";
/// Where it's moved once the browser has opened it. If it stayed, a browser that
/// restarts itself would wait for someone to read it, before starting us.
pub const open_pipe_path = "traffic-log";
const names_path = "traffic-names.json";

const max_line = 8 * 1024 * 1024;
const max_body = 32 * 1024 * 1024;
/// How much to keep that nobody has claimed yet, and for how many of the log's
/// milliseconds after the end.
const max_unclaimed = 64 * 1024 * 1024;
const unclaimed_ms = 5_000;
/// How much text goes into one message to the extension. Some characters take six
/// times the space in JSON.
const part_len = 150 * 1024;
const push_ms = 50;

pub const broken = "zaty can't read the browser's own log of its traffic, which it needs for this. `zaty open --network --restart` starts the browser again";

const too_big_message = "a message was too big";
const no_sense = "its data makes no sense to zaty";

/// The numbers that this browser gives to the events we need.
const Names = struct {
    REQUEST_ALIVE: u32,
    CANCELLED: u32,
    URL_REQUEST_START_JOB: u32,
    URL_REQUEST_DELEGATE_RESPONSE_STARTED: u32,
    URL_REQUEST_JOB_FILTERED_BYTES_READ: u32,
    HTTP_TRANSACTION_READ_RESPONSE_HEADERS: u32,
    SOCKET_ALIVE: u32,
    SOCKET_BYTES_SENT: u32,
    SOCKET_BYTES_RECEIVED: u32,
    SSL_SOCKET_BYTES_SENT: u32,
    SSL_SOCKET_BYTES_RECEIVED: u32,
    HTTP2_SESSION: u32,
    HTTP2_SESSION_INITIALIZED: u32,
    HTTP2_SESSION_SEND_HEADERS: u32,
};
const Name = std.meta.FieldEnum(Names);

const begin = 1;
const end = 2;

/// What the extension says about a response it wants.
pub const Claim = struct {
    id: u64,
    url: []const u8,
    method: []const u8,
    status: u32,
    headers: []const [2][]const u8,
    cached: bool,
    /// the number of the log line that it started after
    after: u64 = 0,
    /// Without it, messages of an event stream or a WebSocket aren't sent.
    wanted: bool = true,
};

/// Something the extension says that isn't an answer to a request.
pub const Order = struct {
    claim: ?Claim = null,
    /// Changes whether the messages of what was claimed are sent.
    want: ?struct { id: u64, on: bool } = null,
    /// Asks to be told once everything up to now has been read.
    sync: ?u64 = null,
    /// Whether any responses will be claimed, and whether someone's waiting for them.
    mode: ?struct { recording: bool, following: bool } = null,
};

/// What the extension is told about something it claimed.
const News = struct {
    of: u64,
    /// the number of the log line that started it
    began: ?u64 = null,
    direction: ?[]const u8 = null,
    event: ?[]const u8 = null,
    body: ?[]const u8 = null,
    base64: ?bool = null,
    /// whether the rest of the body follows
    more: ?bool = null,
    /// why there's no body
    missing: ?[]const u8 = null,
    /// why there won't be more messages
    lost: ?[]const u8 = null,
    /// whether that was all
    done: ?bool = null,
};

const Header = []const u8;

const Message = struct { sent: bool = false, event: ?[]const u8 = null, body: []const u8, text: bool = true };

const Request = struct {
    arena: std.heap.ArenaAllocator,
    began: u64,
    url: []const u8 = "",
    method: []const u8 = "",
    status: u32 = 0,
    headers: []const Header = &.{},
    /// in order of their answers; 0 until there is one
    started: u64 = 0,
    claim: ?u64 = null,
    wanted: bool = false,
    ended_ms: ?u64 = null,
    cancelled: bool = false,
    too_big: bool = false,
    body: std.ArrayList(u8) = .empty,
    kind: enum { response, events, socket } = .response,
    /// messages that arrived before the claim did
    early: std.ArrayList(Message) = .empty,
    early_len: usize = 0,
    /// why there won't be messages, or no more of them
    lost: ?[]const u8 = null,
    /// for a WebSocket
    received: websocket.Reader = .{ .masked = false },
    sent: websocket.Reader = .{ .masked = true },

    fn header(r: *const Request, name: []const u8) ?[]const u8 {
        for (r.headers) |line| {
            const found, const value = std.mem.cut(u8, line, ":") orelse continue;
            if (std.ascii.eqlIgnoreCase(found, name)) return std.mem.trim(u8, value, " \t");
        }
        return null;
    }
};

/// A connection that has carried, or may carry, a WebSocket.
const Socket = struct {
    /// Which of the log's two layers it's in.
    secure: bool,
    /// The start of the answer that turns it into a WebSocket, until that's complete.
    head: std.ArrayList(u8) = .empty,
    /// the request that owns it, once the log has linked them
    request: ?i64 = null,
    accept: ?[]const u8 = null,
    received: std.ArrayList(u8) = .empty,
    sent: std.ArrayList(u8) = .empty,
    http2: ?*Http2 = null,

    fn deinit(s: *Socket, gpa: Allocator) void {
        s.head.deinit(gpa);
        if (s.accept) |text| gpa.free(text);
        s.received.deinit(gpa);
        s.sent.deinit(gpa);
        if (s.http2) |h| {
            h.received.pending.deinit(gpa);
            h.sent.pending.deinit(gpa);
            h.streams.deinit(gpa);
            gpa.destroy(h);
        }
    }
};

/// HTTP/2 puts the frames of many streams on one connection. Those of WebSockets are
/// in there too, if the server's settings allow it.
const Http2 = struct {
    const Side = struct {
        pending: std.ArrayList(u8) = .empty,
        /// how much of the current frame isn't of interest
        skip: usize = 0,
        begun: bool = false,
    };
    received: Side = .{},
    sent: Side = .{},
    /// from stream to request
    streams: std.AutoHashMapUnmanaged(u32, i64) = .empty,
};

pub const Traffic = struct {
    io: Io,
    gpa: Allocator,
    bridge: *Bridge,
    /// Only the extension knows this path, so sites can't tell that it's there.
    push_path: [33]u8 = undefined,

    mutex: Io.Mutex = .init,
    names: ?Names = null,
    /// why there's nothing to read
    problem: ?[]const u8 = null,
    requests: std.AutoArrayHashMapUnmanaged(i64, *Request) = .empty,
    sockets: std.AutoHashMapUnmanaged(i64, *Socket) = .empty,
    /// from HTTP/2 session to socket
    sessions: std.AutoHashMapUnmanaged(i64, i64) = .empty,
    claims: std.ArrayList(Waiting) = .empty,
    lines: u64 = 0,
    /// the time of the last line, in the log's milliseconds
    now: u64 = 0,
    answers: u64 = 0,
    recording: bool = false,
    following: bool = false,
    unclaimed_len: usize = 0,
    complained: bool = false,

    /// The extension reads one long answer from us. Whatever we write there makes
    /// Chromium pass on what it logged before, and shows up in the log itself.
    pushing: Io.Condition = .init,
    marks_written: u64 = 0,
    marks_read: u64 = 0,
    syncs: std.ArrayList(Sync) = .empty,

    const Waiting = struct { claim: std.json.Parsed(Claim), mark: u64 };
    const Sync = struct { id: u64, mark: u64 };

    pub fn init(io: Io, gpa: Allocator, bridge: *Bridge) !Traffic {
        var t: Traffic = .{ .io = io, .gpa = gpa, .bridge = bridge };
        var bytes: [16]u8 = undefined;
        try io.randomSecure(&bytes);
        t.push_path = ("/" ++ std.fmt.bytesToHex(bytes, .lower)).*;
        return t;
    }

    // Reading the log

    /// Opens the pipe, and moves it to where only we find it.
    pub fn open(io: Io, arena: Allocator, profile: profiles.Profile) !Io.File {
        const cwd = Io.Dir.cwd();
        const now = try profile.path(arena, open_pipe_path);
        cwd.rename(try profile.path(arena, pipe_path), cwd, now, io) catch |err| switch (err) {
            error.FileNotFound => {}, // we're not the first to read it
            else => return err,
        };
        cwd.deleteTree(io, try profile.path(arena, pipe_dir)) catch {};
        // Waiting for a writer would take forever if there's none.
        const fd = try std.posix.openat(std.posix.AT.FDCWD, now, .{ .ACCMODE = .RDONLY, .NONBLOCK = true, .CLOEXEC = true }, 0);
        const file: Io.File = .{ .handle = fd, .flags = .{ .nonblocking = false } };
        const flags = std.posix.system.fcntl(fd, std.posix.F.GETFL, @as(usize, 0));
        const nonblock: u32 = @bitCast(std.posix.O{ .NONBLOCK = true });
        _ = std.posix.system.fcntl(fd, std.posix.F.SETFL, @as(usize, @intCast(flags)) & ~@as(usize, nonblock));
        // A bigger pipe means fewer switches between the browser and us.
        if (@import("builtin").os.tag == .linux) _ = std.posix.system.fcntl(fd, 1031, 1024 * 1024);
        return file;
    }

    /// Reads until the browser stops writing.
    pub fn run(t: *Traffic, profile: profiles.Profile, file: Io.File) void {
        t.read(profile, file) catch |err| std.log.err("reading the browser's traffic log: {t}", .{err});
        t.mutex.lockUncancelable(t.io);
        defer t.mutex.unlock(t.io);
        t.fail();
    }

    fn read(t: *Traffic, profile: profiles.Profile, file: Io.File) !void {
        var arena: std.heap.ArenaAllocator = .init(t.gpa);
        defer arena.deinit();
        const path = try profile.path(t.gpa, names_path);
        defer t.gpa.free(path);
        const cwd = Io.Dir.cwd();
        // The browser only says these at the start, which another host may have read.
        if (cwd.readFileAlloc(t.io, path, arena.allocator(), .limited(64 * 1024))) |text| {
            t.names = std.json.parseFromSliceLeaky(Names, arena.allocator(), text, .{}) catch null;
        } else |_| {}

        const buffer = try t.gpa.alloc(u8, max_line);
        defer t.gpa.free(buffer);
        var reader = file.readerStreaming(t.io, buffer);
        const in = &reader.interface;
        while (true) {
            const text = in.takeDelimiter('\n') catch |err| switch (err) {
                error.StreamTooLong => {
                    std.log.warn("skipping a line of over {d} bytes in the traffic log", .{max_line});
                    _ = try in.discardDelimiterInclusive('\n');
                    continue;
                },
                else => return err,
            } orelse return;
            _ = arena.reset(.{ .retain_with_limit = 1024 * 1024 });
            if (std.mem.startsWith(u8, text, "{\"constants\"")) {
                const names = try readNames(arena.allocator(), text);
                try cwd.writeFile(t.io, .{ .sub_path = path, .data = try std.json.Stringify.valueAlloc(arena.allocator(), names, .{}) });
                t.mutex.lockUncancelable(t.io);
                defer t.mutex.unlock(t.io);
                t.names = names;
                continue;
            }
            t.mutex.lockUncancelable(t.io);
            defer t.mutex.unlock(t.io);
            t.line(arena.allocator(), text) catch |err| switch (err) {
                error.OutOfMemory => return err,
                // The first one we get may have been cut off.
                else => if (!t.complained and t.lines > 1) {
                    t.complained = true;
                    std.log.warn("can't make sense of a line in the traffic log: {t}", .{err});
                },
            };
        }
    }

    fn fail(t: *Traffic) void {
        if (t.problem == null) t.problem = broken;
        t.answerSyncs();
    }

    const Event = struct { name: Name, id: i64, phase: u8, time: u64 };

    /// Finds what kind of line it is without parsing it, as most aren't of interest.
    fn classify(names: Names, text: []const u8) ?Event {
        const at = std.mem.findLast(u8, text[text.len -| 24..], "\"type\":") orelse return null;
        const number = leadingInt(u32, text[text.len -| 24..][at + "\"type\":".len ..]) orelse return null;
        const name: Name = inline for (@typeInfo(Names).@"struct".field_names) |field| {
            if (@field(names, field) == number) break @field(Name, field);
        } else return null;
        // Sources, unlike what's in the params, are always near the end.
        const tail = text[text.len -| 200..];
        const source = tail[(std.mem.findLast(u8, tail, "\"source\":{\"id\":") orelse return null) + "\"source\":{\"id\":".len ..];
        const phase = tail[(std.mem.findLast(u8, tail, "\"phase\":") orelse return null) + "\"phase\":".len ..];
        const time = tail[(std.mem.findLast(u8, tail, "\"time\":\"") orelse return null) + "\"time\":\"".len ..];
        return .{
            .name = name,
            .id = leadingInt(i64, source) orelse return null,
            .phase = leadingInt(u8, phase) orelse return null,
            .time = leadingInt(u64, time) orelse return null,
        };
    }

    fn line(t: *Traffic, arena: Allocator, text: []const u8) !void {
        const names = t.names orelse return;
        t.lines += 1;
        const event = classify(names, text) orelse return;
        t.now = event.time;
        switch (event.name) {
            .REQUEST_ALIVE => if (event.phase == end) {
                const r = t.requests.get(event.id) orelse return;
                if (std.mem.find(u8, text, "\"net_error\":") != null) r.cancelled = true;
                try t.ended(event.id, r);
            },
            .CANCELLED => if (t.requests.get(event.id)) |r| {
                r.cancelled = true;
            },
            .URL_REQUEST_START_JOB => if (event.phase == begin) {
                const params = try parse(arena, text, struct { url: []const u8, method: []const u8 });
                try t.startJob(event.id, params.url, params.method);
            },
            .HTTP_TRANSACTION_READ_RESPONSE_HEADERS => {
                const r = t.requests.get(event.id) orelse return;
                const params = try parse(arena, text, struct { headers: []const []const u8 });
                if (params.headers.len == 0) return;
                const headers = try r.arena.allocator().alloc(Header, params.headers.len - 1);
                for (headers, params.headers[1..]) |*to, from| to.* = try r.arena.allocator().dupe(u8, from);
                r.headers = headers;
                var words = std.mem.tokenizeScalar(u8, params.headers[0], ' ');
                _ = words.next();
                r.status = std.fmt.parseInt(u32, words.next() orelse "", 10) catch 0;
            },
            .URL_REQUEST_DELEGATE_RESPONSE_STARTED => if (event.phase == begin) {
                const r = t.requests.get(event.id) orelse return;
                try t.responseStarted(event.id, r);
            },
            .URL_REQUEST_JOB_FILTERED_BYTES_READ => {
                const r = t.requests.get(event.id) orelse return;
                try t.bytesRead(r, try readBytes(arena, text));
            },
            .SOCKET_BYTES_SENT => try t.socketBytes(arena, event.id, false, true, text),
            .SOCKET_BYTES_RECEIVED => try t.socketBytes(arena, event.id, false, false, text),
            .SSL_SOCKET_BYTES_SENT => try t.socketBytes(arena, event.id, true, true, text),
            .SSL_SOCKET_BYTES_RECEIVED => try t.socketBytes(arena, event.id, true, false, text),
            .SOCKET_ALIVE => if (event.phase == end) try t.socketClosed(event.id),
            .HTTP2_SESSION_INITIALIZED => {
                const params = try parse(arena, text, struct { source_dependency: struct { id: i64 } });
                const socket = try t.newSocket(params.source_dependency.id, true);
                socket.http2 = try t.gpa.create(Http2);
                socket.http2.?.* = .{};
                try t.sessions.put(t.gpa, event.id, params.source_dependency.id);
            },
            .HTTP2_SESSION => if (event.phase == end) {
                if (t.sessions.fetchRemove(event.id)) |session| try t.socketClosed(session.value);
            },
            .HTTP2_SESSION_SEND_HEADERS => {
                const id = t.sessions.get(event.id) orelse return;
                const h = (t.sockets.get(id) orelse return).http2 orelse return;
                if (std.mem.find(u8, text, "\":protocol: websocket\"") == null) return;
                const params = try parse(arena, text, struct { stream_id: u32, source_dependency: struct { id: i64 } });
                try h.streams.put(t.gpa, params.stream_id, params.source_dependency.id);
            },
        }
    }

    fn startJob(t: *Traffic, id: i64, url: []const u8, method: []const u8) !void {
        const r = t.requests.get(id) orelse new: {
            t.expire();
            const new = try t.gpa.create(Request);
            errdefer t.gpa.destroy(new);
            new.* = .{ .arena = .init(t.gpa), .began = t.lines };
            try t.requests.put(t.gpa, id, new);
            break :new new;
        };
        // This comes again after a redirect.
        r.url = try r.arena.allocator().dupe(u8, withoutHash(url));
        r.method = try r.arena.allocator().dupe(u8, method);
        r.status = 0;
        r.headers = &.{};
    }

    fn responseStarted(t: *Traffic, id: i64, r: *Request) !void {
        if (r.started != 0) return;
        t.answers += 1;
        r.started = t.answers;
        const mime = r.header("content-type") orelse "";
        // Over HTTP/2, the answer that opens a WebSocket is a plain 200.
        if ((r.status == 101 or r.status == 200) and (std.mem.startsWith(u8, r.url, "ws:") or std.mem.startsWith(u8, r.url, "wss:")))
            r.kind = .socket
        else if (std.ascii.startsWithIgnoreCase(mime, "text/event-stream"))
            r.kind = .events
        else if (!t.recording and !t.isPush(r)) {
            return t.drop(id);
        }
        if (r.kind == .socket and !try t.findSocket(id, r)) r.lost = "zaty can't find its data in the browser's log";
        for (t.claims.items, 0..) |*waiting, i| if (fits(waiting.claim.value, r)) {
            var taken = t.claims.orderedRemove(i);
            defer taken.claim.deinit();
            return t.give(id, r, taken.claim.value);
        };
    }

    /// Links a WebSocket to the connection it's on, which has been in the log by now.
    fn findSocket(t: *Traffic, id: i64, r: *Request) !bool {
        const accept = r.header("sec-websocket-accept");
        var sockets = t.sockets.valueIterator();
        while (sockets.next()) |entry| {
            const socket = entry.*;
            if (socket.http2) |h| {
                var streams = h.streams.valueIterator();
                while (streams.next()) |request| if (request.* == id) return true;
            }
            if (!std.mem.eql(u8, socket.accept orelse continue, accept orelse continue)) continue;
            socket.request = id;
            try t.webSocketBytes(id, false, socket.received.items);
            try t.webSocketBytes(id, true, socket.sent.items);
            socket.received.clearAndFree(t.gpa);
            socket.sent.clearAndFree(t.gpa);
            return true;
        }
        return false;
    }

    fn bytesRead(t: *Traffic, r: *Request, bytes: []const u8) !void {
        if (t.isPush(r)) return t.readMark(bytes);
        switch (r.kind) {
            .socket => {},
            .events => {
                if (r.lost != null) return;
                try r.body.appendSlice(t.gpa, bytes);
                try t.readEvents(r);
                if (r.body.items.len > max_body) {
                    r.body.clearAndFree(t.gpa);
                    try t.lose(r, too_big_message);
                }
            },
            .response => {
                if (r.too_big) return;
                if (r.body.items.len + bytes.len > max_body) {
                    if (r.claim == null) t.unclaimed_len -= r.body.items.len;
                    r.too_big = true;
                    return r.body.clearAndFree(t.gpa);
                }
                try r.body.appendSlice(t.gpa, bytes);
                if (r.claim != null) return;
                t.unclaimed_len += bytes.len;
                // The oldest is the least likely to be claimed.
                while (t.unclaimed_len > max_unclaimed) {
                    const oldest = for (t.requests.values()) |other| {
                        if (other.kind == .response and other.claim == null and other.body.items.len > 0) break other;
                    } else break;
                    t.unclaimed_len -= oldest.body.items.len;
                    oldest.too_big = true;
                    oldest.body.clearAndFree(t.gpa);
                }
            },
        }
    }

    fn ended(t: *Traffic, id: i64, r: *Request) !void {
        // A WebSocket goes on after its request, until its connection ends.
        if (r.kind == .socket and r.lost == null) return;
        if (r.started == 0) return t.drop(id);
        r.ended_ms = t.now;
        if (r.claim == null) return;
        try t.finish(id, r);
    }

    /// Says that there won't be more messages, now or once someone claims it.
    fn lose(t: *Traffic, r: *Request, why: []const u8) !void {
        r.lost = why;
        if (r.claim) |of| try t.tell(.{ .of = of, .lost = why, .done = true });
    }

    /// Sends what's been claimed and is complete.
    fn finish(t: *Traffic, id: i64, r: *Request) !void {
        const of = r.claim.?;
        if (r.kind != .response or r.cancelled) {
            if (r.lost == null) try t.tell(.{ .of = of, .done = true });
        } else if (r.too_big)
            try t.tell(.{ .of = of, .began = r.began, .missing = "the body was too big to keep", .done = true })
        else
            try t.tellBody(.{ .of = of, .began = r.began, .done = true }, r.body.items, true);
        t.drop(id);
    }

    fn drop(t: *Traffic, id: i64) void {
        const r = (t.requests.fetchOrderedRemove(id) orelse return).value;
        if (r.kind == .response and r.claim == null) t.unclaimed_len -= r.body.items.len;
        r.body.deinit(t.gpa);
        t.dropEarly(r);
        r.received.deinit(t.gpa);
        r.sent.deinit(t.gpa);
        r.arena.deinit();
        t.gpa.destroy(r);
    }

    /// Forgets responses that nobody claimed.
    fn expire(t: *Traffic) void {
        var i: usize = 0;
        while (i < t.requests.count()) {
            const ended_ms = t.requests.values()[i].ended_ms;
            if (ended_ms != null and t.now -| ended_ms.? > unclaimed_ms) t.drop(t.requests.keys()[i]) else i += 1;
        }
    }

    // Claims

    /// Takes what the extension says about traffic.
    pub fn order(t: *Traffic, text: []const u8) !void {
        const parsed = try std.json.parseFromSlice(struct { traffic: Order }, t.gpa, text, .{ .allocate = .alloc_always });
        defer parsed.deinit();
        const o = parsed.value.traffic;
        t.mutex.lockUncancelable(t.io);
        defer t.mutex.unlock(t.io);
        if (o.mode) |mode| {
            t.recording = mode.recording;
            t.following = mode.following;
            if (!t.recording) {
                // Nobody's going to claim these.
                var i: usize = 0;
                while (i < t.requests.count()) {
                    const r = t.requests.values()[i];
                    if (r.kind == .response and r.claim == null and r.started != 0 and !t.isPush(r)) t.drop(t.requests.keys()[i]) else i += 1;
                }
            }
        }
        if (o.claim) |claim| try t.take(claim);
        if (o.want) |want| for (t.requests.values()) |r| {
            if (r.claim == want.id) r.wanted = want.on;
        } else for (t.claims.items) |*waiting| {
            if (waiting.claim.value.id == want.id) waiting.claim.value.wanted = want.on;
        };
        if (o.sync) |id| {
            try t.syncs.append(t.gpa, .{ .id = id, .mark = t.marks_written + 1 });
            if (t.problem != null) t.answerSyncs();
        }
        t.pushing.broadcast(t.io);
    }

    fn take(t: *Traffic, claim: Claim) !void {
        var best: ?i64 = null;
        var first: u64 = std.math.maxInt(u64);
        for (t.requests.keys(), t.requests.values()) |id, r| if (r.started < first and fits(claim, r)) {
            best = id;
            first = r.started;
        };
        if (best) |id| return t.give(id, t.requests.get(id).?, claim);
        // The log is usually a bit behind.
        const text = try std.json.Stringify.valueAlloc(t.gpa, claim, .{});
        defer t.gpa.free(text);
        const copy = try std.json.parseFromSlice(Claim, t.gpa, text, .{ .allocate = .alloc_always });
        errdefer copy.deinit();
        try t.claims.append(t.gpa, .{ .claim = copy, .mark = t.marks_written + 1 });
    }

    /// Whether this is certainly the response that's meant, or as good as it.
    fn fits(claim: Claim, r: *const Request) bool {
        if (!mayFit(claim, r)) return false;
        // The log doesn't have the headers of what's from the cache.
        if (claim.cached) return r.status == 0 or r.status == 304;
        return r.status == claim.status and matching(claim, r) == claim.headers.len;
    }

    fn mayFit(claim: Claim, r: *const Request) bool {
        return r.started != 0 and r.claim == null and r.began > claim.after and
            std.mem.eql(u8, r.method, claim.method) and std.mem.eql(u8, r.url, withoutHash(claim.url));
    }

    fn matching(claim: Claim, r: *const Request) usize {
        var count: usize = 0;
        for (claim.headers) |header| for (r.headers) |text| {
            const name, const value = std.mem.cut(u8, text, ":") orelse continue;
            if (!std.ascii.eqlIgnoreCase(name, header[0])) continue;
            if (!std.mem.eql(u8, std.mem.trim(u8, value, " \t"), std.mem.trim(u8, header[1], " \t"))) continue;
            count += 1;
            break;
        };
        return count;
    }

    fn give(t: *Traffic, id: i64, r: *Request, claim: Claim) !void {
        r.claim = claim.id;
        r.wanted = claim.wanted;
        if (r.kind == .response) t.unclaimed_len -= r.body.items.len;
        if (r.wanted) for (r.early.items) |message| try t.tellMessage(r, message);
        t.dropEarly(r);
        if (r.lost) |why| try t.lose(r, why);
        if (r.ended_ms != null) try t.finish(id, r);
    }

    /// The log has been read up to this mark, so whatever a claim from before it's
    /// about must have been in there.
    fn settle(t: *Traffic, mark: u64) !void {
        var i: usize = 0;
        while (i < t.claims.items.len) {
            if (t.claims.items[i].mark > mark) {
                i += 1;
                continue;
            }
            var waiting = t.claims.orderedRemove(i);
            defer waiting.claim.deinit();
            const claim = waiting.claim.value;
            var best: ?i64 = null;
            var score: usize = 0;
            for (t.requests.keys(), t.requests.values()) |id, r| {
                if (!mayFit(claim, r)) continue;
                const found = matching(claim, r) + 1;
                if (found > score) best = id;
                score = @max(score, found);
            }
            if (best) |id|
                try t.give(id, t.requests.get(id).?, claim)
            else
                try t.tell(.{ .of = claim.id, .missing = "the browser's log doesn't have the body", .done = true });
        }
    }

    // Marks

    fn isPush(t: *const Traffic, r: *const Request) bool {
        return std.mem.startsWith(u8, r.url, "http://127.0.0.1:") and std.mem.endsWith(u8, r.url, &t.push_path);
    }

    fn readMark(t: *Traffic, bytes: []const u8) !void {
        var marks = std.mem.tokenizeScalar(u8, bytes, '\n');
        while (marks.next()) |text| t.marks_read = @max(t.marks_read, std.fmt.parseInt(u64, text, 10) catch continue);
        try t.settle(t.marks_read);
        t.answerSyncs();
    }

    fn answerSyncs(t: *Traffic) void {
        while (t.syncs.items.len > 0) {
            if (t.problem == null and t.syncs.items[0].mark > t.marks_read) return;
            const sync = t.syncs.orderedRemove(0);
            t.bridge.send(.{ .traffic = .{ .synced = sync.id, .line = t.lines, .problem = t.problem } }) catch {};
        }
    }

    /// Whether anything's expected that may be stuck in the browser.
    fn expecting(t: *const Traffic) bool {
        if (t.syncs.items.len > 0) return true;
        if (!t.following) return false;
        if (t.claims.items.len > 0) return true;
        for (t.requests.values()) |r| if (r.claim != null and r.wanted) return true;
        return false;
    }

    /// Answers the extension's request, for as long as it wants more.
    pub fn push(t: *Traffic, out: *std.http.BodyWriter) !void {
        while (true) {
            const mark = mark: {
                try t.mutex.lock(t.io);
                defer t.mutex.unlock(t.io);
                while (!t.expecting()) try t.pushing.wait(t.io, &t.mutex);
                t.marks_written += 1;
                break :mark t.marks_written;
            };
            // Chromium writes the log out after every 15 events, and reading any of
            // these makes a few.
            try out.writer.print("{d}\n", .{mark});
            for (0..5) |_| {
                try out.writer.flush();
                try out.flush();
                try t.io.sleep(.fromMilliseconds(1), .awake);
                try out.writer.writeAll("\n");
            }
            try t.io.sleep(.fromMilliseconds(push_ms - 5), .awake);
        }
    }

    // WebSockets

    fn newSocket(t: *Traffic, id: i64, secure: bool) !*Socket {
        const found = try t.sockets.getOrPut(t.gpa, id);
        if (found.found_existing) found.value_ptr.*.deinit(t.gpa) else found.value_ptr.* = try t.gpa.create(Socket);
        found.value_ptr.*.* = .{ .secure = secure };
        return found.value_ptr.*;
    }

    fn socketBytes(t: *Traffic, arena: Allocator, id: i64, secure: bool, sent: bool, text: []const u8) !void {
        const socket = t.sockets.get(id) orelse new: {
            // "HTTP/1.1 101" in base64
            const start = bytesStart(text) orelse return;
            if (sent or !std.mem.startsWith(u8, text[start..], "SFRUUC8xLjEgMTAx")) return;
            break :new try t.newSocket(id, secure);
        };
        if (socket.secure != secure) return;
        const bytes = try readBytes(arena, text);
        if (socket.http2) |h| return t.http2Bytes(id, h, sent, bytes) catch |err| {
            if (err != error.NotAFrame) return err;
            var streams = h.streams.valueIterator();
            while (streams.next()) |request| if (t.requests.get(request.*)) |r| {
                try t.lose(r, no_sense);
                try t.webSocketClosed(request.*);
            };
            t.dropSocket(id);
        };
        if (socket.accept == null) {
            if (sent) return;
            try socket.head.appendSlice(t.gpa, bytes);
            const len = (std.mem.find(u8, socket.head.items, "\r\n\r\n") orelse {
                if (socket.head.items.len > 256 * 1024) t.dropSocket(id);
                return;
            }) + 4;
            var headers = std.mem.splitSequence(u8, socket.head.items[0..len], "\r\n");
            while (headers.next()) |header| {
                const name, const value = std.mem.cut(u8, header, ":") orelse continue;
                if (std.ascii.eqlIgnoreCase(name, "sec-websocket-accept"))
                    socket.accept = try t.gpa.dupe(u8, std.mem.trim(u8, value, " \t"));
            }
            if (socket.accept == null) return t.dropSocket(id);
            try socket.received.appendSlice(t.gpa, socket.head.items[len..]);
            return socket.head.clearAndFree(t.gpa);
        }
        if (socket.request) |request| return t.webSocketBytes(request, sent, bytes);
        try (if (sent) &socket.sent else &socket.received).appendSlice(t.gpa, bytes);
    }

    fn webSocketBytes(t: *Traffic, id: i64, sent: bool, bytes: []const u8) !void {
        const r = t.requests.get(id) orelse return;
        if (r.lost != null) return;
        const reader = if (sent) &r.sent else &r.received;
        if (reader.closed) return;
        t.webSocketMessages(r, reader, sent, bytes) catch |err| switch (err) {
            error.NotAFrame, error.TooLong => {
                std.log.warn("lost track of a WebSocket: {t}", .{err});
                try t.lose(r, if (err == error.TooLong) too_big_message else no_sense);
            },
            else => return err,
        };
        if (r.received.closed and r.sent.closed) try t.webSocketClosed(id);
    }

    fn webSocketMessages(t: *Traffic, r: *Request, reader: *websocket.Reader, sent: bool, bytes: []const u8) !void {
        try reader.add(t.gpa, bytes);
        while (try reader.next(t.gpa)) |message|
            try t.received(r, .{ .sent = sent, .body = message.body, .text = message.text });
    }

    fn socketClosed(t: *Traffic, id: i64) !void {
        const socket = t.sockets.get(id) orelse return;
        if (socket.request) |request| try t.webSocketClosed(request);
        if (socket.http2) |h| {
            var streams = h.streams.valueIterator();
            while (streams.next()) |request| try t.webSocketClosed(request.*);
        }
        t.dropSocket(id);
    }

    fn webSocketClosed(t: *Traffic, id: i64) !void {
        const r = t.requests.get(id) orelse return;
        r.ended_ms = t.now;
        if (r.claim != null) try t.finish(id, r);
    }

    fn dropSocket(t: *Traffic, id: i64) void {
        const socket = (t.sockets.fetchRemove(id) orelse return).value;
        socket.deinit(t.gpa);
        t.gpa.destroy(socket);
    }

    /// Takes the frames of one side apart, as far as they're complete.
    fn http2Bytes(t: *Traffic, id: i64, h: *Http2, sent: bool, bytes: []const u8) !void {
        const side = if (sent) &h.sent else &h.received;
        try side.pending.appendSlice(t.gpa, bytes);
        var at: usize = 0;
        defer if (t.sockets.contains(id)) {
            const rest = side.pending.items[at..];
            std.mem.copyForwards(u8, side.pending.items[0..rest.len], rest);
            side.pending.shrinkRetainingCapacity(rest.len);
        };
        const preface = "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n";
        if (sent and !side.begun) {
            if (side.pending.items.len < preface.len) return;
            at = preface.len;
            side.begun = true;
        }
        while (true) {
            const left = side.pending.items[at..];
            if (left.len < 9) return;
            const len = std.mem.readInt(u24, left[0..3], .big);
            if (left.len < 9 + @as(usize, len)) return;
            const flags = left[4];
            const stream = std.mem.readInt(u32, left[5..9], .big) & 0x7fff_ffff;
            var payload = left[9..][0..len];
            at += 9 + @as(usize, len);
            switch (left[3]) {
                0 => if (h.streams.get(stream)) |request| { // data
                    if (flags & 8 != 0) { // padded
                        if (payload.len == 0 or payload[0] >= payload.len) return error.NotAFrame;
                        payload = payload[1 .. payload.len - payload[0]];
                    }
                    try t.webSocketBytes(request, sent, payload);
                    if (!sent and flags & 1 != 0) { // the last of it
                        try t.webSocketClosed(request);
                        _ = h.streams.remove(stream);
                    }
                },
                3 => if (h.streams.fetchRemove(stream)) |gone| try t.webSocketClosed(gone.value), // reset
                4 => if (!sent and !side.begun) { // the server's settings, which come first
                    side.begun = true;
                    var allowed = false;
                    var settings = std.mem.window(u8, payload, 6, 6);
                    while (settings.next()) |setting| {
                        if (setting.len == 6 and setting[1] == 8 and setting[0] == 0 and setting[5] == 1) allowed = true;
                    }
                    if (!allowed) return t.dropSocket(id);
                },
                else => {},
            }
        }
    }

    // Messages

    /// Splits off the events that have completely arrived.
    fn readEvents(t: *Traffic, r: *Request) !void {
        const text = r.body.items;
        var at: usize = 0;
        while (eventEnd(text[at..])) |len| {
            defer at += len;
            var event: ?[]const u8 = null;
            var data: std.ArrayList(u8) = .empty;
            defer data.deinit(t.gpa);
            var has_data = false;
            var fields = std.mem.tokenizeAny(u8, std.mem.cutPrefix(u8, text[at..][0..len], "\xef\xbb\xbf") orelse text[at..][0..len], "\r\n");
            while (fields.next()) |field| {
                const name, var value = std.mem.cut(u8, field, ":") orelse .{ field, "" };
                value = std.mem.cutPrefix(u8, value, " ") orelse value;
                if (std.mem.eql(u8, name, "event")) event = value;
                if (std.mem.eql(u8, name, "data")) {
                    if (has_data) try data.append(t.gpa, '\n');
                    has_data = true;
                    try data.appendSlice(t.gpa, value);
                }
            }
            if (!has_data) continue;
            if (event == null or event.?.len == 0) event = "message";
            try t.received(r, .{ .event = event, .body = data.items });
        }
        std.mem.copyForwards(u8, r.body.items[0 .. text.len - at], text[at..]);
        r.body.shrinkRetainingCapacity(text.len - at);
    }

    fn received(t: *Traffic, r: *Request, message: Message) !void {
        if (r.claim != null) {
            if (r.wanted) try t.tellMessage(r, message);
            return;
        }
        // The claim is on its way.
        if (r.early_len + message.body.len > max_body) return;
        r.early_len += message.body.len;
        try r.early.append(t.gpa, .{
            .sent = message.sent,
            .text = message.text,
            .event = if (message.event) |event| try t.gpa.dupe(u8, event) else null,
            .body = try t.gpa.dupe(u8, message.body),
        });
    }

    fn dropEarly(t: *Traffic, r: *Request) void {
        for (r.early.items) |message| {
            if (message.event) |event| t.gpa.free(event);
            t.gpa.free(message.body);
        }
        r.early.clearAndFree(t.gpa);
    }

    fn tellMessage(t: *Traffic, r: *Request, message: Message) !void {
        try t.tellBody(.{
            .of = r.claim.?,
            .direction = if (message.sent) "sent" else "received",
            .event = message.event,
        }, message.body, message.text);
    }

    /// In as many messages as it takes. Text that isn't UTF-8 goes as base64, for the
    /// extension to make sense of.
    fn tellBody(t: *Traffic, about: News, body: []const u8, text: bool) !void {
        const plain = text and std.unicode.utf8ValidateSlice(body);
        var at: usize = 0;
        while (true) {
            // Base64 of a multiple of three can be put together again.
            var to = @min(body.len, at + part_len / 3 * 3);
            if (plain) while (to < body.len and body[to] & 0xc0 == 0x80) {
                to -= 1;
            };
            var news = about;
            if (to < body.len) {
                news.more = true;
                news.done = null;
            }
            if (plain) {
                news.body = body[at..to];
                try t.tell(news);
            } else {
                const encoder = std.base64.standard.Encoder;
                const encoded = try t.gpa.alloc(u8, encoder.calcSize(to - at));
                defer t.gpa.free(encoded);
                news.body = encoder.encode(encoded, body[at..to]);
                news.base64 = true;
                try t.tell(news);
            }
            at = to;
            if (at == body.len) return;
        }
    }

    fn tell(t: *Traffic, news: News) !void {
        t.bridge.send(.{ .traffic = news }) catch |err|
            std.log.warn("couldn't tell the extension about traffic: {t}", .{err});
    }
};

fn readNames(arena: Allocator, text: []const u8) !Names {
    // It's the start of one big object, so it has to be closed first.
    const comma = std.mem.findScalarLast(u8, text, ',') orelse return error.UnknownFormat;
    const whole = try std.mem.concat(arena, u8, &.{ text[0..comma], "}" });
    const parsed = try std.json.parseFromSliceLeaky(struct {
        constants: struct { logEventTypes: std.json.ArrayHashMap(u32) },
    }, arena, whole, .{ .ignore_unknown_fields = true });
    var names: Names = undefined;
    inline for (@typeInfo(Names).@"struct".field_names) |field| {
        @field(names, field) = parsed.constants.logEventTypes.map.get(field) orelse {
            std.log.warn("this browser's traffic log has no {s}", .{field});
            return error.UnknownFormat;
        };
    }
    return names;
}

fn parse(arena: Allocator, text: []const u8, comptime Params: type) !Params {
    const last = std.mem.findScalarLast(u8, text, '}') orelse return error.UnknownFormat;
    const parsed = try std.json.parseFromSliceLeaky(struct { params: Params }, arena, closed(text[0 .. last + 1]), .{ .ignore_unknown_fields = true });
    return parsed.params;
}

/// The log's last line also ends the log.
fn closed(text: []const u8) []const u8 {
    return std.mem.cutSuffix(u8, text, "]}") orelse text;
}

/// Where the base64 text starts in a line that has some.
fn bytesStart(text: []const u8) ?usize {
    const key = "\"bytes\":\"";
    const at = std.mem.find(u8, text[0..@min(text.len, 200)], key) orelse return null;
    return at + key.len;
}

fn readBytes(arena: Allocator, text: []const u8) ![]const u8 {
    const start = bytesStart(text) orelse return error.UnknownFormat;
    const len = std.mem.findScalar(u8, text[start..], '"') orelse return error.UnknownFormat;
    const encoded = text[start..][0..len];
    const decoder = std.base64.standard.Decoder;
    const bytes = try arena.alloc(u8, try decoder.calcSizeForSlice(encoded));
    try decoder.decode(bytes, encoded);
    return bytes;
}

fn leadingInt(comptime T: type, text: []const u8) ?T {
    var len: usize = 0;
    while (len < text.len and (std.ascii.isDigit(text[len]) or (len == 0 and text[0] == '-'))) len += 1;
    return std.fmt.parseInt(T, text[0..len], 10) catch null;
}

fn withoutHash(url: []const u8) []const u8 {
    return url[0 .. std.mem.findScalar(u8, url, '#') orelse url.len];
}

/// How long the first event is, with the blank line after it.
fn eventEnd(text: []const u8) ?usize {
    var at: usize = 0;
    var blank = true;
    while (at < text.len) {
        const rest = text[at..];
        const line_len = std.mem.findAny(u8, rest, "\r\n") orelse return null;
        // Whether a line feed belongs to it can't be known yet.
        if (rest[line_len] == '\r' and line_len + 1 == rest.len) return null;
        const break_len: usize = if (rest[line_len] == '\r' and rest[line_len + 1] == '\n') 2 else 1;
        blank = line_len == 0;
        at += line_len + break_len;
        if (blank) return at;
    }
    return null;
}

const testing = std.testing;

/// Numbers the events in the order that they're declared.
const test_names = names: {
    var names: Names = undefined;
    for (@typeInfo(Names).@"struct".field_names, 0..) |field, i| @field(names, field) = 100 + i;
    break :names names;
};

const Fixture = struct {
    arena: std.heap.ArenaAllocator,
    out: Io.Writer.Allocating,
    bridge: Bridge,
    traffic: Traffic,

    fn init(f: *Fixture) !void {
        f.arena = .init(testing.allocator);
        // Tests end without closing everything, so it all goes at once.
        const gpa = f.arena.allocator();
        f.out = .init(gpa);
        f.bridge = .{ .io = testing.io, .gpa = gpa, .out = &f.out.writer };
        f.traffic = try .init(testing.io, gpa, &f.bridge);
        f.traffic.names = test_names;
    }

    fn log(f: *Fixture, comptime name: Name, id: i64, phase: u8, params: []const u8) !void {
        const gpa = f.arena.allocator();
        const text = try std.fmt.allocPrint(
            gpa,
            "{{\"params\":{s},\"phase\":{d},\"source\":{{\"id\":{d},\"start_time\":\"5\",\"type\":1}},\"time\":\"7\",\"type\":{d}}},",
            .{ params, phase, id, @field(test_names, @tagName(name)) },
        );
        try f.traffic.line(gpa, text);
    }

    fn logBytes(f: *Fixture, comptime name: Name, id: i64, bytes: []const u8) !void {
        const gpa = f.arena.allocator();
        try f.log(name, id, 0, try std.fmt.allocPrint(gpa, "{{\"byte_count\":{d},\"bytes\":\"{b64}\"}}", .{ bytes.len, bytes }));
    }

    fn respond(f: *Fixture, id: i64, url: []const u8, headers: []const u8) !void {
        const gpa = f.arena.allocator();
        try f.log(.URL_REQUEST_START_JOB, id, begin, try std.fmt.allocPrint(gpa, "{{\"method\":\"GET\",\"url\":\"{s}\"}}", .{url}));
        if (headers.len > 0)
            try f.log(.HTTP_TRANSACTION_READ_RESPONSE_HEADERS, id, 0, try std.fmt.allocPrint(gpa, "{{\"headers\":[{s}]}}", .{headers}));
        try f.log(.URL_REQUEST_DELEGATE_RESPONSE_STARTED, id, begin, "{}");
    }

    /// What the extension got since the last time, without the length prefixes.
    fn expect(f: *Fixture, expected: []const []const u8) !void {
        var in: Io.Reader = .fixed(f.out.written());
        for (expected) |text| {
            const len = try in.takeInt(u32, @import("builtin").cpu.arch.endian());
            const whole = try std.fmt.allocPrint(f.arena.allocator(), "{{\"traffic\":{{{s}}}}}", .{text});
            try testing.expectEqualStrings(whole, try in.take(len));
        }
        try testing.expectEqualStrings("", in.buffered());
        f.out.clearRetainingCapacity();
    }
};

test "a claim gets the response it's about, whichever comes first" {
    var f: Fixture = undefined;
    try f.init();
    defer f.arena.deinit();
    try f.traffic.order("{\"traffic\":{\"mode\":{\"recording\":true,\"following\":false}}}");

    // Two answers from one address, which only differ in a header.
    try f.traffic.order(
        \\{"traffic":{"claim":{"id":2,"url":"http://a/x#y","method":"GET","status":200,"headers":[["ETag","2"]],"cached":false}}}
    );
    try f.respond(10, "http://a/x", "\"HTTP/1.1 200 OK\",\"etag: 1\",\"set-cookie: s\"");
    try f.respond(11, "http://a/x", "\"HTTP/1.1 200\",\"etag: 2\"");
    try f.logBytes(.URL_REQUEST_JOB_FILTERED_BYTES_READ, 11, "sec");
    try f.logBytes(.URL_REQUEST_JOB_FILTERED_BYTES_READ, 10, "first");
    try f.logBytes(.URL_REQUEST_JOB_FILTERED_BYTES_READ, 11, "ond");
    try f.expect(&.{});
    try f.log(.REQUEST_ALIVE, 11, end, "{}");
    try f.expect(&.{"\"of\":2,\"began\":4,\"body\":\"second\",\"done\":true"});
    try f.log(.REQUEST_ALIVE, 10, end, "{}");
    try f.traffic.order(
        \\{"traffic":{"claim":{"id":1,"url":"http://a/x","method":"GET","status":200,"headers":[["etag","1"]],"cached":false}}}
    );
    try f.expect(&.{"\"of\":1,\"began\":1,\"body\":\"first\",\"done\":true"});
    try testing.expectEqual(0, f.traffic.unclaimed_len);

    // From the cache, so without headers. An aborted one has no body.
    try f.respond(12, "http://a/x", "");
    try f.logBytes(.URL_REQUEST_JOB_FILTERED_BYTES_READ, 12, "\xff");
    try f.log(.CANCELLED, 12, 0, "{}");
    try f.respond(13, "http://a/x", "");
    try f.logBytes(.URL_REQUEST_JOB_FILTERED_BYTES_READ, 13, "\xff");
    const cached = "\"url\":\"http://a/x\",\"method\":\"GET\",\"status\":200,\"headers\":[[\"etag\",\"1\"]],\"cached\":true}}}";
    try f.traffic.order("{\"traffic\":{\"claim\":{\"id\":3," ++ cached);
    try f.traffic.order("{\"traffic\":{\"claim\":{\"id\":4," ++ cached);
    try f.log(.REQUEST_ALIVE, 12, end, "{\"net_error\":-3}");
    try f.log(.REQUEST_ALIVE, 13, end, "{}");
    try f.expect(&.{ "\"of\":3,\"done\":true", "\"of\":4,\"began\":16,\"body\":\"/w==\",\"base64\":true,\"done\":true" });
    try testing.expectEqual(0, f.traffic.requests.count());
}

test "claims that the log can't answer are settled by a mark" {
    var f: Fixture = undefined;
    try f.init();
    defer f.arena.deinit();
    const claim = "{\"traffic\":{\"claim\":{\"id\":1,\"url\":\"http://a/\",\"method\":\"GET\",\"status\":200,\"headers\":[],\"cached\":false}}}";
    try f.traffic.order(claim);
    try f.traffic.order("{\"traffic\":{\"sync\":2}}");
    const url = try std.fmt.allocPrint(f.arena.allocator(), "http://127.0.0.1:5{s}", .{&f.traffic.push_path});
    try f.respond(1, url, "\"HTTP/1.1 200 OK\"");
    try f.expect(&.{});
    try f.logBytes(.URL_REQUEST_JOB_FILTERED_BYTES_READ, 1, "1\n");
    try f.expect(&.{
        "\"of\":1,\"missing\":\"the browser's log doesn't have the body\",\"done\":true",
        "\"synced\":2,\"line\":4",
    });
    // Without a log, there's an answer right away.
    f.traffic.fail();
    try f.traffic.order("{\"traffic\":{\"sync\":3}}");
    try f.expect(&.{"\"synced\":3,\"line\":4,\"problem\":\"" ++ broken ++ "\""});
}

test "messages of an event stream" {
    var f: Fixture = undefined;
    try f.init();
    defer f.arena.deinit();
    // Nobody's recording, but it has to be known in case someone does.
    try f.respond(1, "http://a/e", "\"HTTP/1.1 200 OK\",\"Content-Type: text/event-stream; charset=utf-8\"");
    try f.logBytes(.URL_REQUEST_JOB_FILTERED_BYTES_READ, 1, "\xef\xbb\xbfdata: one\r\n\r\n: hi\n\ndata: t");
    try f.traffic.order(
        \\{"traffic":{"claim":{"id":1,"url":"http://a/e","method":"GET","status":200,"headers":[],"cached":false,"wanted":true}}}
    );
    try f.expect(&.{"\"of\":1,\"direction\":\"received\",\"event\":\"message\",\"body\":\"one\""});
    try f.traffic.order("{\"traffic\":{\"want\":{\"id\":1,\"on\":false}}}");
    try f.logBytes(.URL_REQUEST_JOB_FILTERED_BYTES_READ, 1, "wo\n\nevent:price\ndata:1\n");
    try f.traffic.order("{\"traffic\":{\"want\":{\"id\":1,\"on\":true}}}");
    try f.logBytes(.URL_REQUEST_JOB_FILTERED_BYTES_READ, 1, "data\nid: 5\n\n");
    try f.expect(&.{"\"of\":1,\"direction\":\"received\",\"event\":\"price\",\"body\":\"1\\n\""});
    try f.log(.REQUEST_ALIVE, 1, end, "{}");
    try f.expect(&.{"\"of\":1,\"done\":true"});
}

fn http2Frame(comptime kind: u8, comptime flags: u8, comptime stream: u8, comptime payload: []const u8) *const [9 + payload.len]u8 {
    return comptime &([_]u8{ 0, 0, payload.len, kind, flags, 0, 0, 0, stream } ++ payload[0..payload.len].*);
}

const socket_claim =
    \\{"traffic":{"claim":{"id":1,"url":"wss://a/s","method":"GET","status":101,"headers":[["Sec-WebSocket-Accept","k="]],"cached":false}}}
;

test "messages of a WebSocket" {
    var f: Fixture = undefined;
    try f.init();
    defer f.arena.deinit();
    const head = "HTTP/1.1 101 Switching\r\nSec-WebSocket-Accept: k=\r\n\r\n";
    try f.logBytes(.SOCKET_BYTES_RECEIVED, 9, "encrypted");
    try f.logBytes(.SSL_SOCKET_BYTES_RECEIVED, 9, head[0..30]);
    try f.logBytes(.SSL_SOCKET_BYTES_RECEIVED, 9, head[30..] ++ "\x81\x02hi\x82");
    try f.respond(1, "wss://a/s", "\"HTTP/1.1 101 Switching\",\"Sec-WebSocket-Accept: k=\"");
    try f.log(.REQUEST_ALIVE, 1, end, "{\"net_error\":-173}");
    try f.traffic.order(socket_claim);
    try f.logBytes(.SOCKET_BYTES_RECEIVED, 9, "encrypted");
    try f.logBytes(.SSL_SOCKET_BYTES_RECEIVED, 9, "\x01\xff");
    try f.logBytes(.SSL_SOCKET_BYTES_SENT, 9, "\x81\x85\x37\xfa\x21\x3d\x7f\x9f\x4d\x51\x58");
    try f.expect(&.{
        "\"of\":1,\"direction\":\"received\",\"body\":\"hi\"",
        "\"of\":1,\"direction\":\"received\",\"body\":\"/w==\",\"base64\":true",
        "\"of\":1,\"direction\":\"sent\",\"body\":\"Hello\"",
    });
    // Rather than making things up
    std.testing.log_level = .err;
    try f.logBytes(.SSL_SOCKET_BYTES_RECEIVED, 9, "\x17\x03\x03");
    try f.expect(&.{"\"of\":1,\"lost\":\"its data makes no sense to zaty\",\"done\":true"});
    try f.log(.SOCKET_ALIVE, 9, end, "{}");
    try f.expect(&.{});
    try testing.expectEqual(0, f.traffic.sockets.count());
    try testing.expectEqual(0, f.traffic.requests.count());

    // One whose connection isn't in the log, such as over HTTP/3
    try f.respond(2, "wss://a/s", "\"HTTP/1.1 200\"");
    try f.traffic.order(
        \\{"traffic":{"claim":{"id":2,"url":"wss://a/s","method":"GET","status":200,"headers":[],"cached":false}}}
    );
    try f.expect(&.{"\"of\":2,\"lost\":\"zaty can't find its data in the browser's log\",\"done\":true"});
    try f.log(.REQUEST_ALIVE, 2, end, "{}");
    try testing.expectEqual(0, f.traffic.requests.count());
}

test "messages of a WebSocket inside HTTP/2" {
    var f: Fixture = undefined;
    try f.init();
    defer f.arena.deinit();
    try f.log(.HTTP2_SESSION_INITIALIZED, 5, 0, "{\"source_dependency\":{\"id\":9,\"type\":10}}");
    try f.logBytes(.SSL_SOCKET_BYTES_SENT, 9, "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n" ++ http2Frame(4, 0, 0, ""));
    try f.logBytes(.SSL_SOCKET_BYTES_RECEIVED, 9, http2Frame(4, 0, 0, "\x00\x03\x00\x00\x00\x64\x00\x08\x00\x00\x00\x01"));
    try f.log(.URL_REQUEST_START_JOB, 1, begin, "{\"method\":\"GET\",\"url\":\"wss://a/s\"}");
    try f.log(.HTTP2_SESSION_SEND_HEADERS, 5, 0, "{\"headers\":[\":method: CONNECT\", \":protocol: websocket\"],\"source_dependency\":{\"id\":1,\"type\":1},\"stream_id\":3}");
    // In the same bytes as the answer, for someone else, and in two parts, one with padding.
    const bytes = http2Frame(1, 4, 3, "\x88") ++ http2Frame(0, 0, 3, "\x81\x04a") ++ http2Frame(0, 0, 5, "\x81\x01x") ++ http2Frame(0, 8, 3, "\x02bcd\x00\x00");
    try f.logBytes(.SSL_SOCKET_BYTES_RECEIVED, 9, bytes[0..25]);
    try f.logBytes(.SSL_SOCKET_BYTES_RECEIVED, 9, bytes[25..]);
    try f.log(.HTTP_TRANSACTION_READ_RESPONSE_HEADERS, 1, 0, "{\"headers\":[\"HTTP/1.1 200\"]}");
    try f.log(.URL_REQUEST_DELEGATE_RESPONSE_STARTED, 1, begin, "{}");
    try f.traffic.order(
        \\{"traffic":{"claim":{"id":1,"url":"wss://a/s","method":"GET","status":200,"headers":[],"cached":false}}}
    );
    try f.expect(&.{"\"of\":1,\"direction\":\"received\",\"body\":\"abcd\""});
    try f.logBytes(.SSL_SOCKET_BYTES_RECEIVED, 9, http2Frame(0, 1, 3, ""));
    try f.expect(&.{"\"of\":1,\"done\":true"});

    // The next one breaks the rules about padding.
    try f.log(.URL_REQUEST_START_JOB, 2, begin, "{\"method\":\"GET\",\"url\":\"wss://a/t\"}");
    try f.log(.HTTP2_SESSION_SEND_HEADERS, 5, 0, "{\"headers\":[\":protocol: websocket\"],\"source_dependency\":{\"id\":2,\"type\":1},\"stream_id\":7}");
    try f.log(.HTTP_TRANSACTION_READ_RESPONSE_HEADERS, 2, 0, "{\"headers\":[\"HTTP/1.1 200\"]}");
    try f.log(.URL_REQUEST_DELEGATE_RESPONSE_STARTED, 2, begin, "{}");
    try f.traffic.order(
        \\{"traffic":{"claim":{"id":2,"url":"wss://a/t","method":"GET","status":200,"headers":[],"cached":false}}}
    );
    try f.logBytes(.SSL_SOCKET_BYTES_RECEIVED, 9, http2Frame(0, 8, 7, "\x09a"));
    try f.expect(&.{"\"of\":2,\"lost\":\"its data makes no sense to zaty\",\"done\":true"});
    try testing.expectEqual(0, f.traffic.sockets.count());

    // One whose server doesn't allow it isn't followed any further.
    try f.log(.HTTP2_SESSION_INITIALIZED, 6, 0, "{\"source_dependency\":{\"id\":10,\"type\":10}}");
    try f.logBytes(.SSL_SOCKET_BYTES_RECEIVED, 10, http2Frame(4, 0, 0, ""));
    try testing.expectEqual(0, f.traffic.sockets.count());
}

test "long bodies go in parts, without breaking characters" {
    var f: Fixture = undefined;
    try f.init();
    defer f.arena.deinit();
    const gpa = f.arena.allocator();
    var text: std.ArrayList(u8) = .empty;
    try text.append(gpa, 'x');
    while (text.items.len < part_len + 3) try text.appendSlice(gpa, "é");
    try f.traffic.tellBody(.{ .of = 1, .done = true }, text.items, true);
    try f.expect(&.{
        try std.fmt.allocPrint(gpa, "\"of\":1,\"body\":\"{s}\",\"more\":true", .{text.items[0 .. part_len - 1]}),
        "\"of\":1,\"body\":\"éé\",\"done\":true",
    });
}

test "the browser's own numbers for its events" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const text = try std.fmt.allocPrint(arena.allocator(), "{{\"constants\":{{\"logEventTypes\":{f},\"other\":{{}}}},", .{std.json.fmt(test_names, .{})});
    try testing.expectEqual(test_names, try readNames(arena.allocator(), text));
    testing.log_level = .err;
    // A browser that calls something else has to be noticed.
    const changed = try std.mem.replaceOwned(u8, arena.allocator(), text, "\"CANCELLED\"", "\"STOPPED\"");
    if (readNames(arena.allocator(), changed)) |_| return error.TestUnexpectedResult else |_| {}
}
