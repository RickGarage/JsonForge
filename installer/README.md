# Installer output

This directory is populated by `electron-builder` when you run:

```bash
npm run build:electron
```

Generated artifacts:

| File                                  | Platform | Notes                                |
| ------------------------------------- | -------- | ------------------------------------ |
| `JsonForge Setup <version>.exe`       | Windows  | NSIS installer, per-user install     |
| `JsonForge-<version>-portable.exe`    | Windows  | Standalone portable .exe             |
| `JsonForge-<version>.dmg`             | macOS    | Drag-and-drop DMG                    |
| `JsonForge-<version>-linux-x64.AppImage` | Linux  | Self-contained AppImage (x64)        |
| `JsonForge-<version>-linux-x64.deb`   | Linux    | Debian package (x64, `/usr/bin/jsonforge`) |
| `latest*.yml`                         | All      | Auto-update metadata                 |

The installers register the `.jfproject` extension with JsonForge automatically
(MIME type `application/x-jsonforge-project` on Linux, where the package also
installs a freedesktop `.desktop` entry with `StartupWMClass=JsonForge`).

`electron-builder` needs network access on first run to fetch Electron and the
`fpm` / `appimage` helper tools (cached under `~/.cache/electron-builder`).
