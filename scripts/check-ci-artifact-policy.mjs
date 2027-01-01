import { readFileSync } from "node:fs";
import path from "node:path";

const workflowPath = path.resolve(import.meta.dirname, "..", ".github", "workflows", "ci.yml");
const workflow = readFileSync(workflowPath, "utf8");
const uploadMatches = [...workflow.matchAll(/^\s*- uses:\s*actions\/upload-artifact@[^\n]+/gm)];

function fail(message) {
  console.error("CI artifact policy failed: " + message);
  process.exit(1);
}

if (uploadMatches.length !== 1) {
  fail("PR CI may upload only one diagnostic artifact; found " + uploadMatches.length + " upload-artifact steps");
}
const uploadIndex = uploadMatches[0].index ?? -1;
const stepStart = workflow.lastIndexOf("      - name:", uploadIndex);
const nextStep = workflow.indexOf("\n      - name:", uploadIndex + 1);
const nextJob = workflow.indexOf("\n  ", uploadIndex + 1);
const ends = [nextStep, nextJob].filter((value) => value >= 0);
const stepEnd = ends.length ? Math.min(...ends) : workflow.length;
if (stepStart < 0) fail("diagnostic upload must have an explicit step name");
const block = workflow.slice(stepStart, stepEnd);
if (!/^      - name: Upload Android instrumentation diagnostics$/m.test(block)) {
  fail("the only upload must remain the Android instrumentation diagnostics step");
}
if (!/^\s+name:\s*android-instrumentation-diagnostics\s*$/m.test(block)) {
  fail("the diagnostic artifact name must remain explicit and non-installable");
}
if (/\.apk\b|\.exe\b|dist\/|outputs\/apk/i.test(block)) {
  fail("CI must never publish Android APKs or Windows installers as PR artifacts");
}
const allowedDiagnostics = [
  "android-instrumentation-logcat.txt",
  "android-keystore-device-report.txt",
  "android-device-props.txt",
  "android-device-info.txt",
  "android-instrumentation-diagnostics/",
  "apps/android-kotlin/app/build/reports/androidTests/connected/debug/",
  "apps/android-kotlin/app/build/outputs/androidTest-results/connected/debug/",
];
const pathSection = block.split(/^\s+path:\s*\|\s*$/m)[1] ?? "";
const paths = pathSection.split("\n").map((line) => line.trim()).filter(Boolean);
if (!paths.length || paths.some((value) => !allowedDiagnostics.includes(value))) {
  fail("upload paths must contain diagnostic logs/reports only: " + paths.join(", "));
}
console.log("CI artifact policy is valid: only non-installable Android instrumentation diagnostics are uploaded.");
