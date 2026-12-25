# T4 Corpo

> **Unofficial fork.** T4 Corpo is an unofficial, modified version of [T3 Code](https://github.com/pingdotgg/t3code). It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

## Credits

T4 Corpo is built on **T3 Code**, created by [T3 Tools Inc.](https://github.com/pingdotgg/t3code) and [its contributors](https://github.com/pingdotgg/t3code/graphs/contributors). Almost all of the code here is their work. For the original app, its downloads, mobile apps and support, go to [t3.codes](https://t3.codes).

Please do not report T4 Corpo problems to the T3 Code team.

## What T4 Corpo changes

- **The app's own connections are blocked by default.** It contacts only this computer and the hosts an administrator lists.
- **Network block for agents.** Programs started by T4 Corpo are pointed at a local proxy that uses the same list. The switch is in Settings → General → Network and is on by default.
- **No telemetry, no cloud sign-in, and no automatic updates** from T3 Code.
- **Its own data folder** (`.t4`), so it can sit next to T3 Code.
- **Dark theme** on first start.

### Limits of the network block

The block for agents is **not a sandbox**. It relies on proxy settings, which a program can ignore. Windows PowerShell 5.1 and `ssh` do. If you need a hard guarantee, use a firewall as well.

## Allowing hosts

As an administrator, create the file for your system:

- Windows: `C:\Program Files\T4\allowed-hosts.json`
- macOS: `/Library/Application Support/T4/allowed-hosts.json`
- Linux: `/etc/t4/allowed-hosts.json`

This example allows Claude Code and the model list, which T4 Corpo reads from the T3 Code repository:

```json
{
  "hosts": [
    "api.anthropic.com",
    "platform.claude.com",
    "claude.ai",
    "raw.githubusercontent.com"
  ]
}
```

Entries are exact hosts, or subdomain wildcards such as `*.example.com`. Restart T4 Corpo after a change.

## Status

A personal, non-commercial project, based on T3 Code 0.1.17 and tried only on Windows 11. The files in [`docs`](./docs/README.md) come from T3 Code, so parts of them may not apply here.

## License

[MIT](./LICENSE). Original code: Copyright (c) 2026 T3 Tools Inc.

The license covers the source code only. The T3 names and logos belong to T3 Tools, Inc.; see [TRADEMARK.md](./TRADEMARK.md).
