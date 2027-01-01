# Copyright (c) 2026 Brad Root
# SPDX-License-Identifier: MPL-2.0

{ runNixOSTest }:

runNixOSTest {
  name = "lurker";

  nodes.machine =
    { config, pkgs, ... }:
    {
      imports = [ ./module.nix ];

      services.lurker = {
        enable = true;
        bouncer = {
          enable = true;
          port = 16697;
          tlsCertFile = "/run/lurker-test/cert.pem";
          tlsKeyFile = "/run/lurker-test/key.pem";
        };
      };
      services.lurker-engine.enable = true;

      # Give both packages new store paths without building them twice.
      specialisation.update.configuration =
        let
          updated =
            package:
            pkgs.symlinkJoin {
              name = "${package.pname}-updated";
              paths = [ package ];
              inherit (package) meta;
            };
        in
        {
          services.lurker.package = updated config.services.lurker.package;
          services.lurker-engine.package = updated config.services.lurker-engine.package;
          # A nixpkgs update can also change the unit that generates the shared secret.
          systemd.services.lurker-engine-auth.environment.TEST_VERSION = "updated";
        };

      # Only root can read the original key, so Lurker must use systemd credentials.
      systemd.services.lurker-test-cert = {
        requiredBy = [ "lurker.service" ];
        before = [ "lurker.service" ];
        serviceConfig = {
          Type = "oneshot";
          RemainAfterExit = true;
          RuntimeDirectory = "lurker-test";
          RuntimeDirectoryMode = "0700";
        };
        script = ''
          ${pkgs.openssl}/bin/openssl req -x509 -newkey rsa:2048 -noenc -subj /CN=localhost \
            -keyout /run/lurker-test/key.pem -out /run/lurker-test/cert.pem
        '';
      };
      environment.systemPackages = [
        pkgs.curl
        pkgs.openssl
      ];
    };

  testScript =
    { nodes, ... }:
    let
      inherit (nodes.machine.services) lurker lurker-engine;
      update = nodes.machine.specialisation.update.configuration;
      updatedEngine = update.systemd.services.lurker-engine.serviceConfig.ExecStart;
    in
    ''
      app = "http://${lurker.host}:${toString lurker.port}"
      engine = "http://${lurker-engine.host}:${toString lurker-engine.port}"
      bouncer = "${lurker.host}:${toString lurker.bouncer.port}"

      # The packaged server must serve both its API and the bundled web client.
      machine.wait_for_unit("lurker.service")
      health = f"curl -fsS {app}/api/health"
      machine.wait_until_succeeds(health)
      machine.succeed(f"curl -fsS {app}/ >/dev/null")

      # The engine's health check needs no credentials. Attachment proves the app
      # authenticated with the generated secret.
      machine.wait_for_unit("lurker-engine.service")
      engine_health = f"curl -fsS {engine}/healthz"
      machine.succeed(engine_health)
      attached = "journalctl -b -u lurker.service -I | grep -F 'engine mode: attached to'"
      machine.wait_until_succeeds(attached)

      # A successful handshake alone could be using the bouncer's fallback certificate.
      machine.wait_until_succeeds(
          f"timeout 5 openssl s_client -connect {bouncer} -verify_return_error "
          "-CAfile ${lurker.bouncer.tlsCertFile} </dev/null"
      )

      def invocation(unit):
          return machine.get_unit_property(f"{unit}.service", "InvocationID")

      # The new app invocation must reattach to the same engine so IRC sessions survive.
      app_before = invocation("lurker")
      engine_before = invocation("lurker-engine")
      auth_before = invocation("lurker-engine-auth")
      machine.succeed("/run/current-system/specialisation/update/bin/switch-to-configuration test")
      machine.wait_for_unit("lurker-test-cert.service")
      machine.wait_for_unit("lurker.service")
      assert invocation("lurker") != app_before
      assert "${updatedEngine}" in machine.get_unit_property("lurker-engine.service", "ExecStart")
      assert "TEST_VERSION=updated" in machine.get_unit_property("lurker-engine-auth.service", "Environment")
      machine.wait_until_succeeds(health)
      machine.wait_until_succeeds(attached)
      assert invocation("lurker-engine") == engine_before
      assert invocation("lurker-engine-auth") == auth_before

      # Only an explicit restart should pick up the new engine command.
      machine.succeed("systemctl restart lurker-engine.service")
      machine.succeed(engine_health)
      assert invocation("lurker-engine") != engine_before
    '';
}
