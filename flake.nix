# Copyright (c) 2026 Brad Root
# SPDX-License-Identifier: MPL-2.0

{
  description = "Lurker IRC client, bouncer and connection engine";

  inputs.nixpkgs.url = "nixpkgs/nixos-26.11";

  outputs =
    { self, nixpkgs }:
    let
      forAllSystems = nixpkgs.lib.genAttrs [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
    in
    {
      packages = forAllSystems (
        system:
        let
          packages = nixpkgs.legacyPackages.${system}.callPackage ./nix/package.nix { };
        in
        {
          inherit (packages) lurker lurker-engine;
          default = packages.lurker;
        }
      );

      nixosModules.default = import ./nix/module.nix;

      formatter = forAllSystems (system: nixpkgs.legacyPackages.${system}.nixfmt-tree);

      checks = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        self.packages.${system}
        // {
          nixfmt = pkgs.runCommand "nixfmt-check" { } ''
            ${pkgs.lib.getExe pkgs.nixfmt} --check ${./flake.nix} ${./nix}/*.nix
            touch "$out"
          '';
        }
        // nixpkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          nixos = pkgs.callPackage ./nix/test.nix { inherit (pkgs.testers) runNixOSTest; };
        }
      );
    };
}
