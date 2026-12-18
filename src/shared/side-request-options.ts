import type { SimpleStreamOptions } from "@earendil-works/pi-ai";

interface ProviderModelDescriptor {
	readonly api?: string;
	readonly baseUrl?: string;
}

const URI_SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\//i;

/*
 * Stateful CLI/daemon conversation transports (such as pi-agy-provider's agy://local-stream-json)
 * maintain a single live server/daemon conversation per session rather than a stateless HTTP
 * prefix cache. Appending a side prompt without isolation mutates the live conversation history,
 * whereas isolating it cold-starts a fresh conversation without reusing the prompt cache.
 */
function isStatefulConversationTransport(model: ProviderModelDescriptor): boolean {
	if (typeof model.api === "string" && model.api.startsWith("antigravity-")) {
		return true;
	}
	if (typeof model.baseUrl !== "string") {
		return false;
	}
	const match = URI_SCHEME_RE.exec(model.baseUrl.trim());
	if (!match) {
		return false;
	}
	const scheme = match[1]!.toLowerCase();
	return scheme !== "http" && scheme !== "https";
}

export function canReusePrefixCacheForBackgroundSideRequest(
	model: ProviderModelDescriptor,
): boolean {
	return !isStatefulConversationTransport(model);
}

export function buildSideRequestStreamOptions(
	model: ProviderModelDescriptor,
	options: SimpleStreamOptions,
): SimpleStreamOptions {
	if (isStatefulConversationTransport(model)) {
		const { sessionId: _omittedSessionId, ...rest } = options;
		return {
			...rest,
			cacheRetention: "none",
			disableContinuation: true,
		};
	}
	return {
		...options,
		disableContinuation: true,
	};
}
