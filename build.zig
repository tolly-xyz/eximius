const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});

    const options = b.addOptions();
    options.addOption([]const u8, "version", @import("build.zig.zon").version);

    // shared by both binaries: where the token lives and which port to use
    const config = b.createModule(.{
        .root_source_file = b.path("Zatypota/config.zig"),
        .target = target,
        .optimize = optimize,
    });

    const test_step = b.step("test", "Run unit tests");
    const check_step = b.step("check", "Check that everything compiles");
    test_step.dependOn(&b.addRunArtifact(b.addTest(.{ .root_module = config })).step);

    for ([_]struct { []const u8, []const u8 }{
        .{ "zatypota", "Zatypota/main.zig" },
        .{ "xeet", "Xeet/main.zig" },
    }) |entry| {
        const name, const root = entry;
        const module = b.createModule(.{
            .root_source_file = b.path(root),
            .target = target,
            .optimize = optimize,
            .imports = &.{.{ .name = "config", .module = config }},
        });
        module.addOptions("build_options", options);

        const exe = b.addExecutable(.{ .name = name, .root_module = module });
        b.installArtifact(exe);
        check_step.dependOn(&exe.step);
        test_step.dependOn(&b.addRunArtifact(b.addTest(.{ .root_module = module })).step);
    }
}
