#!/usr/bin/env bash
# Executed as one shell process by android-emulator-runner. Keep failure evidence,
# but never continue to later acceptance steps after an earlier test fails.
set +e
cd apps/android-kotlin
result=0

timeout 20m ./gradlew connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.notClass=com.whalechat.whalechat.data.ForceStopRecoveryInstrumentedTest --no-daemon
result=$?

if [ "$result" -eq 0 ]; then
  timeout 20m ./gradlew connectedDebugAndroidTest \
    -Pandroid.testInstrumentationRunnerArguments.class=com.whalechat.whalechat.data.ForceStopRecoveryInstrumentedTest#seedPersistentStateBeforeForceStop \
    --no-daemon
  result=$?
fi

# The instrumentation runner may execute in the test APK process while the target
# application process is not running. Do not require a pre-existing app PID:
# am force-stop must also mark an already-stopped package as stopped.
if [ "$result" -eq 0 ]; then
  adb shell am force-stop com.whalechat.whalechat
  force_stop_result=$?
  if [ "$force_stop_result" -ne 0 ]; then
    echo "adb am force-stop failed with exit code $force_stop_result"
    result=$force_stop_result
  fi
fi

if [ "$result" -eq 0 ]; then
  package_state="$(adb shell dumpsys package com.whalechat.whalechat 2>/dev/null | grep -E 'User 0:.*stopped=true' | head -n 1)"
  if [ -z "$package_state" ]; then
    echo "Package manager did not report the app as stopped after am force-stop"
    result=1
  else
    echo "Confirmed: package manager reports stopped=true after am force-stop"
    echo "$package_state"
  fi
fi

if [ "$result" -eq 0 ]; then
  adb shell am start -W -n com.whalechat.whalechat/.ui.MainActivity
  launch_result=$?
  if [ "$launch_result" -ne 0 ]; then
    echo "Activity launch after force-stop failed with exit code $launch_result"
    result=$launch_result
  fi
fi

if [ "$result" -eq 0 ]; then
  relaunched_pid=""
  for attempt in $(seq 1 15); do
    relaunched_pid="$(adb shell pidof com.whalechat.whalechat 2>/dev/null | tr -d '\r' | awk '{print $1}')"
    [ -n "$relaunched_pid" ] && break
    sleep 1
  done
  echo "App PID after launcher restart: $relaunched_pid"
  if [ -z "$relaunched_pid" ]; then
    echo "Launcher did not create the app process after force-stop"
    result=1
  fi
fi

if [ "$result" -eq 0 ]; then
  timeout 20m ./gradlew connectedDebugAndroidTest \
    -Pandroid.testInstrumentationRunnerArguments.class=com.whalechat.whalechat.data.ForceStopRecoveryInstrumentedTest#verifyPersistentStateAfterForceStop \
    --no-daemon
  result=$?
fi

if [ "$result" -eq 0 ]; then
  after_pid="$(adb shell pidof com.whalechat.whalechat 2>/dev/null | tr -d '\r' | awk '{print $1}')"
  echo "App PID after force-stop recovery verification: $after_pid"
  if [ -z "$after_pid" ]; then
    echo "App process is not running after force-stop recovery verification"
    result=1
  fi
fi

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
