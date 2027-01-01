import { createHash } from "node:crypto";
import { request as httpsRequest } from "node:https";
import type { TLSSocket } from "node:tls";

/** TLS test client; an optional expected fingerprint verifies the actual peer leaf certificate. */
export function fetchTls(input: string, init: RequestInit = {}, expectedFingerprint?: string | null): Promise<Response> {
  const url = new URL(input);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
    const request = httpsRequest(url, {
      method: init.method ?? "GET",
      headers,
      rejectUnauthorized: false,
      servername: "whalechat.local",
    }, (response) => {
      const peer = (response.socket as TLSSocket).getPeerCertificate();
      if (expectedFingerprint) {
        if (!peer.raw || createHash("sha256").update(peer.raw).digest("hex") !== expectedFingerprint.toLowerCase()) {
          response.destroy(new Error("TLS peer certificate fingerprint mismatch"));
          reject(new Error("TLS peer certificate fingerprint mismatch"));
          return;
        }
      }
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
      response.on("error", reject);
      response.on("end", () => {
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (value !== undefined) responseHeaders.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
        const status = response.statusCode ?? 500;
        resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), {
          status,
          headers: responseHeaders,
        }));
      });
    });
    request.on("error", reject);
    if (init.signal) {
      const abort = () => request.destroy(new Error("request aborted"));
      if (init.signal.aborted) abort();
      else init.signal.addEventListener("abort", abort, { once: true });
    }
    const body = init.body;
    if (typeof body === "string" || Buffer.isBuffer(body) || body instanceof Uint8Array) request.end(body);
    else request.end();
  });
}
