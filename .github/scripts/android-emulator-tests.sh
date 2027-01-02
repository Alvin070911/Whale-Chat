#!/usr/bin/env bash
# AGP normally uninstalls instrumentation APKs after each connected test invocation.
# Keep them installed so the target app's data survives the external force-stop boundary.
set +e
cd apps/android-kotlin
leave_installed="-Pandroid.injected.androidTest.leaveApksInstalledAfterRun=true"
result=0

capture_test_artifacts() {
  local phase="$1"
  local destination="../../android-instrumentation-diagnostics/$phase"
  mkdir -p "$destination/reports" "$destination/results"
  if [ -d app/build/reports/androidTests/connected/debug ]; then
    cp -a app/build/reports/androidTests/connected/debug/. "$destination/reports/" || true
  fi
  if [ -d app/build/outputs/androidTest-results/connected/debug ]; then
    cp -a app/build/outputs/androidTest-results/connected/debug/. "$destination/results/" || true
  fi
}

timeout 25m ./gradlew connectedDebugAndroidTest "$leave_installed" \
  -Pandroid.testInstrumentationRunnerArguments.notClass=com.whalechat.whalechat.data.ForceStopRecoveryInstrumentedTest \
  --no-daemon
result=$?
capture_test_artifacts "full-suite"

if [ "$result" -eq 0 ]; then
  timeout 10m ./gradlew connectedDebugAndroidTest "$leave_installed" \
    -Pandroid.testInstrumentationRunnerArguments.class=com.whalechat.whalechat.data.ForceStopRecoveryInstrumentedTest#seedPersistentStateBeforeForceStop \
    --no-daemon
  result=$?
  capture_test_artifacts "force-stop-seed"
fi

if [ "$result" -eq 0 ]; then
  adb shell pm path com.whalechat.whalechat | grep -q 'package:' || {
    echo "Target APK was not retained after seed instrumentation"
    result=1
  }
fi

if [ "$result" -eq 0 ]; then
  adb shell am force-stop com.whalechat.whalechat || result=$?
fi

if [ "$result" -eq 0 ]; then
  stopped_state="$(adb shell dumpsys package com.whalechat.whalechat 2>/dev/null | grep -m 1 -o 'stopped=true' || true)"
  if [ "$stopped_state" != "stopped=true" ]; then
    echo "Package manager did not report stopped=true after force-stop"
    result=1
  else
    echo "Confirmed: PackageManager reports stopped=true after real am force-stop"
  fi
fi

if [ "$result" -eq 0 ]; then
  stopped_pid="$(adb shell pidof com.whalechat.whalechat 2>/dev/null | tr -d '\r')"
  if [ -n "$stopped_pid" ]; then
    echo "Target app process still exists after force-stop: $stopped_pid"
    result=1
  else
    echo "Confirmed: target app process is absent after force-stop"
  fi
fi

if [ "$result" -eq 0 ]; then
  launch_output="$(adb shell am start -W -n com.whalechat.whalechat/.ui.MainActivity 2>&1)"
  echo "$launch_output"
  echo "$launch_output" | grep -q 'Status: ok' || result=1
fi

if [ "$result" -eq 0 ]; then
  relaunched_pid=""
  for attempt in $(seq 1 20); do
    relaunched_pid="$(adb shell pidof com.whalechat.whalechat 2>/dev/null | tr -d '\r' | awk '{print $1}')"
    [ -n "$relaunched_pid" ] && break
    sleep 1
  done
  echo "App PID after launcher restart: $relaunched_pid"
  [ -n "$relaunched_pid" ] || result=1
fi

if [ "$result" -eq 0 ]; then
  timeout 10m ./gradlew connectedDebugAndroidTest "$leave_installed" \
    -Pandroid.testInstrumentationRunnerArguments.class=com.whalechat.whalechat.data.ForceStopRecoveryInstrumentedTest#verifyPersistentStateAfterForceStop \
    --no-daemon
  result=$?
  capture_test_artifacts "force-stop-verify"
fi

{
  echo "model=$(adb shell getprop ro.product.model)"
  echo "release=$(adb shell getprop ro.build.version.release)"
  echo "sdk=$(adb shell getprop ro.build.version.sdk)"
  echo "fingerprint=$(adb shell getprop ro.build.fingerprint)"
  echo "abi=$(adb shell getprop ro.product.cpu.abi)"
} > ../../android-device-info.txt

# Preserve the non-secret Keystore security-level probe even on successful CI runs.
# The report contains only backing-status booleans/API level, never key material.
adb logcat -d -v threadtime -s WhaleChatKeyMaterialTest:I > ../../android-keystore-device-report.txt 2>/dev/null || true

if [ "$result" -ne 0 ]; then
  adb logcat -d -v threadtime > ../../android-instrumentation-logcat.txt || true
  adb shell getprop > ../../android-device-props.txt || true
fi

exit "$result"
