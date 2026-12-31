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

if [ "$result" -eq 0 ]; then
  before_pid="$(adb shell pidof com.whalechat.whalechat 2>/dev/null | tr -d '\r' | awk '{print $1}')"
  if [ -z "$before_pid" ]; then
    echo "Force-stop test could not find the app process before force-stop"
    result=1
  fi
fi

if [ "$result" -eq 0 ]; then
  echo "App PID before force-stop: $before_pid"
  adb shell am force-stop com.whalechat.whalechat
  force_stop_result=$?
  if [ "$force_stop_result" -ne 0 ]; then
    echo "adb am force-stop failed with exit code $force_stop_result"
    result=$force_stop_result
  fi
fi

if [ "$result" -eq 0 ]; then
  stopped_pid="still-running"
  for attempt in $(seq 1 10); do
    stopped_pid="$(adb shell pidof com.whalechat.whalechat 2>/dev/null | tr -d '\r' | awk '{print $1}')"
    [ -z "$stopped_pid" ] && break
    sleep 1
  done
  if [ -n "$stopped_pid" ]; then
    echo "App process survived am force-stop: $stopped_pid"
    result=1
  else
    echo "Confirmed: am force-stop terminated the app process"
  fi
fi

if [ "$result" -eq 0 ]; then
  adb shell am start -W -n com.whalechat.whalechat/.ui.MainActivity
  launch_result=$?
  if [ "$launch_result" -ne 0 ]; then
    echo "monkey launch after force-stop failed with exit code $launch_result"
    result=$launch_result
  fi
fi

if [ "$result" -eq 0 ]; then
  relaunched_pid=""
  for attempt in $(seq 1 10); do
    relaunched_pid="$(adb shell pidof com.whalechat.whalechat 2>/dev/null | tr -d '\r' | awk '{print $1}')"
    [ -n "$relaunched_pid" ] && break
    sleep 1
  done
  echo "App PID after launcher restart: $relaunched_pid"
  if [ -z "$relaunched_pid" ] || [ "$relaunched_pid" = "$before_pid" ]; then
    echo "Launcher did not create a new app process after force-stop"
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
  if [ -z "$after_pid" ] || [ "$after_pid" = "$before_pid" ]; then
    echo "App did not relaunch in a distinct process after force-stop"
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
