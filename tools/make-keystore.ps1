# Creates a local signing key for release builds.
#
# The key and the properties file are both gitignored: signing material does not
# belong in a repository, and this one is for side-loading onto your own phone,
# not for a store listing. If you lose it you can simply make another -- the only
# consequence is that Android will treat the next build as a different app and
# ask you to uninstall the old one first.
#
#   powershell -ExecutionPolicy Bypass -File tools\make-keystore.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$jks = Join-Path $root 'apogee-release.jks'
$props = Join-Path $root 'keystore.properties'

if (Test-Path $jks) {
    Write-Host "apogee-release.jks already exists; leaving it alone."
    exit 0
}

$keytool = Join-Path $env:JAVA_HOME 'bin\keytool.exe'
if (-not (Test-Path $keytool)) {
    $keytool = 'C:\Program Files\Android\Android Studio\jbr\bin\keytool.exe'
}
if (-not (Test-Path $keytool)) {
    throw "keytool not found. Set JAVA_HOME to a JDK and run this again."
}

# 10,000 days: long enough that the key outlives any reason you had to make it.
& $keytool -genkeypair -v `
    -keystore $jks `
    -alias apogee `
    -keyalg RSA -keysize 4096 -validity 10000 `
    -storepass apogee-local -keypass apogee-local `
    -dname "CN=APOGEE, OU=Local build, O=APOGEE, C=GB"

# Written without a byte-order mark: java.util.Properties does not strip one,
# so a BOM would make the first key literally "﻿storeFile" and the build
# would fail with an unhelpful "Cannot convert 'null' to File".
$text = "storeFile=apogee-release.jks`nstorePassword=apogee-local`n" +
        "keyAlias=apogee`nkeyPassword=apogee-local`n"
[System.IO.File]::WriteAllText($props, $text, (New-Object System.Text.UTF8Encoding($false)))

Write-Host ""
Write-Host "Wrote apogee-release.jks and keystore.properties (both gitignored)."
Write-Host "Now run:  .\gradlew assembleRelease"
