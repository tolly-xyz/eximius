const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});

    const options = b.addOptions();
    options.addOption([]const u8, "version", @import("build.zig.zon").version);

    const module = b.createModule(.{
        .root_source_file = b.path("Zatypota/main.zig"),
        .target = target,
        .optimize = optimize,
    });
    module.addOptions("build_options", options);
    // `bun run build` makes this from the extension.
    module.addAnonymousImport("extension.tar", .{ .root_source_file = b.path(".output/extension.tar") });

    const exe = b.addExecutable(.{ .name = "zaty", .root_module = module });
    b.installArtifact(exe);

    const check_step = b.step("check", "Check that everything compiles");
    check_step.dependOn(&exe.step);

    const test_step = b.step("test", "Run unit tests");
    test_step.dependOn(&b.addRunArtifact(b.addTest(.{ .root_module = module })).step);
}
