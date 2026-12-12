# Credential storage

The bridge stores OAuth tokens, the client registration, and the PKCE verifier
as AES-256-GCM ciphertext in `~/.mcp-auth/rdh-secure-v1/` (or the
`rdh-secure-v1` child of `MCP_REMOTE_CONFIG_DIR`). A random 256-bit key is stored
in the OS keyring, scoped to the canonical cache directory. On Linux the binding
requires persistent Secret Service; it does not fall back to kernel-only storage.
The directory uses mode 0700 and records use 0600 on Unix. Windows protection
also depends on the user's profile ACLs. Encryption does not protect tokens from
a compromised bridge process.

Storage is selected once for the process. A locked or unavailable keyring, invalid
ciphertext, or a missing key over existing records stops credential access. There
is no plaintext read or write fallback. Writes use private temporary ciphertext
files and atomic replacement. The bridge prefixes the encrypted `tokens.json`,
`client.json` and `verifier.txt` records with the first 32 hex characters of
the endpoint URL's SHA-256 digest followed by an underscore.

Bridge processes sharing the directory take turns through `.auth-lock`, a lock
directory that holds only the owner's process id. A lock whose owner has exited,
or that is older than ten minutes, is taken over automatically.

## Upgrade and removal

Disabling or uninstalling the bundle leaves the server grant and local cache
intact. Revoke access in [RDH Grants](https://rdh.easelian.com/grants).
Stop all bridges using the cache before removing files. Match the configured
endpoint's prefix and remove only its records. Other endpoints share the
directory's encryption key.

The bridge does not import plaintext records from `mcp-remote-v1`. Sign in
again after migration. Retire old records only when no other client uses them.

A stale `.key-init-lock` is not stolen automatically. After confirming all RDH
bridges using this cache have stopped, remove that empty lock directory and retry.
If the encryption key was lost, revoke the affected authorizations, remove the
unreadable encrypted records, and sign in again. Do not restore plaintext files
into the secure directory.

## Maintainer contract

The bridge uses the MCP SDK transports and OAuth client with a storage provider.

- every credential read and write goes through `secure-store.mts`;
- stored tokens and client information are saved exactly as the SDK hands them
  over, because it binds them to their issuer;
- renewal and sign-in run under `.auth-lock`;
- stderr carries only messages written in this package and a validated browser
  authorization link; error objects, response bodies, and tokens are never
  printed, and replies to the MCP client carry only this package's own text;
- stdout carries only MCP messages.

Run `npm run check` and `npm run style:check`. On Linux with `dbus-run-session`
and `gnome-keyring-daemon`, run `npm run test:keyring` for an isolated native
Secret Service test with disposable credentials. It does not use a real account.
