# Muchi for Windows Desktop

Package Muchi as a standalone Windows desktop app (`Muchi-Setup-1.10.4-x64.exe`) powered by Electron + the local Express/Worker backend over `127.0.0.1` (ephemeral port).

## Local Build (Windows 10 / 11 x64)

```bash
npm --prefix desktop install
npm --prefix desktop run dist:win
```

Output installer is written to `desktop/dist/Muchi-Setup-1.10.4-x64.exe` (`asInvoker`, per-user install in `%LocalAppData%\Programs\Muchi`, optional install path selection, Desktop & Start Menu shortcuts). User session/library data is stored under `%APPDATA%\muchi-desktop\muchi-cloud-db.json`.

## Windows Defender & SmartScreen Notes

- The installer uses standard ASAR packaging (`compression: normal`, no UPX packing, no dynamic obfuscation, no runtime child-shell spawning, `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`).
- Unsigned executables downloaded from the Internet may still trigger a first-run Windows SmartScreen prompt until signed with an Authenticode certificate.
- To enable Authenticode signing automatically in GitHub Actions (`.github/workflows/windows-desktop.yml`), add repository secrets:
  - `CSC_LINK`: base64-encoded `.pfx` / `.p12` Windows code-signing certificate
  - `CSC_KEY_PASSWORD`: certificate password
