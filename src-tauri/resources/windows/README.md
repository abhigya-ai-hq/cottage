# Windows bundled runtime DLLs

Cottage loads **ONNX Runtime 1.23.2** by explicit path before PDF OCR creates a
session. Windows also ships a Windows-ML `C:\Windows\System32\onnxruntime.dll`
forwarder that may be an incompatible version, so the app must not rely on the
ambient DLL search path.

The runtime is shipped **next to `cottage.exe`**, and `src-tauri/src/onnxruntime.rs`
passes that exact path to the Rust `ort` loader. This prevents the System32
copy from being selected accidentally.

`onnxruntime.dll` 1.23.2 depends on the MSVC C++ runtime (`VCRUNTIME140.dll`,
`VCRUNTIME140_1.dll`, `MSVCP140.dll`, `MSVCP140_1.dll`), which is not present
on a fresh Windows install. Those four redistributable DLLs are deployed
app-local alongside it. (`cottage.exe` itself only needs the Universal CRT
`api-ms-win-crt-*`, which is part of Windows 10+.)

Deployment is done by the NSIS install hook `install-dlls.nsh`, registered via
`bundle.windows.nsis.installerHooks` in `tauri.windows.conf.json`.
`NSIS_HOOK_POSTINSTALL` copies each DLL from here into `$INSTDIR` next to
`cottage.exe`; `NSIS_HOOK_PREUNINSTALL` removes them again.

We do **not** use `bundle.resources` for this: a `resources` map supplied via
the platform config gets the DLLs into the installer payload but not into the
NSIS install file list, so they ride along in the `.exe` yet never land in the
install directory. The hook bypasses that plumbing.

## Files (5)

| File                  | Source                                        |
|-----------------------|-----------------------------------------------|
| `onnxruntime.dll`     | Microsoft ONNX Runtime 1.23.2 win-x64 release |
| `VCRUNTIME140.dll`    | MSVC 2015–2022 x64 redistributable            |
| `VCRUNTIME140_1.dll`  | MSVC 2015–2022 x64 redistributable            |
| `MSVCP140.dll`        | MSVC 2015–2022 x64 redistributable            |
| `MSVCP140_1.dll`      | MSVC 2015–2022 x64 redistributable            |

These files are gitignored (large redistributables with their own provenance)
and must be staged here before `bun tauri build` on Windows.

## Local Windows build

Run `src-tauri/scripts/provide-windows-onnxruntime.sh` first (it exports
`ORT_DYLIB_PATH`), then stage the runtime DLLs:

```powershell
$env:COTTAGE_WINDOWS_VC_REDIST_VERSION = "14.44.35211"
$env:COTTAGE_WINDOWS_VC_REDIST_URL = "<pinned URL from src-tauri/scripts/onnxruntime-pins.sh>"
$env:COTTAGE_WINDOWS_VC_REDIST_SHA256 = "<pinned SHA-256 from src-tauri/scripts/onnxruntime-pins.sh>"
.\src-tauri\scripts\stage-windows-runtime-dlls.ps1 `
  -OrtDllPath "$env:ORT_DYLIB_PATH" `
  -Destination .\src-tauri\resources\windows
```

The `COTTAGE_WINDOWS_*` names mirror the pinned upstream build scripts and are
kept for compatibility.

The hook reads these files at makensis compile time, so they must be present
before the build runs; a missing file fails the build loudly rather than
shipping a broken installer.

## Verify after a build

Confirm the DLLs land **next to `cottage.exe`** in the installed app
(`%LOCALAPPDATA%\Cottage\`), not in a `resources\` subfolder. The running
process should load `...\AppData\Local\Cottage\onnxruntime.dll` version 1.23.2
(check via `(Get-Process cottage).Modules`), not the System32 copy.
