#!/usr/bin/env bash
set -euo pipefail

gradle_file="apps/android-kotlin/app/build.gradle.kts"
apk_file="apps/android-kotlin/app/build/outputs/apk/release/app-release.apk"
if [[ ! -f "$apk_file" ]]; then
  echo "::error::Release-variant APK was not produced: $apk_file"
  exit 1
fi

expected_app_id="$(sed -nE 's/^[[:space:]]*applicationId[[:space:]]*=[[:space:]]*"([^"]+)".*/\1/p' "$gradle_file" | head -n 1)"
expected_version="$(sed -nE 's/^[[:space:]]*versionName[[:space:]]*=[[:space:]]*"([^"]+)".*/\1/p' "$gradle_file" | head -n 1)"
expected_code="$(sed -nE 's/^[[:space:]]*versionCode[[:space:]]*=[[:space:]]*([0-9]+).*/\1/p' "$gradle_file" | head -n 1)"
aapt="$(find "$ANDROID_HOME/build-tools" -mindepth 2 -maxdepth 2 -type f -name aapt | sort -V | tail -n 1)"
if [[ -z "$expected_app_id" || -z "$expected_version" || -z "$expected_code" || ! -x "$aapt" ]]; then
  echo "::error::Unable to read Android package metadata or locate aapt"
  exit 1
fi

badging="$("$aapt" dump badging "$apk_file")"
expected_line="package: name='$expected_app_id' versionCode='$expected_code' versionName='$expected_version'"
if ! grep -Fq "$expected_line" <<< "$badging"; then
  echo "::error::Built APK manifest does not match Gradle version metadata"
  echo "Expected: $expected_line"
  grep "^package:" <<< "$badging" || true
  exit 1
fi
echo "Android APK manifest matches $expected_app_id $expected_version (versionCode $expected_code)."
