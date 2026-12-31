#!/usr/bin/env bash
# Run the complete instrumentation suite in one Gradle invocation. The force-stop
# recovery test performs am force-stop + launcher restart internally while the test
# runner remains alive, avoiding target APK uninstall between filtered invocations.
set +e
cd apps/android-kotlin

timeout 30m ./gradlew connectedDebugAndroidTest --no-daemon
result=$?

{
  echo "model=$(adb shell getprop ro.product.model)"
  echo "release=$(adb shell getprop ro.build.version.release)"
  echo "sdk=$(adb shell getprop ro.build.version.sdk)"
  echo "fingerprint=$(adb shell getprop ro.build.fingerprint)"
  echo "abi=$(adb shell getprop ro.product.cpu.abi)"
} > ../../android-device-info.txt

if [ "$result" -ne 0 ]; then
  adb logcat -d -v threadtime > ../../android-instrumentation-logcat.txt || true
  adb shell getprop > ../../android-device-props.txt || true
fi

exit "$result"
