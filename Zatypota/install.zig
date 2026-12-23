//! Registers zatypota with a browser by writing a native messaging manifest.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;

pub const host_name = "xyz.tolly.zatypota";
/// Fixed by the `key` in wxt.config.ts.
pub const extension_id = "jfofdaeaolmfpagaomacojjnahhcbnmd";

pub fn install(
    io: Io,
    arena: Allocator,
    env: *const std.process.Environ.Map,
    user_data_dir: ?[]const u8,
    out: *Io.Writer,
) !void {
    const manifest = try std.json.Stringify.valueAlloc(arena, .{
        .name = host_name,
        .description = "Drives this browser over HTTP",
        .path = try std.process.executablePathAlloc(io, arena),
        .type = "stdio",
        .allowed_origins = &[_][]const u8{"chrome-extension://" ++ extension_id ++ "/"},
    }, .{ .whitespace = .indent_2 });

    if (user_data_dir) |dir| return write(io, arena, dir, manifest, out);

    const home = env.get("HOME") orelse return error.NoHomeDirectory;
    const candidates: []const []const u8 = if (@import("builtin").os.tag == .macos) &.{
        "Library/Application Support/Google/Chrome",
        "Library/Application Support/Chromium",
        "Library/Application Support/Google/ChromeForTesting",
        "Library/Application Support/BraveSoftware/Brave-Browser",
    } else &.{
        ".config/google-chrome",
        ".config/chromium",
        ".config/google-chrome-for-testing",
        ".config/BraveSoftware/Brave-Browser",
    };
    var found = false;
    for (candidates) |candidate| {
        const dir = try std.fs.path.join(arena, &.{ home, candidate });
        Io.Dir.cwd().access(io, dir, .{}) catch continue;
        try write(io, arena, dir, manifest, out);
        found = true;
    }
    if (!found) return error.NoBrowserFound;
}

fn write(io: Io, arena: Allocator, user_data_dir: []const u8, manifest: []const u8, out: *Io.Writer) !void {
    const dir = try std.fs.path.join(arena, &.{ user_data_dir, "NativeMessagingHosts" });
    try Io.Dir.cwd().createDirPath(io, dir);
    // Chrome looks the host up by filename, so this has to match the name inside.
    const path = try std.fs.path.join(arena, &.{ dir, host_name ++ ".json" });
    try Io.Dir.cwd().writeFile(io, .{ .sub_path = path, .data = manifest });
    try out.print("wrote {s}\n", .{path});
}
