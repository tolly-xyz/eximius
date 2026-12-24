{
  lib,
  stdenv,
  stdenvNoCC,
  bun,
  chromium,
  coreutils,
  makeBinaryWrapper,
  nodejs,
  zig_0_17,
}:

let
  version = (lib.importJSON ./package.json).version;

  # Only builds can use the network whose result is known in advance. After changing
  # dependencies, set outputHash to lib.fakeHash and copy the right one from the error.
  nodeModules = stdenvNoCC.mkDerivation {
    pname = "zaty-node-modules";
    inherit version;
    src = lib.fileset.toSource {
      root = ./.;
      fileset = lib.fileset.unions [
        ./package.json
        ./bun.lockb
      ];
    };
    nativeBuildInputs = [ bun ];
    dontConfigure = true;
    # For every platform, so that they all have the same hash.
    buildPhase = ''
      export HOME=$TMPDIR
      bun install --frozen-lockfile --ignore-scripts --no-progress --cpu='*' --os='*'
    '';
    installPhase = "cp -r node_modules $out";
    dontFixup = true;
    impureEnvVars = lib.fetchers.proxyImpureEnvVars ++ [ "NODE_EXTRA_CA_CERTS" ];
    outputHashMode = "recursive";
    outputHash = "sha256-h77gCfi3A+ivphSCrOsU3njbYkHd4aZzQDJjSBa9+40=";
  };
in
stdenv.mkDerivation {
  pname = "zaty";
  inherit version;

  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./Anelosimus
      ./Zatypota
      ./build.zig
      ./build.zig.zon
      ./package.json
      ./tsconfig.json
      ./wxt.config.ts
    ];
  };

  nativeBuildInputs = [
    bun
    makeBinaryWrapper
    nodejs
    zig_0_17
  ];

  # The extension, which build.zig embeds in the program.
  preBuild = ''
    export HOME=$TMPDIR
    cp -r ${nodeModules} node_modules
    chmod -R u+w node_modules
    patchShebangs node_modules
    # Without CI, WXT's spinner never ends in the zero-width terminal that builds get.
    CI=1 bun run build:extension
  '';

  doCheck = true;
  zigCheckFlags = [ "-Doptimize=Debug" ]; # much quicker to compile

  # Suffixes, so that a browser that's already on the PATH wins.
  postInstall = ''
    mkdir -p $out/share/skills/zaty
    $out/bin/zaty skill > $out/share/skills/zaty/SKILL.md
    wrapProgram $out/bin/zaty --suffix PATH : ${
      lib.makeBinPath [
        chromium
        coreutils
      ]
    }
  '';

  meta = {
    description = "Drives a real Chromium browser from the command line, an AI agent or HTTP";
    homepage = "https://github.com/tolly-xyz/eximius";
    mainProgram = "zaty";
    platforms = lib.platforms.linux;
  };
}
