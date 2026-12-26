# Runs ON THE PC (called by build.sh over ssh). Builds the APK with the SDK's own
# tools — no Gradle: aapt2 (resources + manifest) -> javac -> d8 -> aapt add ->
# zipalign -> apksigner. Uses only the shared toolchain in C:\dev-tools; writes
# only under C:\src\hadron-android\.
#   src\        the sources build.sh uploaded (replaced on every build)
#   out\        build outputs (replaced on every build)
#   keystore\   debug.keystore, kept (same key = in-place updates); the build stops if it is missing
# -Flavor prod|beta: the flavor's resources (src\flavors\<flavor>\res: label, default server
# address, icon background) are linked in; beta gets the package dev.hadron.shell.beta.
param([ValidateSet("prod", "beta")][string]$Flavor = "prod")
$ErrorActionPreference = "Stop"
$Root = "C:\src\hadron-android"
$Sdk = "C:\dev-tools\android-sdk"
$Bt = "$Sdk\build-tools\35.0.0"
$Jar = "$Sdk\platforms\android-35\android.jar"
$env:JAVA_HOME = "C:\dev-tools\jdk-17.0.14+7"
$env:PATH = "$env:JAVA_HOME\bin;$Bt;$env:PATH"
$Src = "$Root\src"; $Out = "$Root\out"; $Ks = "$Root\keystore\debug.keystore"

function Run($exe, [string[]]$a) {
  & $exe @a
  if ($LASTEXITCODE -ne 0) { throw "$exe failed (exit $LASTEXITCODE)" }
}

if (Test-Path $Out) { Remove-Item -Recurse -Force $Out }
New-Item -ItemType Directory -Force "$Out\gen", "$Out\classes", "$Out\dex" | Out-Null

Run "$Bt\aapt2.exe" @("compile", "--dir", "$Src\res", "-o", "$Out\res.zip")
Run "$Bt\aapt2.exe" @("compile", "--dir", "$Src\flavors\$Flavor\res", "-o", "$Out\flavor.zip")
$link = @("link", "-o", "$Out\unsigned.apk", "-I", $Jar, "--manifest", "$Src\AndroidManifest.xml",
  "--java", "$Out\gen", "--custom-package", "dev.hadron.shell", "$Out\res.zip", "$Out\flavor.zip")
if ($Flavor -eq "beta") { $link += @("--rename-manifest-package", "dev.hadron.shell.beta") }
Run "$Bt\aapt2.exe" $link

$java = @(Get-ChildItem -Recurse -Filter *.java "$Src\src", "$Out\gen" | ForEach-Object { $_.FullName })
Run "javac.exe" (@("-source", "8", "-target", "8", "-Xlint:-options", "-encoding", "UTF-8",
  "-bootclasspath", "$Jar;$Bt\core-lambda-stubs.jar", "-d", "$Out\classes") + $java)

$classes = @(Get-ChildItem -Recurse -Filter *.class "$Out\classes" | ForEach-Object { $_.FullName })
Run "$Bt\d8.bat" (@("--release", "--min-api", "26", "--lib", $Jar, "--output", "$Out\dex") + $classes)

Push-Location "$Out\dex"
try { Run "$Bt\aapt.exe" @("add", "$Out\unsigned.apk", "classes.dex") } finally { Pop-Location }
Run "$Bt\zipalign.exe" @("-p", "-f", "4", "$Out\unsigned.apk", "$Out\aligned.apk")

# The key is never made here: a new key would stop updates installing over the phone's app.
if (-not (Test-Path $Ks)) { throw "signing key missing: $Ks (restore it from backup; do not make a new one)" }
Run "$Bt\apksigner.bat" @("sign", "--ks", $Ks, "--ks-pass", "pass:android", "--ks-key-alias", "hadron-debug",
  "--out", "$Out\hadron.apk", "$Out\aligned.apk")
Run "$Bt\apksigner.bat" @("verify", "$Out\hadron.apk")
Run "$Bt\aapt2.exe" @("dump", "badging", "$Out\hadron.apk") | Out-File -Encoding ascii "$Out\badging.txt"
Write-Output "built $Out\hadron.apk"
