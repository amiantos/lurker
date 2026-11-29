# Notifications

::: info This chapter is in progress
An outline is below. Help finish it via **Edit this page on GitHub**.
:::

How Lurker keeps you informed across all your devices.

## How notifications work

- One **enabled** toggle per signal — Lurker decides whether to show an in-app
  toast or send a web-push notification based on where your attention is.
- Highlights and direct messages as notification triggers.
- The buffer you are looking at gets no toast and no sound. Turn on **play
  sounds for the active buffer** to keep the sound there.
- A tab in the background shows no toast and plays no sound. Turn on **play
  sounds in a background tab** to keep the sound there. It has no effect in a
  browser with web push on, since the push is the alert.
- Each channel, DM and network has a notification level in its menu: **All
  messages**, **Highlights only**, **Nothing** (no alerts, the unread count
  stays) and **Muted** (no alerts and no unread count; a highlight still badges).
  Underneath they are ignore rules, so they appear in `/ignore`'s list and
  follow you to every device.
- A rule you typed with `/ignore` for that one channel, DM or network shows in
  its menu too. If it is more than the menu can express (the levels combined
  in one rule, a timed mute), those choices are greyed out and it says a custom
  ignore rule has them; change it in Settings → Ignores.
- Channels and networks also have **Suppress Highlights** in the same menu:
  nothing said there highlights, whatever the level. A highlight count already
  on the channel stays until you read it.

## Web push

- Enabling push so you're notified even when no tab is open.
- Per-device behavior and presence.

## Checking push

A notification that never arrived has a trail. Under **Settings → Notifications**:

- **send a test push** goes to every device you have registered, skipping quiet
  hours, the visible-client rule and every other gate. If the test arrives and a
  real one didn't, a rule held the real one.
- **push log** opens the trail itself, in two parts.
- **current clients** lists what is connected to your account right now and
  whether it reports itself visible. Push fires only while nothing is visible,
  so a tab you are using, or the app open on your phone, is the usual reason.
  A web client stops reporting itself visible once it has sat idle. To watch it
  decide, run `localStorage.setItem('lurker.debug.attention', '1')` in its
  browser console and reload: a strip in the corner shows attended or away,
  seconds idle, the last input it counted, and the open buffer's read pointer.
  Remove the key to hide it.
- **recent pushes** is the last week of notifications the server tried to send
  you, each with what happened: _held_ and the rule, _sent_ and the push
  service's answer, or _failed_ and why. A "sent" line means the push service
  accepted it; whether the device showed it is then up to the device (Focus
  modes, notification permission, the app force-quit).

An admin sees everyone's log and connected clients under **Admin →
Notifications**, with a copy button for pasting it into a bug report.

If turning push on fails with "couldn't reach its push service" (Chrome's own
wording is "Registration failed - push service error"), the browser could not
register with its vendor's push service, which happens before your Lurker
server is involved. The usual causes:

- A DNS filter (Pi-hole, AdGuard), ad blocker, VPN or firewall blocking it.
  Chrome needs `mtalk.google.com` and `fcm.googleapis.com`.
- Brave, which ships with it off: turn on **Use Google services for push
  messaging** under `brave://settings/privacy` and restart.
- A Chromium build without Google services (ungoogled-chromium, some distro
  packages), where web push can't work at all.

## The iOS and Android apps

- The apps use native push. On lurker.chat it's built in. On a self-hosted server the
  admin turns it on under **Admin → Notifications** with
  [push.lurker.chat](https://push.lurker.chat); see
  [the self-hosting guide](/SELF_HOSTING#push-and-the-mobile-apps).
- Until it's on, the apps don't ask for notification permission and contact nothing.

## Auto-away

- Auto-away when no client is in front of you and no IRC client is attached through
  the bouncer, and automatic return. A client's background connection that sends
  `AWAY *` doesn't count. A network you set away yourself keeps that away: auto-away
  skips it, and returning doesn't clear it.
- An open client stops counting as in front of you after five minutes without
  input (`client.idle.delay_seconds`; 0 turns this off), or as soon as its tab is
  hidden. From then on push goes out, auto-away starts counting, and new lines in
  the buffer it has open stay unread until you come back to it.

## See also

- [The Interface](/guide/interface)
