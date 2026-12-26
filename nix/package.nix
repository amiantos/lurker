# Copyright (c) 2026 Brad Root
# SPDX-License-Identifier: MPL-2.0

{
  lib,
  buildNpmPackage,
  importNpmLock,
  # Use the same Node.js for native addons and runtime.
  nodejs,
  srcOnly,
  makeWrapper,
  python3,
}:

let
  inherit (lib.importJSON ../package.json) version;

  rootJson =
    prefix:
    let
      matches = name: type: type == "regular" && lib.hasPrefix prefix name && lib.hasSuffix ".json" name;
    in
    lib.mapAttrsToList (name: _: ../. + "/${name}") (lib.filterAttrs matches (builtins.readDir ../.));

  sourceFor =
    paths:
    lib.fileset.toSource {
      root = ../.;
      fileset = lib.fileset.unions ([ ../shared ] ++ rootJson "tsconfig" ++ paths);
    };

  meta = {
    homepage = "https://github.com/amiantos/lurker";
    license = lib.licenses.mpl20;
    platforms = [
      "x86_64-linux"
      "aarch64-linux"
      "aarch64-darwin"
    ];
  };

  client = buildNpmPackage {
    pname = "lurker-client";
    inherit version nodejs;
    src = sourceFor [ ../vue_client ];
    # The client imports ../shared.
    sourceRoot = "source/vue_client";
    npmDeps = importNpmLock { npmRoot = ../vue_client; };
    npmConfigHook = importNpmLock.npmConfigHook;
    installPhase = ''
      runHook preInstall
      cp -r dist "$out"
      runHook postInstall
    '';
  };

  server = {
    inherit version nodejs;
    src = sourceFor (
      [
        ../server
        ../tools
      ]
      ++ rootJson "package"
    );
    npmDeps = importNpmLock { npmRoot = ../.; };
    npmConfigHook = importNpmLock.npmConfigHook;
    npmFlags = [ "--ignore-scripts" ];
    dontNpmBuild = true;
    nativeBuildInputs = [ makeWrapper ];

    buildPhase = ''
      runHook preBuild
      node_modules/.bin/tsc --noEmit false --noEmitOnError --rootDir . --outDir dist
      find dist -name '*.test.js' -delete
      runHook postBuild
    '';

    # tsx is a production dependency in a source checkout, so npm prune alone would keep it.
    installPhase = ''
      runHook preInstall
      npm pkg delete dependencies.tsx
      npm pkg set main="$entryPoint" scripts.start="node $entryPoint" scripts.engine="node server/engine.js"
      npm prune --omit=dev --no-save --ignore-scripts
      mkdir -p "$out/lib/$pname" "$out/bin"
      cp -r node_modules package.json dist/server dist/shared "$out/lib/$pname/"
      makeWrapper ${lib.getExe nodejs} "$out/bin/$pname" \
        --chdir "$out/lib/$pname" \
        --add-flags "$entryPoint" \
        --set NODE_ENV production
      runHook postInstall
    '';

    doInstallCheck = true;
    installCheckPhase = ''
      runHook preInstallCheck
      cd "$out/lib/$pname"
      test ! -d node_modules/tsx
      test ! -d node_modules/typescript
      runHook postInstallCheck
    '';
  };
in
{
  lurker = buildNpmPackage (
    server
    // {
      pname = "lurker";
      entryPoint = "server/server.js";
      nativeBuildInputs = server.nativeBuildInputs ++ [ python3 ];

      postPatch = ''
        # The compiled worker needs a .js path until https://github.com/amiantos/lurker/issues/1413.
        substituteInPlace server/services/searchRunner.ts \
          --replace-fail "../searchProcess.ts" "../searchProcess.js"
      '';

      preInstall = ''
        # npm install scripts are disabled, so build the native SQLite addon explicitly.
        npm_config_build_from_source=true npm_config_nodedir=${srcOnly nodejs} npm rebuild better-sqlite3
        # The generated makefiles would retain Python and the Node headers at runtime.
        mv node_modules/better-sqlite3/build "$TMPDIR/sqlite-build"
        install -D "$TMPDIR/sqlite-build/Release/better_sqlite3.node" \
          node_modules/better-sqlite3/build/Release/better_sqlite3.node
        npm pkg set scripts.server="node server/server.js" scripts.recovery-link="node tools/recovery-link.js"
      '';

      postInstall = ''
        cp -r dist/tools "$out/lib/lurker/"
        mkdir -p "$out/lib/lurker/vue_client"
        cp -r ${client} "$out/lib/lurker/vue_client/dist"
        makeWrapper ${lib.getExe nodejs} "$out/bin/lurker-recovery-link" \
          --chdir "$out/lib/lurker" \
          --add-flags "tools/recovery-link.js"
      '';

      # Only a real search exercises the installed worker path and its read-only SQLite connection.
      postInstallCheck = ''
        ${lib.getExe nodejs} -e "require('better-sqlite3'); require('sharp')"
        "$out/bin/lurker-recovery-link" --help
        DATABASE_PATH="$TMPDIR/search-check.db" ${lib.getExe nodejs} <<'JS'
        const assert = require('node:assert/strict');
        (async () => {
          const { runSearchQuery, stopSearchRunner } = await import('./server/services/searchRunner.js');
          try {
            const rows = await runSearchQuery('SELECT ? AS result', ['search worker ready']);
            assert.deepEqual(rows, [{ result: 'search worker ready' }]);
          } finally {
            stopSearchRunner();
          }
        })().catch(err => {
          console.error(err);
          process.exitCode = 1;
        });
        JS
      '';

      passthru.client = client;
      meta = meta // {
        description = "Web IRC client with a built-in soju-compatible bouncer";
        mainProgram = "lurker";
      };
    }
  );

  lurker-engine = buildNpmPackage (
    server
    // {
      pname = "lurker-engine";
      entryPoint = "server/engine.js";
      doCheck = true;
      # The engine and identd tests use loopback sockets.
      __darwinAllowLocalNetworking = true;
      # The root Vitest config also loads the Vue project, which the engine does not depend on.
      checkPhase = ''
        runHook preCheck
        # The topology tests check the engine tag and protocol in both deployment files.
        cp ${../docker-compose.engine.yml} docker-compose.engine.yml
        install -Dm444 ${../.github/workflows/docker-publish.yml} .github/workflows/docker-publish.yml
        cat > vitest.engine.config.ts <<'EOF'
        export default {
          test: { include: ['server/engine/**/*.test.ts', 'server/services/identd.test.ts'] },
        };
        EOF
        node_modules/.bin/vitest run --config vitest.engine.config.ts
        runHook postCheck
      '';
      meta = meta // {
        description = "IRC connection engine for Lurker";
        mainProgram = "lurker-engine";
      };
    }
  );
}
