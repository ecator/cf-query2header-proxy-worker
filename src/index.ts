export interface TargetLookup {
	get(key: string): Promise<string | null>;
}

export type FetchLike = (request: Request) => Promise<Response>;

export interface ProxyDependencies {
	kv: TargetLookup;
	fetcher: FetchLike;
}

const INVALID_TARGET_HOST_PATTERN = /[/?#@\s]/;
const OAUTH_PROTECTED_RESOURCE_PREFIX = "/.well-known/oauth-protected-resource";

export async function lookupTargetHost(requestUrl: URL, kv: TargetLookup): Promise<string | null> {
	if (requestUrl.host !== requestUrl.hostname) {
		const hostMatch = await kv.get(requestUrl.host);
		if (hostMatch !== null) {
			return hostMatch;
		}
	}
	return kv.get(requestUrl.hostname);
}

export function buildTargetUrl(requestUrl: URL, rawTargetHost: string): URL | null {
	const targetHost = rawTargetHost.trim();
	if (targetHost === "" || INVALID_TARGET_HOST_PATTERN.test(targetHost)) {
		return null;
	}

	try {
		const targetUrl = new URL(`${requestUrl.protocol}//${targetHost}`);
		if (
			targetUrl.username !== "" ||
			targetUrl.password !== "" ||
			targetUrl.pathname !== "/" ||
			targetUrl.search !== "" ||
			targetUrl.hash !== ""
		) {
			return null;
		}
		targetUrl.pathname = requestUrl.pathname;
		return targetUrl;
	} catch {
		return null;
	}
}

export function encodeBasicAuth(username: string, password: string): string {
	const decodedUsername = decodeURIComponent(username);
	const decodedPassword = decodeURIComponent(password);
	const bytes = new TextEncoder().encode(`${decodedUsername}:${decodedPassword}`);
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCodePoint(byte);
	}
	return `Basic ${btoa(binary)}`;
}

export function buildForwardedHeaders(originalHeaders: Headers, requestUrl: URL): Headers {
	const headers = new Headers(originalHeaders);

	if ((requestUrl.username !== "" || requestUrl.password !== "") && !headers.has("authorization")) {
		headers.set("authorization", encodeBasicAuth(requestUrl.username, requestUrl.password));
	}

	const appliedQueryHeaders = new Set<string>();

	for (const [key, value] of requestUrl.searchParams.entries()) {
		const normalizedKey = key.toLowerCase();
		if (normalizedKey === "host") {
			continue;
		}
		if (appliedQueryHeaders.has(normalizedKey)) {
			headers.append(key, value);
		} else {
			headers.set(key, value);
			appliedQueryHeaders.add(normalizedKey);
		}
	}

	headers.delete("host");
	return headers;
}

export async function handleProxyRequest(
	request: Request,
	deps: ProxyDependencies,
): Promise<Response> {
	const requestUrl = new URL(request.url);
	if (requestUrl.pathname.startsWith(OAUTH_PROTECTED_RESOURCE_PREFIX)) {
		return new Response("Not Found", {
			status: 404,
		});
	}

	const rawTargetHost = await lookupTargetHost(requestUrl, deps.kv);
	if (rawTargetHost === null) {
		return new Response(`No target host configured for ${requestUrl.hostname}`, {
			status: 404,
		});
	}

	const targetUrl = buildTargetUrl(requestUrl, rawTargetHost);
	if (targetUrl === null) {
		console.error(`Invalid target host configured for ${requestUrl.hostname}: ${rawTargetHost}`);
		return new Response("Invalid target host configuration", {
			status: 502,
		});
	}

	let headers: Headers;
	try {
		headers = buildForwardedHeaders(request.headers, requestUrl);
	} catch (error) {
		console.warn(`Invalid header derived from request URL for ${requestUrl.hostname}:`, error);
		return new Response("Invalid request URL credentials or query parameter for HTTP header", {
			status: 400,
		});
	}

	const hasBody = request.method !== "GET" && request.method !== "HEAD";
	const init: RequestInit = {
		method: request.method,
		headers,
	};
	if (hasBody) {
		init.body = request.body;
	}
	const upstreamRequest = new Request(targetUrl, init);

	try {
		return await deps.fetcher(upstreamRequest);
	} catch (error) {
		console.error(`Failed to forward request to ${targetUrl.href}:`, error);
		return new Response("Bad Gateway", {
			status: 502,
		});
	}
}

export default {
	fetch(request, env) {
		return handleProxyRequest(request, {
			kv: env.KV,
			fetcher: (upstreamRequest) => globalThis.fetch(upstreamRequest),
		});
	},
} satisfies ExportedHandler<Env>;
