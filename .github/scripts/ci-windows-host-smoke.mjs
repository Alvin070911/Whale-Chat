import { createHash, X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(tmpdir(), "whalechat-packaged-host-"));
const activeChildren = new Set();
const bundle = path.resolve("build/WhaleChat-win32-x64/resources/host.mjs");
if (!existsSync(bundle)) throw new Error("Packaged Host bundle is missing: " + bundle);

function startHost() {
  const child = spawn(process.execPath, [bundle], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      WHALE_DATA_DIR: root,
      WHALE_WS_PORT: "0",
      WHALE_MEDIA_PORT: "0",
      WHALE_API_PORT: "0",
      WHALE_NO_BRIDGE: "1",
      WHALE_LOG_STDERR: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  activeChildren.add(child);
  child.once("exit", () => activeChildren.delete(child));
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  return { child, get stdout() { return stdout; }, get stderr() { return stderr; } };
}

async function waitReady(processInfo, timeoutMs = 30_000) {
  const { child } = processInfo;
  return await new Promise((resolve, reject) => {
    let consumed = 0;
    const timer = setTimeout(() => reject(new Error("Packaged Host did not become ready. stderr: " + processInfo.stderr)), timeoutMs);
    const inspect = () => {
      const lines = processInfo.stdout.slice(consumed).split("\n");
      consumed = processInfo.stdout.length;
      for (const line of lines) {
        try {
          const value = JSON.parse(line);
          if (value.ready === true && value.state === "running") {
            clearTimeout(timer);
            resolve(value);
            return;
          }
          if (value.ready === true && value.state === "failed") {
            clearTimeout(timer);
            reject(new Error("Packaged Host reported failed startup: " + String(value.error ?? "unknown error")));
            return;
          }
        } catch { /* wait for a complete JSON line */ }
      }
    };
    child.stdout.on("data", inspect);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("Packaged Host exited before ready (code " + code + "). stdout: " + processInfo.stdout + " stderr: " + processInfo.stderr));
    });
    inspect();
  });
}

async function waitExit(child, timeoutMs = 12_000) {
  if (child.exitCode !== null) return child.exitCode;
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Packaged Host did not exit after SIGTERM")), timeoutMs);
    child.once("exit", (code) => { clearTimeout(timer); resolve(code); });
    child.kill("SIGTERM");
  });
}

async function expectStartupFailure(processInfo, timeoutMs = 15_000) {
  const { child } = processInfo;
  await new Promise((resolve, reject) => {
    let observedFailedState = false;
    const hasFailedState = () => processInfo.stdout.split("\\n").some((line) => {
      try {
        const value = JSON.parse(line);
        return value.ready === true && value.state === "failed" && Boolean(value.error);
      } catch { return false; }
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Host did not fail closed with an incomplete TLS identity"));
    }, timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      observedFailedState ||= hasFailedState();
      if (observedFailedState || code !== 0) resolve(undefined);
      else reject(new Error("Host accepted an incomplete TLS identity"));
    });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    const inspect = () => {
      for (const line of processInfo.stdout.split("\\n")) {
        try {
          const value = JSON.parse(line);
          if (value.ready === true && value.state === "running") {
            clearTimeout(timer);
            child.kill();
            reject(new Error("Host became running with an incomplete TLS identity"));
            return;
          }
          if (value.ready === true && value.state === "failed" && value.error) {
            observedFailedState = true;
            // A failed Host may naturally exit with code 0 because no listeners
            // were opened; if it remains alive, terminate it cleanly.
            if (child.exitCode === null) child.kill("SIGTERM");
            return;
          }
        } catch { /* ignore non-JSON output */ }
      }
    };
    child.stdout.on("data", inspect);
  });
}

function get(url, headers = {}) {
  const target = new URL(url);
  const transport = target.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const request = transport(target, {
      headers,
      ...(target.protocol === "https:" ? { rejectUnauthorized: false, servername: "whalechat.local" } : {}),
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({
        status: response.statusCode ?? 500,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.once("error", reject);
    request.end();
  });
}

function fingerprint() {
  const cert = new X509Certificate(readFileSync(path.join(root, "host-tls.cert.pem")));
  return createHash("sha256").update(cert.raw).digest("hex");
}

try {
  const firstProcess = startHost();
  const first = await waitReady(firstProcess);
  if (first.state !== "running" || !first.ws || !first.media || !first.api) {
    throw new Error("Packaged Host returned invalid listener state: " + JSON.stringify(first));
  }
  const firstFingerprint = fingerprint();
  const token = readFileSync(path.join(root, "api-token"), "utf8");
  const ws = await get("https://127.0.0.1:" + first.ws + "/");
  const media = await get("https://127.0.0.1:" + first.media + "/ping");
  const denied = await get("http://127.0.0.1:" + first.api + "/health");
  const allowed = await get("http://127.0.0.1:" + first.api + "/health", { "x-whale-token": token });
  if (ws.status !== 200 || ws.body !== "whalechat-ws") throw new Error("Packaged WSS listener smoke failed");
  if (media.status !== 200 || media.body !== "whalechat-media") throw new Error("Packaged HTTPS media listener smoke failed");
  if (denied.status !== 401 || allowed.status !== 200) throw new Error("Packaged loopback API authentication smoke failed");

  const rotatedResponse = await get("http://127.0.0.1:" + first.api + "/security/api-token/rotate", { "x-whale-token": token });
  // Rotation is POST-only; issue the authenticated POST separately below.
  const rotate = await new Promise((resolve, reject) => {
    const request = httpRequest("http://127.0.0.1:" + first.api + "/security/api-token/rotate", {
      method: "POST",
      headers: { "x-whale-token": token },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({ status: response.statusCode ?? 500, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.once("error", reject);
    request.end();
  });
  if (rotatedResponse.status !== 404 || rotate.status !== 200) throw new Error("Packaged API token rotation smoke failed");
  const rotatedToken = JSON.parse(rotate.body).token;
  if (!/^[a-f0-9]{48}$/.test(rotatedToken) || readFileSync(path.join(root, "api-token"), "utf8") !== rotatedToken) {
    throw new Error("Rotated API token was not durably persisted");
  }
  if ((await get("http://127.0.0.1:" + first.api + "/health", { "x-whale-token": token })).status !== 401) {
    throw new Error("Previous API token remained valid after rotation");
  }
  if ((await get("http://127.0.0.1:" + first.api + "/health", { "x-whale-token": rotatedToken })).status !== 200) {
    throw new Error("Rotated API token was not accepted");
  }
  await waitExit(firstProcess.child);

  const restartedProcess = startHost();
  const restarted = await waitReady(restartedProcess);
  if (fingerprint() !== firstFingerprint) throw new Error("TLS certificate fingerprint changed across restart");
  await waitExit(restartedProcess.child);

  // A partial identity must fail closed rather than silently minting a new pin.
  unlinkSync(path.join(root, "host-tls.key.pem"));
  await expectStartupFailure(startHost());

  // Explicitly removing both files is the documented rotation operation.
  unlinkSync(path.join(root, "host-tls.cert.pem"));
  const rotatedProcess = startHost();
  await waitReady(rotatedProcess);
  if (fingerprint() === firstFingerprint) throw new Error("Explicit TLS rotation did not change the certificate fingerprint");
  await waitExit(rotatedProcess.child);
  process.stdout.write("Packaged Host smoke passed: WSS/HTTPS, loopback API auth, token rotation, TLS persistence, fail-closed loss and explicit certificate rotation.\n");
} finally {
  for (const child of activeChildren) child.kill();
  await new Promise((resolve) => setTimeout(resolve, 250));
  rmSync(root, { recursive: true, force: true });
}
