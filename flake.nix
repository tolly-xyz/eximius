{
  description = "Drive a real Chromium browser from the command line, an AI agent or HTTP";

  inputs.nixpkgs.url = "https://channels.nixos.org/nixos-unstable/nixexprs.tar.xz";

  outputs =
    { self, nixpkgs }:
    let
      inherit (nixpkgs) lib;
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forEachSystem = f: lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forEachSystem (pkgs: rec {
        zaty = pkgs.callPackage ./package.nix { };
        default = zaty;
      });

      devShells = forEachSystem (pkgs: {
        default = pkgs.mkShellNoCC {
          packages = [
            pkgs.zig_0_17
            pkgs.bun
            pkgs.nodejs
            pkgs.chromium
          ];
        };
      });
    };
}
