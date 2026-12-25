# Hadron for Android — the phone shell

One Activity, one `android.webkit.WebView` on the server's phone page `<server>/m`.
Every feature is the web page; nothing here knows about agents. Java, no libraries,
no Gradle: the SDK's own tools build it (aapt2 → javac → d8 → zipalign → apksigner).

```bash
pc-wake                       # the build runs on the Windows PC
shell/android/build.sh        # → /home/ubuntu/gpu-staging/out/hadron-<version>.apk
```

`build.sh` (on OCI) tars `AndroidManifest.xml`, `res/` and `src/`, copies them with
`build.ps1` to `C:\src\hadron-android\` on the PC and runs `build.ps1` there with the
shared toolchain only (`C:\dev-tools\jdk-17.0.14+7`, Android SDK build-tools 35.0.0,
platform android-35; `core-lambda-stubs.jar` from build-tools lets javac compile
lambdas, d8 desugars them). It prints the badging facts and copies the signed APK
back. The signing key is a debug keystore made on the first build at
`C:\src\hadron-android\keystore\debug.keystore` and kept there (the same key lets a
new build install over the old one); it is not in git.

Version: `android:versionName` / `versionCode` in `AndroidManifest.xml`. Icon:
`python3 shell/android/make-icon.py` regenerates the adaptive-icon foreground from
`client/assets/icons/icon-512.png` (background = #0d1117).

## First run and the server address

The first launch asks for the server address, e.g. `https://host.example` (`/m` is
added when no path is given). HTTPS only. The address is loaded as typed once —
paste it with `?token=…` if you have one — and only `scheme://host[:port]/path` is
stored (SharedPreferences), never the query. Today's server needs no token for the
page itself: `GET /m` answers with the workspace token in the page
(`window.HADRON_TOKEN`) and sets its HttpOnly session cookie to anyone the server's
Host guard lets in, so on a tailnet host the bare address is enough.

Whenever the page itself fails to load (no network, DNS, certificate, an HTTP error
such as the Host guard's 403), the server screen comes back with the error and the
stored address filled in: Connect retries it or takes a new one. To start over:
Android Settings → Apps → Hadron → Storage → Clear data.

Behaviour: back = page history back, then exit; links to another origin open in the
system browser; `<input type=file>` opens the system picker; the soft keyboard
shrinks the page (window insets on API 30+, adjustResize below); no zoom, text zoom
100 %; cookies flushed on pause. Nothing is logged — no address, no token, and the
page's console is kept out of logcat.

Not in this cut: notifications, a badge, a settings screen, downloads, auto-update.
