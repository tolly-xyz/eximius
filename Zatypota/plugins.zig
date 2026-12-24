//! What plugins can do, going by the comments in their files. plugins.md explains
//! how to write them.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const allocPrint = std.fmt.allocPrint;

const validName = @import("profile.zig").validName;

const max_size = 8 * 1024 * 1024;

pub const Arg = struct {
    name: []const u8,
    description: []const u8 = "",
    required: bool = false,
};

/// Which traffic to record, as for `zaty network follow`.
pub const Network = struct {
    match: ?[]const u8 = null,
    types: ?[]const []const u8 = null,
};

pub const Action = struct {
    name: []const u8,
    description: []const u8 = "",
    /// The page it's for. A {name} stands for an argument, and a * at the end for
    /// anything.
    address: ?[]const u8 = null,
    args: []const Arg = &.{},
    network: ?Network = null,

    fn arg(action: Action, name: []const u8) ?Arg {
        for (action.args) |candidate| if (eql(candidate.name, name)) return candidate;
        return null;
    }
};

pub const Plugin = struct {
    name: []const u8,
    actions: []const Action = &.{},
    /// what's wrong with the file or its comments, if something is
    @"error": ?[]const u8 = null,
    source: []const u8,

    pub fn action(plugin: Plugin, name: []const u8) ?Action {
        for (plugin.actions) |candidate| if (eql(candidate.name, name)) return candidate;
        return null;
    }

    pub fn jsonStringify(plugin: Plugin, json: anytype) !void {
        try json.write(.{ .name = plugin.name, .actions = plugin.actions, .@"error" = plugin.@"error" });
    }
};

/// Every plugin in a folder, sorted by name.
pub fn all(io: Io, arena: Allocator, path: []const u8) ![]const Plugin {
    var found: std.ArrayList(Plugin) = .empty;
    var dir = Io.Dir.cwd().openDir(io, path, .{ .iterate = true }) catch |err| switch (err) {
        error.FileNotFound => return &.{},
        else => return err,
    };
    defer dir.close(io);
    var it = dir.iterate();
    while (try it.next(io)) |entry| {
        if (!std.mem.endsWith(u8, entry.name, ".js")) continue;
        const name = try arena.dupe(u8, entry.name[0 .. entry.name.len - 3]);
        if (try read(io, arena, path, name)) |plugin| try found.append(arena, plugin);
    }
    std.mem.sort(Plugin, found.items, {}, struct {
        fn lessThan(_: void, a: Plugin, b: Plugin) bool {
            return std.mem.lessThan(u8, a.name, b.name);
        }
    }.lessThan);
    return found.items;
}

pub fn read(io: Io, arena: Allocator, path: []const u8, name: []const u8) !?Plugin {
    if (!validName(name)) return null;
    const file = try allocPrint(arena, "{s}/{s}.js", .{ path, name });
    const source = Io.Dir.cwd().readFileAlloc(io, file, arena, .limited(max_size)) catch |err| switch (err) {
        error.FileNotFound => return null,
        error.OutOfMemory => |e| return e,
        else => return .{ .name = name, .@"error" = try allocPrint(arena, "couldn't read {s}: {t}", .{ file, err }), .source = "" },
    };
    return try parse(arena, name, source);
}

fn parse(arena: Allocator, name: []const u8, source: []const u8) !Plugin {
    var actions: std.ArrayList(Action) = .empty;
    var lines = std.mem.splitScalar(u8, source, '\n');
    var number: usize = 1;
    while (lines.next()) |line| : (number += 1) {
        if (try parseLine(arena, &actions, line)) |problem| return .{
            .name = name,
            .@"error" = try allocPrint(arena, "{s}.js:{d}: {s}", .{ name, number, problem }),
            .source = source,
        };
    }
    // What's in an address is an argument, even if there's nothing to say about it.
    for (actions.items) |*action| {
        var names: Placeholders = .{ .rest = action.address orelse continue };
        while (names.next()) |place| if (action.arg(place) == null) {
            action.args = try std.mem.concat(arena, Arg, &.{ action.args, &.{.{ .name = place }} });
        };
    }
    return .{ .name = name, .actions = actions.items, .source = source };
}

/// Returns what's wrong with the line, if something is.
fn parseLine(arena: Allocator, actions: *std.ArrayList(Action), line: []const u8) !?[]const u8 {
    const blank = " \t\r";
    const comment = std.mem.trim(u8, line, blank);
    if (!std.mem.startsWith(u8, comment, "//")) return null;
    var words = std.mem.tokenizeAny(u8, comment[2..], blank);
    const Tag = enum { @"@action", @"@arg", @"@network" };
    const tag = std.meta.stringToEnum(Tag, words.next() orelse return null) orelse return null;

    if (tag == .@"@action") {
        const name = words.next() orelse return "@action needs a name";
        if (!validName(name)) return try allocPrint(arena, "an action can't be called {s}; use letters, digits, - and _", .{name});
        for (actions.items) |other| if (eql(other.name, name)) return try allocPrint(arena, "there's another action called {s}", .{name});
        var action: Action = .{ .name = name };
        if (std.mem.find(u8, words.peek() orelse "", "://") != null) {
            const address = words.next().?;
            if (std.mem.findScalar(u8, address[0 .. address.len - 1], '*') != null) return "a * can only be at the end of an address";
            if (std.mem.countScalar(u8, address, '{') != std.mem.countScalar(u8, address, '}')) return "the address has a { without a }";
            var names: Placeholders = .{ .rest = address };
            while (names.next()) |place| if (!validName(place)) return try allocPrint(arena, "{{{s}}} should be the name of an argument", .{place});
            action.address = address;
        }
        action.description = words.rest();
        try actions.append(arena, action);
        return null;
    }

    if (actions.items.len == 0) return try allocPrint(arena, "{t} should be below the @action that it's about", .{tag});
    const action = &actions.items[actions.items.len - 1];
    if (tag == .@"@arg") {
        const word = words.next() orelse return "@arg needs a name";
        const optional = word[0] == '[' and word[word.len - 1] == ']';
        const name = if (optional) word[1 .. word.len - 1] else word;
        if (!validName(name)) return try allocPrint(arena, "an argument can't be called {s}; use letters, digits, - and _", .{name});
        if (action.arg(name) != null) return try allocPrint(arena, "{s} already has a line", .{name});
        action.args = try std.mem.concat(arena, Arg, &.{ action.args, &.{.{ .name = name, .description = words.rest(), .required = !optional }} });
        return null;
    }

    var network: Network = .{};
    while (words.next()) |word| {
        if (std.mem.startsWith(u8, word, "--type")) {
            const list = if (word.len > 7 and word[6] == '=') word[7..] else words.next() orelse return "--type needs a list of types";
            network.types = try split(arena, list);
        } else if (network.match == null) network.match = word else return "@network takes [URL_PART] [--type LIST]";
    }
    action.network = network;
    return null;
}

/// Goes through the names in an address's {}.
const Placeholders = struct {
    rest: []const u8,

    fn next(p: *Placeholders) ?[]const u8 {
        const start = std.mem.findScalar(u8, p.rest, '{') orelse return null;
        const end = std.mem.findScalarPos(u8, p.rest, start, '}') orelse return null;
        defer p.rest = p.rest[end + 1 ..];
        return p.rest[start + 1 .. end];
    }
};

fn inAddress(action: Action, name: []const u8) bool {
    var names: Placeholders = .{ .rest = action.address orelse return false };
    while (names.next()) |place| if (eql(place, name)) return true;
    return false;
}

/// What's wrong with the arguments that someone gave, if something is.
pub fn check(arena: Allocator, plugin: Plugin, action: Action, given: std.json.ObjectMap) !?[]const u8 {
    for (given.keys()) |name| if (action.arg(name) == null) {
        if (action.args.len == 0)
            return try allocPrint(arena, "{s} {s} takes no arguments; {s}.js has no @arg lines for it", .{ plugin.name, action.name, plugin.name });
        const names = try arena.alloc([]const u8, action.args.len);
        for (names, action.args) |*slot, arg| slot.* = arg.name;
        return try allocPrint(arena, "{s} {s} takes {s}, not {s}; see the @arg lines in {s}.js", .{ plugin.name, action.name, try join(arena, names), name, plugin.name });
    };
    for (action.args) |arg| {
        const value = given.get(arg.name) orelse .null;
        if (value == .null) {
            if (arg.required) return try allocPrint(arena, "{s} {s} needs {s}{s}{s}", .{ plugin.name, action.name, arg.name, if (arg.description.len > 0) ": " else "", arg.description });
        } else if (inAddress(action, arg.name)) switch (value) {
            // Otherwise, a variable that a script forgot to set would open some other page.
            .string => |text| if (text.len == 0) return try allocPrint(arena, "{s} is empty", .{arg.name}),
            .integer, .float, .number_string => {},
            else => return try allocPrint(arena, "{s} should be text or a number", .{arg.name}),
        };
    }
    return null;
}

/// Says that there's no such plugin, and which ones there are.
pub fn noPlugin(arena: Allocator, path: []const u8, plugins: []const Plugin, name: []const u8) ![]const u8 {
    if (plugins.len == 0) return allocPrint(arena, "there are no plugins in {s}", .{path});
    const names = try arena.alloc([]const u8, plugins.len);
    for (names, plugins) |*slot, plugin| slot.* = plugin.name;
    return allocPrint(arena, "there's no plugin called {s}, only {s}", .{ name, try join(arena, names) });
}

/// Says that a plugin has no such action, and which ones it has.
pub fn noAction(arena: Allocator, plugin: Plugin, name: []const u8) ![]const u8 {
    if (plugin.actions.len == 0) return allocPrint(arena, "{s}.js has no @action lines", .{plugin.name});
    const names = try arena.alloc([]const u8, plugin.actions.len);
    for (names, plugin.actions) |*slot, action| slot.* = action.name;
    return allocPrint(arena, "{s} has no action called {s}, only {s}", .{ plugin.name, name, try join(arena, names) });
}

/// One line for each thing that plugins can do.
pub fn writeAll(out: *Io.Writer, plugins: []const Plugin) !void {
    var width: usize = 0;
    for (plugins) |plugin| for (plugin.actions) |action| {
        width = @max(width, plugin.name.len + 1 + action.name.len);
    };
    for (plugins) |plugin| {
        if (plugin.@"error") |problem| try out.print("{s}   (broken: {s})\n", .{ plugin.name, problem });
        for (plugin.actions) |action| {
            try out.print("{s} {s}", .{ plugin.name, action.name });
            if (action.description.len > 0) {
                try out.splatByteAll(' ', width + 3 - (plugin.name.len + 1 + action.name.len));
                try out.writeAll(action.description);
            }
            try out.writeByte('\n');
        }
    }
}

/// Everything about what one plugin can do.
pub fn write(out: *Io.Writer, plugin: Plugin) !void {
    for (plugin.actions) |action| {
        try out.print("zaty run {s} {s}", .{ plugin.name, action.name });
        var width: usize = 0;
        for (action.args) |arg| {
            if (arg.required) try out.print(" {s}=…", .{arg.name}) else try out.print(" [{s}=…]", .{arg.name});
            width = @max(width, arg.name.len);
        }
        try out.writeByte('\n');
        if (action.description.len > 0) try out.print("    {s}\n", .{action.description});
        for (action.args) |arg| if (arg.description.len > 0) {
            try out.print("    {s}", .{arg.name});
            try out.splatByteAll(' ', width + 2 - arg.name.len);
            try out.print("{s}\n", .{arg.description});
        };
        try writePlace(out, action);
        try out.writeByte('\n');
    }
    try out.writeAll("With --tab TAB, they run in that tab instead.\n");
}

fn writePlace(out: *Io.Writer, action: Action) !void {
    const address = action.address orelse return out.writeAll("    Runs in the current tab.\n");
    if (std.mem.endsWith(u8, address, "*")) return out.print("    Runs in the current tab, which has to be at {s}\n", .{address});
    try out.print("    Opens {s} in a tab of its own", .{address});
    var separator: []const u8 = ". Without ";
    for (action.args) |arg| if (!arg.required and inAddress(action, arg.name)) {
        try out.print("{s}{s}", .{ separator, arg.name });
        separator = " or ";
    };
    if (separator.len == 4) try out.writeAll(", runs\n    in the current tab, which has to be there already");
    try out.writeAll(".\n");
}

pub fn split(arena: Allocator, list: []const u8) ![]const []const u8 {
    var parts: std.ArrayList([]const u8) = .empty;
    var it = std.mem.splitScalar(u8, list, ',');
    while (it.next()) |part| try parts.append(arena, part);
    return parts.items;
}

fn join(arena: Allocator, names: []const []const u8) ![]const u8 {
    if (names.len == 1) return names[0];
    const most = try std.mem.join(arena, ", ", names[0 .. names.len - 1]);
    return allocPrint(arena, "{s} and {s}", .{ most, names[names.len - 1] });
}

fn eql(a: []const u8, b: []const u8) bool {
    return std.mem.eql(u8, a, b);
}

const testing = std.testing;

test parse {
    var arena_state: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    const plugin = try parse(arena, "chat",
        \\// @ts-check
        \\// Chats. An address like https://x.example isn't an @action here.
        \\
        \\// @action send https://chat.example.com/{room}?as={me}  Writes a message
        \\// @arg text What to say
        \\  //@arg  [me]   Who says it
        \\zaty.actions.send = async ({ text }) => {};
        \\// @action links Lists the page's links
        \\// @action watch https://chat.example.com/*
        \\// @network /socket --type websocket,fetch
    );
    try testing.expectEqual(null, plugin.@"error");
    try testing.expectEqual(3, plugin.actions.len);
    const send = plugin.action("send").?;
    try testing.expectEqualStrings("https://chat.example.com/{room}?as={me}", send.address.?);
    try testing.expectEqualStrings("Writes a message", send.description);
    try testing.expectEqualDeep(&[_]Arg{
        .{ .name = "text", .description = "What to say", .required = true },
        .{ .name = "me", .description = "Who says it" },
        .{ .name = "room" },
    }, send.args);
    try testing.expectEqual(null, send.network);
    const links = plugin.action("links").?;
    try testing.expectEqual(null, links.address);
    try testing.expectEqualStrings("Lists the page's links", links.description);
    const network = plugin.action("watch").?.network.?;
    try testing.expectEqualStrings("/socket", network.match.?);
    try testing.expectEqualDeep(&[_][]const u8{ "websocket", "fetch" }, network.types.?);
    try testing.expectEqual(null, plugin.action("nope"));
}

test "mistakes in the comments say where they are" {
    var arena_state: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const cases = [_][2][]const u8{
        .{ "// @arg text", "a.js:1: @arg should be below the @action that it's about" },
        .{ "\n// @action", "a.js:2: @action needs a name" },
        .{ "// @action a.b", "a.js:1: an action can't be called a.b; use letters, digits, - and _" },
        .{ "// @action a\r\n// @action a\r\n", "a.js:2: there's another action called a" },
        .{ "// @action a https://*.example.com/", "a.js:1: a * can only be at the end of an address" },
        .{ "// @action a https://example.com/{a b}", "a.js:1: the address has a { without a }" },
        .{ "// @action a https://example.com/{a.b}", "a.js:1: {a.b} should be the name of an argument" },
        .{ "// @action a\n// @arg [b=1] x", "a.js:2: an argument can't be called b=1; use letters, digits, - and _" },
        .{ "// @action a\n// @arg b\n// @arg [b]", "a.js:3: b already has a line" },
        .{ "// @action a\n// @network a b", "a.js:2: @network takes [URL_PART] [--type LIST]" },
    };
    for (cases) |case| {
        const plugin = try parse(arena, "a", case[0]);
        try testing.expectEqualStrings(case[1], plugin.@"error" orelse "nothing");
    }
}

test check {
    var arena_state: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const plugin = try parse(arena, "chat",
        \\// @action send https://chat.example.com/{room}
        \\// @arg text What to say
        \\// @action top
    );
    const cases = [_]struct { []const u8, []const u8, ?[]const u8 }{
        .{ "send", "{\"text\":\"hi\"}", null },
        .{ "send", "{\"text\":\"\",\"room\":7}", null },
        .{ "send", "{\"txt\":\"hi\"}", "chat send takes text and room, not txt; see the @arg lines in chat.js" },
        .{ "send", "{\"room\":7}", "chat send needs text: What to say" },
        .{ "send", "{\"text\":null}", "chat send needs text: What to say" },
        .{ "send", "{\"text\":\"hi\",\"room\":\"\"}", "room is empty" },
        .{ "send", "{\"text\":\"hi\",\"room\":[1]}", "room should be text or a number" },
        .{ "top", "{\"text\":\"hi\"}", "chat top takes no arguments; chat.js has no @arg lines for it" },
    };
    for (cases) |case| {
        const given = try std.json.parseFromSliceLeaky(std.json.Value, arena, case[1], .{});
        const problem = try check(arena, plugin, plugin.action(case[0]).?, given.object);
        if (case[2]) |expected| try testing.expectEqualStrings(expected, problem orelse "nothing") else try testing.expectEqual(null, problem);
    }
}

test write {
    var arena_state: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const plugin = try parse(arena, "chat",
        \\// @action send https://chat.example.com/{room}  Writes a message.
        \\// @arg text What to say
        \\// @arg [room] Its number
        \\// @action list https://chat.example.com/
        \\// @action watch https://chat.example.com/*
        \\// @action links
    );
    var out: Io.Writer.Allocating = .init(arena);
    try writeAll(&out.writer, &.{ plugin, try parse(arena, "a", "// @arg b") });
    try testing.expectEqualStrings(
        \\chat send    Writes a message.
        \\chat list
        \\chat watch
        \\chat links
        \\a   (broken: a.js:1: @arg should be below the @action that it's about)
        \\
    , out.written());
    out.clearRetainingCapacity();
    try write(&out.writer, plugin);
    try testing.expectEqualStrings(
        \\zaty run chat send text=… [room=…]
        \\    Writes a message.
        \\    text  What to say
        \\    room  Its number
        \\    Opens https://chat.example.com/{room} in a tab of its own. Without room, runs
        \\    in the current tab, which has to be there already.
        \\
        \\zaty run chat list
        \\    Opens https://chat.example.com/ in a tab of its own.
        \\
        \\zaty run chat watch
        \\    Runs in the current tab, which has to be at https://chat.example.com/*
        \\
        \\zaty run chat links
        \\    Runs in the current tab.
        \\
        \\With --tab TAB, they run in that tab instead.
        \\
    , out.written());
}
