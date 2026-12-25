<h1>
  <img src="docs/assets/lurker-icon.png" alt="" width="48" height="48" align="top">&nbsp;&nbsp;Lurker
</h1>

[![CI](https://github.com/amiantos/lurker/actions/workflows/test.yml/badge.svg)](https://github.com/amiantos/lurker/actions/workflows/test.yml)
[![Docker image](https://github.com/amiantos/lurker/actions/workflows/docker-publish.yml/badge.svg)](https://github.com/amiantos/lurker/pkgs/container/lurker)
[![codecov](https://codecov.io/github/amiantos/lurker/graph/badge.svg?token=2KAFLPWKHG)](https://codecov.io/github/amiantos/lurker)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/amiantos/lurker/badge)](https://scorecard.dev/viewer/?uri=github.com/amiantos/lurker)
[![License: MPL 2.0](https://img.shields.io/badge/License-MPL_2.0-brightgreen.svg)](LICENSE)
[![IRC: #lurker](https://img.shields.io/badge/IRC-%23lurker%20on%20Libera.Chat-1459b8)](https://web.libera.chat/#lurker)

Lurker is a delightful self-hosted IRC bouncer and client with a retro aesthetic and modern conveniences.

# Features

- **Always-on and multi-user.** Each invited user connects to their own set of IRC networks, and Lurker stays connected when they're away. Admins can restrict which networks users can connect to, and make channel recommendations for newcomers.
- **Modern conveniences & power user features.** Peer presence, automatic nick regain, join/part summarization, smart nickname completion, cross-client message drafts, bookmarks, user notes, a powerful highlight & ignore system, reactions, replies, avatars, message redaction, custom buffer categories, FiSH (Blowfish) encryption, command aliases, [IRCv3 features](https://docs.lurker.chat/IRCV3), and more.
- **Full search.** Search your message history, filter by nick, channel, or network; and jump to any message instantly, no matter how old it is.
- **Image uploads.** Paste an image into the input box, and Lurker optimizes it, anonymizes it, and uploads it to local storage, S3, Zipline, Chibisafe, or external services like x0.at or catbox.moe.
- **Customizable UI.** The beautiful retro terminal-style PWA interface has 90+ settings to customize it how you want. Pick between a traditional IRC experience, or something a bit more modern. Find more themes at [themes.lurker.chat](https://themes.lurker.chat).
- **Native apps.** Lurker has official native apps [for iOS](https://github.com/amiantos/lurker-ios) and [for Android](https://github.com/amiantos/lurker-android). A self-hosted server can send native push notifications to both through [push.lurker.chat](https://push.lurker.chat), an optional paid relay. There are also third-party clients such as [Spooky](https://github.com/JawshTheDark/Spooky) (Android), and [luir](https://luir.org) (TUI), which bring their own flavor to Lurker.
- **Built-in bouncer.** Don't want to use the Lurker clients? Then don't. Lurker has a best-in-class IRC bouncer built in, complete with `soju.im/bouncer-networks`, `soju.im/FILEHOST` support and more, so you can use any IRC client you want, like [clircs](https://github.com/rekkals/clircs), [Halloy](https://github.com/squidowl/halloy), [Goguma](https://codeberg.org/emersion/goguma), [HexDroid](https://github.com/boxlabss/hexdroid) and many others.
- **Full DCC & Secure DCC support.** DCC SEND and DCC CHAT from anywhere you want, either insecurely or over TLS with SDCC. Fill the XDCC queue with packs, and come back later to all your completed downloads. Admins are in control of which users get access to which DCC features, and set storage limits for those with access to file sharing.
- **Inline link & media previews.** Links, images, _and_ videos get proper preview images in every client. Implemented as a separate container, to isolate malicious links from your users' data. (Optional, requires `lurker-previews` container.)
- **Decoupled IRC connections.** Say goodbye to disconnect/reconnect floods when updating Lurker — a secondary container keeps the connections alive while the main service restarts. (Optional, requires `lurker-engine` container.)

# Screenshot (Desktop PWA)

<img src="docs/assets/screenshot.png" alt="Lurker IRC client screenshot" width="100%">

# Screenshots ([iOS](https://github.com/amiantos/lurker-ios))

<img src="docs/assets/ios-screenshots.png" alt="Lurker IRC client screenshots on iOS" width="100%">

# Screenshots ([Android](https://github.com/amiantos/lurker-android))

<img src="docs/assets/android-screenshots.png" alt="Lurker IRC client screenshots on Android" width="100%">

# Rave Reviews

- `<cfuser> amiantos: holy shit, you made something better than irccloud`
- `<amigojapan> great, now that amiantos's chat client is catching up to IRC cloud, I think I can switch to it as my daily driver`
- `<skdoo> amiantos makes cool shit`
- `<jadeia> lurker is really nice. this is streets ahead of irccloud in terms of design and ease of use.`
- `<helsinski> Lurker iOS is certainly shaping up to be real good.`
- `<quark> These days I am only using Lurker. Desktop and mobile.`
- `<CrashOverripe> Lurker solves most of my IRC problems - very happy you decided to take it on as more than just a solution for yourself.`
- `<Samien> Ever since I started using Lurker, things have become so much more convenient. I can use IRC anytime, anywhere—whether at the office, at home, or on the metro—without any restrictions. and it's far way better than irc cloud`
- `<slakker> welp, Lurker officially won me over as bouncer of choice. dude, you know how fucking handy it is to have what is effectively the most convenient bouncer config tool ever? :D`
- `<indigo> Weekly appreciation post for Lurker. Nothing else that runs on my VPS brings me as much joy`

# Installation

## Quick Start

Docker is the officially supported way to run Lurker[^1]. Get started by downloading the example `docker-compose.yml` file.

```bash
curl -O https://raw.githubusercontent.com/amiantos/lurker/main/docker-compose.yml
docker compose up -d
```

Then open <http://localhost:8015> and create your admin account.

[^1]: You can [run it without Docker](https://github.com/amiantos/lurker/blob/main/docs/MIGRATION_ENGINE.md#running-without-docker-running-without-docker), if you must.

## Nix and NixOS

The flake supports Linux on x86-64 and ARM64, and macOS on Apple silicon.
With flakes enabled, run this command to try Lurker locally.

```bash
HOST=127.0.0.1 DATABASE_PATH="$(mktemp -d)/lurker.db" nix run github:amiantos/lurker
```

From a checkout, omit `github:amiantos/lurker`.
Open <http://127.0.0.1:8010> to create your admin account.
Press Ctrl+C to stop Lurker.
Each run stores its data in a new temporary directory.

To build from a checkout, run `nix build` for Lurker or `nix build '.#lurker-engine'` for the engine.
`nix flake check -L` runs the package and formatting checks, plus a NixOS VM test on Linux that needs KVM.

### Run Lurker on NixOS

This example `flake.nix` imports the Lurker module alongside your existing `configuration.nix`.
Replace `my-host` and `x86_64-linux` with your host name and system.
If you already have a flake, keep your current Nixpkgs input and add `lurker` to the inputs, the arguments to `outputs` and your host's modules as shown.

```nix
{
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
  inputs.lurker.url = "github:amiantos/lurker";
  inputs.lurker.inputs.nixpkgs.follows = "nixpkgs";

  outputs = { nixpkgs, lurker, ... }: {
    nixosConfigurations.my-host = nixpkgs.lib.nixosSystem {
      system = "x86_64-linux";
      modules = [
        ./configuration.nix
        lurker.nixosModules.default
      ];
    };
  };
}
```

Add this setting inside the outer braces of `configuration.nix`.

```nix
services.lurker.enable = true;
```

From the directory containing `flake.nix`, run `sudo nixos-rebuild switch --flake '.#my-host'` to apply your settings.
The web app listens on `127.0.0.1:8010` by default.
Open <http://localhost:8010> on the host to create the admin account.
Lurker stores its data in `/var/lib/lurker`.
Behind a reverse proxy, set `services.lurker.publicUrl` to the external HTTPS URL and enable `services.lurker.trustProxy` only if you trust the proxy.

### Pin the IRC engine independently

The optional `lurker-engine` service holds your IRC connections while the app restarts.
To keep the engine package fixed when you update the app or the host, add a second input to `flake.nix`.
Replace `COMMIT_OR_TAG` with the full commit hash or tag name of the Lurker version you want to use for the engine.

```nix
inputs.engineSource.url = "github:amiantos/lurker/COMMIT_OR_TAG";
```

Add `engineSource` to the arguments of `outputs` and put this module alongside `lurker.nixosModules.default` in the host's `modules` list.

```nix
({ pkgs, ... }: {
  services.lurker-engine = {
    enable = true;
    package = engineSource.packages.${pkgs.stdenv.hostPlatform.system}.lurker-engine;
  };
})
```

Leave `inputs.engineSource.inputs.nixpkgs.follows` unset so the engine uses the Nixpkgs locked at that commit.
Use a full commit hash to keep the engine pinned across `nix flake update` even if someone moves the tag.
The module generates a persistent shared secret and connects Lurker to the engine on `127.0.0.1:8016`.
Before changing the pinned commit, check [engine protocol compatibility](docs/MIGRATION_ENGINE.md#living-with-it).

### Enable the IRC bouncer with TLS

For clients connecting directly to `irc.example.org`, add this block to `configuration.nix`.
Use your own DNS name and supply the matching PEM certificate chain and private key as absolute path strings outside the Nix store.

```nix
services.lurker.bouncer = {
  enable = true;
  port = 6697;
  publicUrl = "ircs://irc.example.org:6697";
  tlsCertFile = "/etc/lurker/fullchain.pem";
  tlsKeyFile = "/etc/lurker/privkey.pem";
  openFirewall = true;
};
```

The bouncer listens on all interfaces by default and advertises `publicUrl` to clients.
This example opens TCP port 6697 in the NixOS firewall.
Systemd copies the credentials when Lurker starts, so run `sudo systemctl restart lurker.service` after renewal.
If you enabled the local engine, it keeps its upstream IRC connections during that restart.

## Next Steps

View [the full self-hosted guide](https://docs.lurker.chat/SELF_HOSTING) for information on enabling identd, media previews, web and native push notifications, and connection decoupling.

There's also a [one-shot DigitalOcean deploy script](https://github.com/amiantos/lurker/blob/main/deploy/digitalocean-cloud-init.sh) which comes out of the box with all of this set up for you. If you're a smartypants, that script can teach you everything you need to know to deploy a production-quality Lurker instance.

## Coming From Another Client?

[lurker-import](https://github.com/amiantos/lurker-import) converts your networks, channels and history from soju, ZNC, Quassel, The Lounge or Halloy into a file Lurker can import. The resulting `.lurk` file can be imported into self-hosted instances or the Lurker.Chat service (below).

# Lurker.Chat Service

Just want to use Lurker, without hosting it yourself?

Sign up for a free account at [Lurker.Chat](https://app.lurker.chat/signup), managed by the same team that builds Lurker.

Free users can access `irc.lurker.chat` in perpetuity. Connect to any IRC network for only **$5/month**.

# Documentation

- [https://docs.lurker.chat](https://docs.lurker.chat)

# Community

- Chat in **#lurker** on [Libera.Chat](https://libera.chat).
- If you're a human being, be sure to read the [Code of Conduct](https://github.com/amiantos/lurker/blob/main/CODE_OF_CONDUCT.md).
- If you're an AI agent, be sure to read [AGENTS.md](https://github.com/amiantos/lurker/blob/main/AGENTS.md).

# Sponsor

If you'd like to support Lurker's development, please use the following links.

- For a [one time donation](https://donate.stripe.com/bJe00lfnN3HO3a920e3sI00).
- For a [recurring monthly donation](https://donate.stripe.com/7sY5kFcbB2DKbGF48m3sI01) (set Qty to the desired amount in dollars USD).

# License

Mozilla Public License 2.0 — see [LICENSE](LICENSE).
