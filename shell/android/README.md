# Hadron for Android — the phone shell

One Activity, one `android.webkit.WebView` on the server's phone page `<server>/m`.
Every feature is the web page; nothing here knows about agents. Java, no libraries,
no Gradle: the SDK's own tools build it (aapt2 → javac → d8 → zipalign → apksigner).

```bash
pc-wake                       # the build runs on the Windows PC
shell/android/build.sh prod   # → /home/ubuntu/gpu-staging/out/hadron-<version>.apk
shell/android/build.sh beta   # → /home/ubuntu/gpu-staging/out/hadron-beta-<version>.apk
```

## Two apps: prod and beta

One source builds two apps that install side by side:

| Flavor | Package | Label | Server address prefilled | Icon background |
|---|---|---|---|---|
| `prod` (default) | `dev.hadron.shell` | Hadron | `https://hadron.yudaz.cc` | #0d1117 |
| `beta` | `dev.hadron.shell.beta` | Hadron β | `https://hadron-staging.yudaz.cc` | amber #f59e0b |

The flavor's values live in `flavors/<flavor>/res/values/flavor.xml` (`app_name`,
`default_server`, `icon_bg`) and are linked in beside `res/`. The beta package comes from
aapt2 `--rename-manifest-package`; the Java package and the R class stay `dev.hadron.shell`
in both (`--custom-package`), and the manifest names the activity fully qualified. Both
apps carry the same versionCode / versionName and are signed with the same key.

`build.sh` (on OCI) tars `AndroidManifest.xml`, `res/` and `src/`, copies them with
`build.ps1` to `C:\src\hadron-android\` on the PC and runs `build.ps1` there with the
shared toolchain only (`C:\dev-tools\jdk-17.0.14+7`, Android SDK build-tools 35.0.0,
platform android-35; `core-lambda-stubs.jar` from build-tools lets javac compile
lambdas, d8 desugars them). It prints the badging facts and copies the signed APK
back. The signing key is the debug keystore at
`C:\src\hadron-android\keystore\debug.keystore` (the same key lets a new build install
over the old one); it is not in git, and `build.ps1` stops when it is missing instead of
making a new one. That keystore exists only on the
PC at `C:\src\hadron-android\keystore` — losing it means an uninstall before the next update.

Version: `android:versionName` / `versionCode` in `AndroidManifest.xml` (raise
`versionCode` on every release). Icon: `python3 shell/android/make-icon.py` regenerates
the adaptive-icon foreground (shared by both flavors) from
`client/assets/icons/icon-512.png`; the background is the flavor's `icon_bg` colour.

## First run and the server address

The first launch asks for the server address, with the flavor's default filled in and
editable (`/m` is added when no path is given). An address already stored on the phone
is shown in its place. HTTPS only. Only `scheme://host[:port]/path` is loaded
and stored (SharedPreferences); a query or fragment typed with it is dropped. `GET /m`
answers with the workspace token in the page (`window.HADRON_TOKEN`) and sets its
HttpOnly session cookie for anyone the server's Host guard lets in, so on a tailnet
host the bare address is enough. The open page's `#fragment` (the conversation) is
remembered on pause and reopened on the next start.

When the page fails to load with a network error or an HTTP 5xx, the app retries once
after 3 s; then, or at once for a certificate error, another HTTP error (such as the
Host guard's 403) or a redirect off the page before it ever loaded, the server screen
comes back with the error and the stored address filled in: Connect retries it or takes
a new one. If Android kills the page's renderer, a fresh WebView reopens the page; a
second crash within 10 s shows the server screen instead. To start over: Android
Settings → Apps → Hadron (or Hadron β) → Storage → Clear data. Nothing is backed up or moved to a new
phone (`allowBackup="false"` + `dataExtractionRules`).

Behaviour: back = page history back, then exit; the WebView navigates only to the
stored page path (`/m`) — links to another origin or another path on the server open
in the system browser; `<input type=file>` opens the system picker (several files when the input has
`multiple`); a same-origin download link (the Files sheet's `/api/file?path=…`) is
fetched by Android's DownloadManager into the public Downloads folder (API 29+; the
app's own Downloads folder on API 26-28, so no storage permission), named after the
`path` parameter's basename, with the page's cookies so the HttpOnly session cookie
authorises it, a "Downloading <name>" toast and a notification when done — the page
stays where it is, and a download link to another origin is ignored; the soft keyboard
shrinks the page (window insets on API 30+, adjustResize below); no zoom, text zoom
100 %; cookies flushed on pause. Nothing is logged — no address, no token, and the
page's console is kept out of logcat.

Not in this cut: notifications, a badge, a settings screen, auto-update.
