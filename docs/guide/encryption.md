# Encryption

Lurker encrypts channels and DMs with FiSH (Blowfish) keys. The older `/e2e`
encryption (RPE2E) was removed in 2.9.0: what it decrypted is still in your
history, and its channels are plain text again until you set a FiSH key.

## FiSH (Blowfish) keys

FiSH is the shared-key encryption that mIRC, HexChat, irssi and WeeChat
users already have keys for. Everyone in a channel sets the same key, and what
they say there goes over the network as `+OK` followed by ciphertext.

- `/setkey <key>` sets the key for the buffer you are in, and
  `/setkey #channel <key>` or `/setkey nick <key>` for another. From then on
  what you send there is encrypted, `/me`, notices and the topic included, and
  what others send is shown decrypted. The buffer gets a lock.
- `/delkey` removes it. `/showkey` shows it, on the screen you typed it on only.
- `/keyx nick` agrees a key with one person without either of you typing one
  (DH1080). If they start it, Lurker answers by itself and tells you, and
  says so when the new key replaced one you already had for them.
- Start a line with `+p ` to send that one line unencrypted.

Two modes exist, and clients differ on which is the default. Lurker sends CBC
and reads both. If someone on an older setup can't read you, set the key as
`/setkey ecb:<key>`.

A line marked **(not encrypted)** arrived in the clear in a buffer that has a
key. One marked **(could not decrypt)** was cut short by the network on the
way. A wrong key shows as garbled text: FiSH has no way to tell.

Lurker does the encryption on your server, so your history, search and every
device you use show the readable text. The keys are stored on the server too.

### With the bouncer

An IRC client connected through Lurker's bouncer needs no FiSH plugin. It is
sent the readable text, and what it sends to a keyed channel or nick is
encrypted on the way out. Set keys from that client with the same commands
(`/setkey #channel <key>`, or `/quote SETKEY #channel <key>` if the client has
no such command), always naming the channel or nick.

::: warning Use FiSH in Lurker or in your client, not both
If your client has a FiSH plugin, turn it off for networks you reach through
Lurker, or leave the keys out of Lurker. With both on, a key exchange started
by the plugin never completes (Lurker answers key exchanges itself), and the
plugin sees lines that Lurker has already decrypted as unencrypted.
:::

FiSH keeps a conversation from being read by the IRC network and anyone
watching it; it is not as strong as the end-to-end encryption above.

## See also

- [The Interface](/guide/interface)
