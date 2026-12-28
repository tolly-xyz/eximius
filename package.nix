{
  lib,
  rustPlatform,
  importNpmLock,
  chromium,
  coreutils,
  makeBinaryWrapper,
  nodejs,
}:
rustPlatform.buildRustPackage {
  pname = "zaty";
  version = (lib.importJSON ./package.json).version;
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./Anelosimus
      ./crates
      ./docs
      ./xtask
      ./Cargo.lock
      ./Cargo.toml
      ./package.json
      ./package-lock.json
      ./tsconfig.json
      ./wxt.config.ts
    ];
  };

  cargoLock.lockFile = ./Cargo.lock;
  npmDeps = importNpmLock { npmRoot = ./.; };
  nativeBuildInputs = [
    importNpmLock.npmConfigHook
    nodejs
    makeBinaryWrapper
  ];
  preBuild = ''
    export HOME=$TMPDIR
    CI=1 npm run build:extension
  '';
  cargoBuildFlags = [ "-p" "zatypota-cli" "-p" "zatypota-server" ];
  cargoTestFlags = [ "--workspace" ];

  postInstall = ''
    test -x $out/bin/zaty-server
    mkdir -p $out/share/skills/zaty
    $out/bin/zaty skill > $out/share/skills/zaty/SKILL.md
    wrapProgram $out/bin/zaty --suffix PATH : ${lib.makeBinPath [ chromium coreutils ]}
  '';

  meta = {
    description = "Drive a real Chromium or Chrome browser from the command line, MCP, or HTTP";
    homepage = "https://github.com/tolly-xyz/zatypota";
    license = lib.licenses.mit;
    mainProgram = "zaty";
    platforms = lib.platforms.linux;
  };
}
