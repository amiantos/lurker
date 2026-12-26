# Copyright (c) 2026 Brad Root
# SPDX-License-Identifier: MPL-2.0

{
  config,
  lib,
  pkgs,
  ...
}:

let
  inherit (lib)
    mkEnableOption
    mkIf
    mkOption
    optional
    optionalAttrs
    types
    ;
  cfg = config.services.lurker;
  engine = config.services.lurker-engine;
  packages = pkgs.callPackage ./package.nix { };

  runtimePath = types.pathWith {
    absolute = true;
    inStore = false;
  };
  portType = types.ints.between 1 65535;
  urlPattern = scheme: "${scheme}://([[][a-fA-F0-9:.]+[]]|[a-zA-Z0-9.-]+)(:[1-9][0-9]{0,4})?/?";
  urlType =
    scheme:
    types.addCheck (types.strMatching (urlPattern scheme)) (
      url:
      let
        port = builtins.elemAt (builtins.match (urlPattern scheme) url) 1;
      in
      port == null || lib.toInt (lib.removePrefix ":" port) <= 65535
    );
  publicUrl = lib.removeSuffix "/" cfg.publicUrl;
  publicHost = builtins.head (builtins.match (urlPattern "https?") publicUrl);
  bouncerTLS =
    cfg.bouncer.enable && cfg.bouncer.tlsCertFile != null && cfg.bouncer.tlsKeyFile != null;

  hostPort = host: port: (if lib.hasInfix ":" host then "[${host}]" else host) + ":${toString port}";
  engineListen = hostPort engine.host engine.port;
  engineAddress = hostPort (
    if engine.host == "0.0.0.0" then
      "127.0.0.1"
    else if engine.host == "::" then
      "::1"
    else
      engine.host
  ) engine.port;

  # A local engine can run alongside an app that uses a remote one.
  # Only pass the local engine's secret to an app that connects to it.
  localEngine =
    engine.enable
    && cfg.engine.url != null
    && lib.removeSuffix "/" cfg.engine.url == "tcp://${engineAddress}";
  authUnit = optional engine.generateSecret "lurker-engine-auth.service";
  engineEnvironmentFile =
    if engine.generateSecret then "/var/lib/lurker-engine-auth/environment" else engine.environmentFile;

  identdOptions = {
    enable = mkEnableOption "the built-in ident server";
    address = mkOption {
      type = types.nonEmptyStr;
      default = "127.0.0.1";
      description = "Address for the ident listener.";
    };
    port = mkOption {
      type = portType;
      default = 10114;
      description = "TCP port for the ident listener.";
    };
    proxyProtocol = mkEnableOption "PROXY protocol v1 from a trusted local ident proxy";
  };
  identdEnvironment = identd: {
    LURKER_IDENTD_ENABLED = lib.boolToString identd.enable;
    LURKER_IDENTD_BIND = identd.address;
    LURKER_IDENTD_PORT = toString identd.port;
    LURKER_IDENTD_PROXY_PROTOCOL = lib.boolToString identd.proxyProtocol;
  };

  sandbox = {
    NoNewPrivileges = true;
    PrivateIPC = true;
    PrivateTmp = true;
    PrivateDevices = true;
    ProtectSystem = "strict";
    ProtectHome = true;
    ProtectHostname = true;
    ProtectClock = true;
    ProtectKernelTunables = true;
    ProtectKernelModules = true;
    ProtectKernelLogs = true;
    ProtectControlGroups = true;
    CapabilityBoundingSet = [ "" ];
    RestrictAddressFamilies = [
      "AF_INET"
      "AF_INET6"
      "AF_UNIX"
      "AF_NETLINK"
    ];
    RestrictNamespaces = true;
    RestrictSUIDSGID = true;
    RestrictRealtime = true;
    LockPersonality = true;
    SystemCallArchitectures = "native";
    SystemCallFilter = [
      "@system-service"
      "~@privileged"
    ];
    SystemCallErrorNumber = "EPERM";
    ProtectProc = "invisible";
    UMask = "0077";
  };
  bindPorts =
    ports:
    optionalAttrs (lib.any (port: port < 1024) ports) {
      CapabilityBoundingSet = [ "CAP_NET_BIND_SERVICE" ];
      AmbientCapabilities = [ "CAP_NET_BIND_SERVICE" ];
    };

  # The engine only holds IRC connections. Keep the app's database and uploads
  # outside its root, and mount the store and resolver files read-only.
  companionRoot = pkgs.runCommand "lurker-companion-root" { } ''
    mkdir -p $out/{dev,etc,home,nix/store,proc,root,run,sys,tmp,var/tmp}
    touch $out/etc/{hosts,nsswitch.conf,resolv.conf}
  '';
  nsswitch = pkgs.writeText "lurker-nsswitch.conf" ''
    hosts: files dns
  '';
  companionSandbox = sandbox // {
    RootDirectory = companionRoot;
    MountAPIVFS = true;
    ProcSubset = "pid";
    KeyringMode = "private";
    RemoveIPC = true;
    BindReadOnlyPaths = [
      "/nix/store"
      "${nsswitch}:/etc/nsswitch.conf"
      "/etc/hosts"
      "/etc/resolv.conf"
    ];
    PrivateTmp = false;
    TemporaryFileSystem = [
      "/tmp:rw,nosuid,nodev,mode=1777,size=256M"
      "/var/tmp:rw,nosuid,nodev,mode=1777,size=16M"
    ];
    RestrictAddressFamilies = [
      "AF_INET"
      "AF_INET6"
    ];
    MemoryMax = "512M";
    MemorySwapMax = 0;
    TasksMax = 128;
  };
in
{
  options.services.lurker = {
    enable = mkEnableOption "Lurker, a self-hosted IRC client";
    package = mkOption {
      type = types.package;
      default = packages.lurker;
      defaultText = lib.literalExpression "(pkgs.callPackage ./package.nix { }).lurker";
      description = "The Lurker server package.";
    };
    host = mkOption {
      type = types.nonEmptyStr;
      default = "127.0.0.1";
      description = "Listen address for the web client and API.";
    };
    port = mkOption {
      type = portType;
      default = 8010;
      description = "Listen port for the web client and API.";
    };
    publicUrl = mkOption {
      type = urlType "https?";
      default = "http://localhost:${toString cfg.port}";
      defaultText = lib.literalExpression ''"http://localhost:''${toString config.services.lurker.port}"'';
      example = "https://irc.example.org";
      description = "Browser-facing origin used for public links and WebAuthn.";
    };
    vapidSubject = mkOption {
      type = types.nullOr types.str;
      default = null;
      description = "Web Push contact URL or mailto address. Null lets Lurker derive it from the origin.";
    };
    trustProxy = mkEnableOption "trust in the X-Forwarded-For header from a reverse proxy";
    cookieSecure = mkOption {
      type = types.bool;
      default = lib.hasPrefix "https://" publicUrl;
      defaultText = lib.literalExpression ''lib.hasPrefix "https://" config.services.lurker.publicUrl'';
      description = "Whether to restrict session cookies to HTTPS.";
    };
    maxUploadMB = mkOption {
      type = types.nullOr types.ints.positive;
      default = null;
      description = "Request body limit imposed by a proxy, in decimal megabytes.";
    };

    bouncer = {
      enable = mkEnableOption "the IRC bouncer";
      port = mkOption {
        type = portType;
        default = 6697;
        description = "TCP port for the IRC bouncer.";
      };
      publicUrl = mkOption {
        type = types.nullOr (urlType "ircs?");
        default = null;
        example = "ircs://irc.example.org";
        description = "Bouncer address advertised to clients.";
      };
      tlsCertFile = mkOption {
        type = types.nullOr runtimePath;
        default = null;
        description = "PEM certificate chain. Restart Lurker after renewing it.";
      };
      tlsKeyFile = mkOption {
        type = types.nullOr runtimePath;
        default = null;
        description = "PEM private key for the bouncer certificate.";
      };
      openFirewall = mkEnableOption "opening the bouncer port in the firewall";
    };

    identd = identdOptions;
    previews = {
      url = mkOption {
        type = types.nullOr (urlType "https?");
        default = null;
        example = "http://127.0.0.1:8030";
        description = "Origin of the separate lurker-previews service.";
      };
      cacheDir = mkOption {
        type = types.nullOr runtimePath;
        default = null;
        example = "/var/lib/lurker/preview-cache";
        description = "Enable the local preview cache in a writable state or cache directory.";
      };
      cacheMaxBytes = mkOption {
        type = types.ints.positive;
        default = 2 * 1024 * 1024 * 1024;
        description = "Maximum size of the local preview cache, in bytes.";
      };
    };
    engine.url = mkOption {
      type = types.nullOr (urlType "tcp");
      default = if engine.enable then "tcp://${engineAddress}" else null;
      defaultText = lib.literalMD "The local engine address if enabled, otherwise `null`.";
      description = "IRC engine URL. Supply LURKER_ENGINE_SECRET in environmentFile for a remote engine.";
    };
    environment = mkOption {
      type = types.attrsOf types.str;
      default = { };
      description = "Additional non-secret environment variables for Lurker.";
    };
    environmentFile = mkOption {
      type = types.nullOr runtimePath;
      default = null;
      description = "Runtime environment file for sensitive Lurker settings.";
    };
  };

  options.services.lurker-engine = {
    enable = mkEnableOption "the separate IRC connection engine";
    package = mkOption {
      type = types.package;
      default = packages.lurker-engine;
      defaultText = lib.literalExpression "(pkgs.callPackage ./package.nix { }).lurker-engine";
      description = ''
        The default engine package tracks this module's Lurker revision and the host's Nixpkgs.
        To keep it fixed across `nix flake update`, select `lurker-engine` from a separate
        flake input pinned to a full commit SHA. Let that input use its own locked Nixpkgs.
        Switching configurations leaves the engine running to preserve IRC connections.
        A new package takes effect on the next engine restart.
      '';
    };
    host = mkOption {
      type = types.strMatching "[a-zA-Z0-9._:-]+";
      default = "127.0.0.1";
      description = "Listen address for the engine. Keep it on a trusted network.";
    };
    port = mkOption {
      type = portType;
      default = 8016;
      description = "Listen port for the engine.";
    };
    environmentFile = mkOption {
      type = types.nullOr runtimePath;
      default = null;
      description = "File containing LURKER_ENGINE_SECRET, shared with the app when it uses this engine.";
    };
    generateSecret = mkOption {
      type = types.bool;
      default = engine.environmentFile == null;
      defaultText = lib.literalExpression "config.services.lurker-engine.environmentFile == null";
      description = "Generate and persist the engine secret on first start.";
    };
    identd = identdOptions;
  };

  config = lib.mkMerge [
    (mkIf cfg.enable {
      assertions = [
        {
          assertion =
            !cfg.bouncer.enable || (cfg.bouncer.tlsCertFile == null) == (cfg.bouncer.tlsKeyFile == null);
          message = "Set both services.lurker.bouncer.tlsCertFile and tlsKeyFile, or neither.";
        }
      ];
      networking.firewall.allowedTCPPorts = optional (
        cfg.bouncer.enable && cfg.bouncer.openFirewall
      ) cfg.bouncer.port;

      systemd.services.lurker = {
        wantedBy = [ "multi-user.target" ];
        wants = [ "network-online.target" ] ++ optional localEngine "lurker-engine.service";
        after = [ "network-online.target" ] ++ optional localEngine "lurker-engine.service";
        environment =
          cfg.environment
          // identdEnvironment cfg.identd
          // {
            NODE_EXTRA_CA_CERTS = "${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt";
            NODE_COMPILE_CACHE = "/var/cache/lurker/node";
            HOST = cfg.host;
            PORT = toString cfg.port;
            DATABASE_PATH = "/var/lib/lurker/lurker.db";
            PUBLIC_BASE_URL = publicUrl;
            COOKIE_SECURE = lib.boolToString cfg.cookieSecure;
            LURKER_TRUST_PROXY = lib.boolToString cfg.trustProxy;
            WEBAUTHN_RP_ID = lib.removePrefix "[" (lib.removeSuffix "]" publicHost);
            WEBAUTHN_ORIGIN = publicUrl;
            LURKER_BOUNCER_ENABLED = lib.boolToString cfg.bouncer.enable;
            LURKER_BOUNCER_PORT = toString cfg.bouncer.port;
          }
          // optionalAttrs (cfg.vapidSubject != null) { VAPID_SUBJECT = cfg.vapidSubject; }
          // optionalAttrs (cfg.maxUploadMB != null) { LURKER_MAX_UPLOAD_MB = toString cfg.maxUploadMB; }
          // optionalAttrs bouncerTLS {
            LURKER_BOUNCER_TLS_CERT = "%d/bouncer-cert";
            LURKER_BOUNCER_TLS_KEY = "%d/bouncer-key";
          }
          // optionalAttrs (cfg.bouncer.publicUrl != null) {
            LURKER_BOUNCER_PUBLIC_URL = cfg.bouncer.publicUrl;
          }
          // optionalAttrs (cfg.previews.url != null) { LURKER_PREVIEWS_URL = cfg.previews.url; }
          // optionalAttrs (cfg.previews.cacheDir != null) {
            LURKER_PREVIEW_CACHE_MODE = "local";
            LURKER_PREVIEW_CACHE_DIR = cfg.previews.cacheDir;
            LURKER_PREVIEW_CACHE_MAX_BYTES = toString cfg.previews.cacheMaxBytes;
          }
          // optionalAttrs (cfg.engine.url != null) { LURKER_ENGINE_URL = cfg.engine.url; };
        serviceConfig =
          sandbox
          // bindPorts (
            [ cfg.port ]
            ++ optional cfg.bouncer.enable cfg.bouncer.port
            ++ optional cfg.identd.enable cfg.identd.port
          )
          // {
            ExecStart = lib.getExe cfg.package;
            DynamicUser = true;
            StateDirectory = "lurker";
            StateDirectoryMode = "0700";
            CacheDirectory = "lurker";
            CacheDirectoryMode = "0700";
            EnvironmentFile =
              optional (cfg.environmentFile != null) cfg.environmentFile
              ++ optional localEngine engineEnvironmentFile;
            # systemd copies the key into %d at startup so the dynamic user
            # needs no access to the original certificate directory.
            LoadCredential = lib.optionals bouncerTLS [
              "bouncer-cert:${cfg.bouncer.tlsCertFile}"
              "bouncer-key:${cfg.bouncer.tlsKeyFile}"
            ];
            Restart = "on-failure";
          };
      };
    })

    (mkIf engine.enable {
      assertions = [
        {
          assertion = engine.generateSecret == (engine.environmentFile == null);
          message = "Choose either services.lurker-engine.generateSecret or services.lurker-engine.environmentFile.";
        }
      ];
      # Generate the secret outside the Nix store. Keep it across app restarts
      # so the app can authenticate to the running engine again.
      systemd.services.lurker-engine-auth = mkIf engine.generateSecret {
        description = "Initialise the shared Lurker engine secret";
        # Stopping this required unit on a nixpkgs update would also stop the engine.
        restartIfChanged = false;
        serviceConfig = sandbox // {
          Type = "oneshot";
          RemainAfterExit = true;
          StateDirectory = "lurker-engine-auth";
          StateDirectoryMode = "0700";
          PrivateNetwork = true;
          RestrictAddressFamilies = [ "AF_UNIX" ];
        };
        script = ''
          if [ ! -s "${engineEnvironmentFile}" ]; then
            key=$(${pkgs.openssl}/bin/openssl rand -hex 32)
            printf 'LURKER_ENGINE_SECRET=%s\n' "$key" > "${engineEnvironmentFile}.tmp"
            ${pkgs.coreutils}/bin/mv "${engineEnvironmentFile}.tmp" "${engineEnvironmentFile}"
          fi
        '';
      };

      systemd.services.lurker-engine = {
        description = "Lurker IRC connection engine";
        wantedBy = [ "multi-user.target" ];
        wants = [ "network-online.target" ];
        requires = authUnit;
        after = [ "network-online.target" ] ++ authUnit;
        # An engine restart disconnects every IRC session it holds.
        restartIfChanged = false;
        environment = identdEnvironment engine.identd // {
          NODE_EXTRA_CA_CERTS = "${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt";
          LURKER_ENGINE_LISTEN = engineListen;
        };
        serviceConfig =
          companionSandbox
          // bindPorts ([ engine.port ] ++ optional engine.identd.enable engine.identd.port)
          // {
            ExecStart = lib.getExe engine.package;
            ExecStartPost = "${lib.getExe pkgs.curl} --fail --silent --show-error --retry 30 --retry-all-errors --retry-delay 1 --retry-max-time 30 --connect-timeout 1 --max-time 2 http://${engineAddress}/healthz";
            EnvironmentFile = engineEnvironmentFile;
            DynamicUser = true;
            Restart = "on-failure";
            RestartSec = 5;
            TimeoutStartSec = 45;
            TimeoutStopSec = 10;
          };
      };
    })
  ];
}
