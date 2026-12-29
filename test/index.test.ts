import { reset } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	buildForwardedHeaders,
	buildTargetUrl,
	encodeBasicAuth,
	handleProxyRequest,
	lookupTargetHost,
} from "../src/index.ts";
import type { FetchLike, TargetLookup } from "../src/index.ts";

function createFailingFetcher(): Promise<Response> {
	return Promise.reject(new Error("upstream unreachable"));
}

function createMemoryKv(entries: Record<string, string>): TargetLookup {
	const store = new Map<string, string>(Object.entries(entries));
	return {
		get(key: string): Promise<string | null> {
			return Promise.resolve(store.get(key) ?? null);
		},
	};
}

describe("lookupTargetHost", () => {
	it("looks up hostname for default-port HTTPS requests", async () => {
		const kv = createMemoryKv({
			"domain1.example.com": "target1.example.com",
		});

		const result = await lookupTargetHost(
			new URL("https://domain1.example.com/mcp?x-api-key=secret"),
			kv,
		);

		expect(result).toBe("target1.example.com");
	});

	it("falls back from host:port to hostname for localhost dev URLs", async () => {
		const kv = createMemoryKv({
			localhost: "mxapi.eastmoney.com",
		});

		const result = await lookupTargetHost(
			new URL("http://localhost:5173/mcp?x-api-key=secret"),
			kv,
		);

		expect(result).toBe("mxapi.eastmoney.com");
	});

	it("prefers exact host:port entry over hostname when both exist", async () => {
		const kv = createMemoryKv({
			"localhost:5173": "specific.example.com",
			localhost: "fallback.example.com",
		});

		const result = await lookupTargetHost(new URL("http://localhost:5173/mcp"), kv);

		expect(result).toBe("specific.example.com");
	});

	it("returns null when no mapping exists", async () => {
		const kv = createMemoryKv({});

		const result = await lookupTargetHost(new URL("https://unknown.example.com/mcp"), kv);

		expect(result).toBeNull();
	});
});

describe("buildTargetUrl", () => {
	it("preserves https schema and pathname while dropping query string", () => {
		const target = buildTargetUrl(
			new URL("https://domain1.example.com/mcp/v1?x-api-key=abc&foo=bar"),
			"target1.example.com",
		);

		expect(target?.href).toBe("https://target1.example.com/mcp/v1");
	});

	it("preserves http schema and drops incoming local port", () => {
		const target = buildTargetUrl(
			new URL("http://localhost:5173/mcp?x-api-key=xxxx"),
			"mxapi.eastmoney.com",
		);

		expect(target?.href).toBe("http://mxapi.eastmoney.com/mcp");
	});

	it("supports target host with explicit port and trims whitespace", () => {
		const target = buildTargetUrl(
			new URL("http://localhost:5173/sse?x-api-key=1"),
			"  127.0.0.1:8080  ",
		);

		expect(target?.href).toBe("http://127.0.0.1:8080/sse");
	});

	it("keeps target host intact when request pathname starts with double slash", () => {
		const target = buildTargetUrl(
			new URL("https://domain1.example.com//evil.example.com/mcp"),
			"target1.example.com",
		);

		expect(target?.host).toBe("target1.example.com");
		expect(target?.pathname).toBe("//evil.example.com/mcp");
	});

	it("strips userinfo from request URL when building target URL", () => {
		const target = buildTargetUrl(
			new URL("https://user:pass@domain1.example.com/mcp?x-api-key=abc"),
			"target1.example.com",
		);

		expect(target?.href).toBe("https://target1.example.com/mcp");
		expect(target?.username).toBe("");
		expect(target?.password).toBe("");
	});

	it("rejects empty or malformed target hosts", () => {
		const requestUrl = new URL("https://domain1.example.com/mcp");

		expect(buildTargetUrl(requestUrl, "")).toBeNull();
		expect(buildTargetUrl(requestUrl, "   ")).toBeNull();
		expect(buildTargetUrl(requestUrl, "https://target1.example.com")).toBeNull();
		expect(buildTargetUrl(requestUrl, "target1.example.com/path")).toBeNull();
		expect(buildTargetUrl(requestUrl, "target1.example.com?a=1")).toBeNull();
		expect(buildTargetUrl(requestUrl, "target1.example.com#hash")).toBeNull();
		expect(buildTargetUrl(requestUrl, "user:pass@target1.example.com")).toBeNull();
		expect(buildTargetUrl(requestUrl, "target1.example.com:99999")).toBeNull();
	});
});

describe("encodeBasicAuth", () => {
	it("encodes ASCII, percent-encoded, and UTF-8 credentials as Basic Auth", () => {
		expect(encodeBasicAuth("user", "pass")).toBe("Basic dXNlcjpwYXNz");
		expect(encodeBasicAuth("user%40org", "p%3Ass")).toBe(`Basic ${btoa("user@org:p:ss")}`);
		expect(encodeBasicAuth("user", "")).toBe("Basic dXNlcjo=");
		expect(encodeBasicAuth("", "pass")).toBe("Basic OnBhc3M=");

		const utf8Header = encodeBasicAuth(encodeURIComponent("用户"), encodeURIComponent("密码"));
		expect(utf8Header.startsWith("Basic ")).toBe(true);
		const decoded = new TextDecoder().decode(
			Uint8Array.from(atob(utf8Header.slice("Basic ".length)), (char) => char.charCodeAt(0)),
		);
		expect(decoded).toBe("用户:密码");
	});
});

describe("buildForwardedHeaders", () => {
	it("converts URL-encoded query parameters to headers and strips Host", () => {
		const original = new Headers({
			Host: "domain1.example.com",
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		});
		const requestUrl = new URL(
			"https://domain1.example.com/mcp?x-api-key=xxxxxx&Authorization=Bearer%20token%2B123&host=evil.example.com",
		);

		const forwarded = buildForwardedHeaders(original, requestUrl);

		expect(forwarded.get("host")).toBeNull();
		expect(forwarded.get("content-type")).toBe("application/json");
		expect(forwarded.get("accept")).toBe("application/json, text/event-stream");
		expect(forwarded.get("x-api-key")).toBe("xxxxxx");
		expect(forwarded.get("authorization")).toBe("Bearer token+123");
	});

	it("overrides existing request header and appends repeated query keys", () => {
		const original = new Headers({
			"x-api-key": "old-key",
			"x-tag": "from-header",
		});
		const requestUrl = new URL("https://domain1.example.com/mcp?x-api-key=new-key&x-tag=a&x-tag=b");

		const forwarded = buildForwardedHeaders(original, requestUrl);

		expect(forwarded.get("x-api-key")).toBe("new-key");
		expect(forwarded.get("x-tag")).toBe("a, b");
	});

	it("converts URL userinfo credentials to Authorization Basic header", () => {
		const original = new Headers({ "content-type": "application/json" });
		const requestUrl = new URL(
			"https://user%40org:p%3Ass@domain1.example.com/mcp?x-api-key=secret",
		);

		const forwarded = buildForwardedHeaders(original, requestUrl);

		expect(forwarded.get("authorization")).toBe(`Basic ${btoa("user@org:p:ss")}`);
		expect(forwarded.get("x-api-key")).toBe("secret");
		expect(forwarded.get("content-type")).toBe("application/json");
	});

	it("preserves existing Authorization header over URL userinfo and lets query override both", () => {
		const withAuthHeader = buildForwardedHeaders(
			new Headers({ authorization: "Basic ZXhpc3Rpbmc6YXV0aA==" }),
			new URL("https://user:pass@domain1.example.com/mcp"),
		);
		expect(withAuthHeader.get("authorization")).toBe("Basic ZXhpc3Rpbmc6YXV0aA==");

		const withAuthQuery = buildForwardedHeaders(
			new Headers(),
			new URL("https://user:pass@domain1.example.com/mcp?Authorization=Bearer%20from-query"),
		);
		expect(withAuthQuery.get("authorization")).toBe("Bearer from-query");
	});
});

describe("handleProxyRequest", () => {
	it("forwards HTTPS request with query parameters converted to headers", async () => {
		const capturedRequests: Array<Request> = [];
		const fetcher: FetchLike = (upstreamRequest) => {
			capturedRequests.push(upstreamRequest);
			return Promise.resolve(
				new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);
		};

		const response = await handleProxyRequest(
			new Request("https://domain1.example.com/mcp?x-api-key=xxxxxx", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"mcp-session-id": "session-1",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
			}),
			{
				kv: createMemoryKv({ "domain1.example.com": "target1.example.com" }),
				fetcher,
			},
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		expect(capturedRequests).toHaveLength(1);

		const forwarded = capturedRequests[0];
		expect(forwarded?.url).toBe("https://target1.example.com/mcp");
		expect(forwarded?.method).toBe("POST");
		expect(forwarded?.headers.get("x-api-key")).toBe("xxxxxx");
		expect(forwarded?.headers.get("mcp-session-id")).toBe("session-1");
		expect(forwarded?.headers.get("content-type")).toBe("application/json");
		expect(await forwarded?.json()).toEqual({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
		});
	});

	it("preserves HTTP schema for local requests and handles GET without body", async () => {
		const capturedRequests: Array<Request> = [];
		const fetcher: FetchLike = (upstreamRequest) => {
			capturedRequests.push(upstreamRequest);
			return Promise.resolve(
				new Response("data: hello\n\n", {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
			);
		};

		const response = await handleProxyRequest(
			new Request("http://localhost:5173/mcp?x-api-key=xxxx", {
				method: "GET",
				headers: { accept: "text/event-stream" },
			}),
			{
				kv: createMemoryKv({ localhost: "mxapi.eastmoney.com" }),
				fetcher,
			},
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("text/event-stream");
		expect(await response.text()).toBe("data: hello\n\n");
		expect(capturedRequests).toHaveLength(1);
		expect(capturedRequests[0]?.url).toBe("http://mxapi.eastmoney.com/mcp");
		expect(capturedRequests[0]?.method).toBe("GET");
		expect(capturedRequests[0]?.headers.get("x-api-key")).toBe("xxxx");
		expect(capturedRequests[0]?.headers.get("accept")).toBe("text/event-stream");
	});

	it("forwards requests without query parameters and supports HEAD and DELETE", async () => {
		const capturedRequests: Array<Request> = [];
		const fetcher: FetchLike = (upstreamRequest) => {
			capturedRequests.push(upstreamRequest);
			return Promise.resolve(new Response(null, { status: 204 }));
		};
		const kv = createMemoryKv({ "domain1.example.com": "target1.example.com" });

		const headRes = await handleProxyRequest(
			new Request("https://domain1.example.com/mcp", { method: "HEAD" }),
			{ kv, fetcher },
		);
		const deleteRes = await handleProxyRequest(
			new Request("https://domain1.example.com/mcp?x-api-key=k1", {
				method: "DELETE",
				headers: { "mcp-session-id": "session-2" },
			}),
			{ kv, fetcher },
		);

		expect(headRes.status).toBe(204);
		expect(deleteRes.status).toBe(204);
		expect(capturedRequests).toHaveLength(2);
		expect(capturedRequests[0]?.method).toBe("HEAD");
		expect(capturedRequests[0]?.url).toBe("https://target1.example.com/mcp");
		expect(capturedRequests[1]?.method).toBe("DELETE");
		expect(capturedRequests[1]?.headers.get("x-api-key")).toBe("k1");
		expect(capturedRequests[1]?.headers.get("mcp-session-id")).toBe("session-2");
	});

	it("forwards Basic Auth from incoming Authorization header and from URL user:pass", async () => {
		const capturedRequests: Array<Request> = [];
		const fetcher: FetchLike = (upstreamRequest) => {
			capturedRequests.push(upstreamRequest);
			return Promise.resolve(new Response("ok", { status: 200 }));
		};
		const kv = createMemoryKv({ "domain1.example.com": "target1.example.com" });

		// Case 1: Standard HTTP client converts https://user:pass@domain into Authorization header
		const headerAuthRes = await handleProxyRequest(
			new Request("https://domain1.example.com/mcp?x-api-key=k1", {
				headers: { authorization: "Basic dXNlcjpwYXNz" },
			}),
			{ kv, fetcher },
		);
		expect(headerAuthRes.status).toBe(200);

		// Case 2: Request URL itself embeds user:pass@
		const urlAuthRequest = new Request("https://domain1.example.com/mcp?x-api-key=k2");
		Object.defineProperty(urlAuthRequest, "url", {
			value: "https://user:pass@domain1.example.com/mcp?x-api-key=k2",
		});
		const urlAuthRes = await handleProxyRequest(urlAuthRequest, { kv, fetcher });
		expect(urlAuthRes.status).toBe(200);

		expect(capturedRequests).toHaveLength(2);
		expect(capturedRequests[0]?.url).toBe("https://target1.example.com/mcp");
		expect(capturedRequests[0]?.headers.get("authorization")).toBe("Basic dXNlcjpwYXNz");
		expect(capturedRequests[0]?.headers.get("x-api-key")).toBe("k1");

		expect(capturedRequests[1]?.url).toBe("https://target1.example.com/mcp");
		expect(capturedRequests[1]?.headers.get("authorization")).toBe("Basic dXNlcjpwYXNz");
		expect(capturedRequests[1]?.headers.get("x-api-key")).toBe("k2");
	});

	it("blocks /.well-known/oauth-protected-resource* with 404 without querying KV or upstream", async () => {
		const kvGet = vi.fn<TargetLookup["get"]>().mockResolvedValue("target1.example.com");
		const fetcher = vi.fn<FetchLike>();

		const blockedUrls = [
			"https://domain1.example.com/.well-known/oauth-protected-resource",
			"https://domain1.example.com/.well-known/oauth-protected-resource/mcp",
			"https://domain1.example.com/.well-known/oauth-protected-resource/v1/mcp?x-api-key=123",
			"https://domain1.example.com/.well-known/oauth-protected-resource-extra",
		];

		for (const url of blockedUrls) {
			const response = await handleProxyRequest(new Request(url), {
				kv: { get: kvGet },
				fetcher,
			});
			expect(response.status).toBe(404);
		}

		expect(kvGet).not.toHaveBeenCalled();
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("still forwards other /.well-known/* paths", async () => {
		const capturedRequests: Array<Request> = [];
		const fetcher: FetchLike = (upstreamRequest) => {
			capturedRequests.push(upstreamRequest);
			return Promise.resolve(new Response("ok", { status: 200 }));
		};

		const response = await handleProxyRequest(
			new Request("https://domain1.example.com/.well-known/openid-configuration"),
			{
				kv: createMemoryKv({ "domain1.example.com": "target1.example.com" }),
				fetcher,
			},
		);

		expect(response.status).toBe(200);
		expect(capturedRequests).toHaveLength(1);
		expect(capturedRequests[0]?.url).toBe(
			"https://target1.example.com/.well-known/openid-configuration",
		);
	});

	it("returns 404 when host is not configured in KV", async () => {
		const fetcher = vi.fn<FetchLike>();

		const response = await handleProxyRequest(
			new Request("https://unconfigured.example.com/mcp?x-api-key=123"),
			{
				kv: createMemoryKv({}),
				fetcher,
			},
		);

		expect(response.status).toBe(404);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("returns 502 when configured KV target is invalid", async () => {
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const fetcher = vi.fn<FetchLike>();

		try {
			const response = await handleProxyRequest(
				new Request("https://broken.example.com/mcp?x-api-key=123"),
				{
					kv: createMemoryKv({ "broken.example.com": "https://target1.example.com/bad" }),
					fetcher,
				},
			);

			expect(response.status).toBe(502);
			expect(fetcher).not.toHaveBeenCalled();
		} finally {
			consoleErrorSpy.mockRestore();
		}
	});

	it("returns 400 when query parameter cannot be converted to a valid HTTP header", async () => {
		const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const fetcher = vi.fn<FetchLike>();

		try {
			const response = await handleProxyRequest(
				new Request("https://domain1.example.com/mcp?bad%20header=value"),
				{
					kv: createMemoryKv({ "domain1.example.com": "target1.example.com" }),
					fetcher,
				},
			);

			expect(response.status).toBe(400);
			expect(fetcher).not.toHaveBeenCalled();
		} finally {
			consoleWarnSpy.mockRestore();
		}
	});

	it("returns 400 when request URL userinfo has malformed percent-encoding", async () => {
		const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const fetcher = vi.fn<FetchLike>();

		try {
			const invalidAuthRequest = new Request("https://domain1.example.com/mcp");
			Object.defineProperty(invalidAuthRequest, "url", {
				value: "https://%ZZ:pass@domain1.example.com/mcp",
			});

			const response = await handleProxyRequest(invalidAuthRequest, {
				kv: createMemoryKv({ "domain1.example.com": "target1.example.com" }),
				fetcher,
			});

			expect(response.status).toBe(400);
			expect(fetcher).not.toHaveBeenCalled();
		} finally {
			consoleWarnSpy.mockRestore();
		}
	});

	it("returns 502 when upstream fetch fails", async () => {
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

		try {
			const response = await handleProxyRequest(
				new Request("https://domain1.example.com/mcp?x-api-key=123"),
				{
					kv: createMemoryKv({ "domain1.example.com": "target1.example.com" }),
					fetcher: createFailingFetcher,
				},
			);

			expect(response.status).toBe(502);
		} finally {
			consoleErrorSpy.mockRestore();
		}
	});
});

describe("Worker entrypoint integration", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		await reset();
	});

	it("reads target mapping from Workers KV and proxies via fetch", async () => {
		await env.KV.put("domain1.example.com", "target1.example.com");

		const captured: Array<Request> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
			captured.push(new Request(input, init));
			return Promise.resolve(
				new Response(JSON.stringify({ forwarded: true }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);
		});

		const response = await exports.default.fetch(
			"https://domain1.example.com/mcp?x-api-key=secret-token&x-client=gemini",
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ forwarded: true });
		expect(captured).toHaveLength(1);
		expect(captured[0]?.url).toBe("https://target1.example.com/mcp");
		expect(captured[0]?.headers.get("x-api-key")).toBe("secret-token");
		expect(captured[0]?.headers.get("x-client")).toBe("gemini");
	});

	it("matches localhost KV rule and keeps http schema for local dev URLs", async () => {
		await env.KV.put("localhost", "mxapi.eastmoney.com");

		const captured: Array<Request> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
			captured.push(new Request(input, init));
			return Promise.resolve(new Response("ok", { status: 200 }));
		});

		const response = await exports.default.fetch("http://localhost:5173/mcp?x-api-key=local-key");

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("ok");
		expect(captured).toHaveLength(1);
		expect(captured[0]?.url).toBe("http://mxapi.eastmoney.com/mcp");
		expect(captured[0]?.headers.get("x-api-key")).toBe("local-key");
	});

	it("returns 404 for /.well-known/oauth-protected-resource* even when host is configured in KV", async () => {
		await env.KV.put("domain1.example.com", "target1.example.com");
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		const response = await exports.default.fetch(
			"https://domain1.example.com/.well-known/oauth-protected-resource/mcp",
		);

		expect(response.status).toBe(404);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("returns 404 when KV has no mapping for the requested host", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		const response = await exports.default.fetch("https://missing.example.com/mcp");

		expect(response.status).toBe(404);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
