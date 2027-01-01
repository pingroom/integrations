const TOKEN_URL = "https://api.revenuecat.com/oauth2/token";
const CLIENT_ID = "https://pingroom.io/oauth/revenuecat/client.json";
const SCOPE_PROJECTS = "project_configuration:projects:read";
const SCOPE_METRICS = "charts_metrics:overview:read";

function validToken(value: unknown, prefix: "atk_" | "rtk_"): value is string {
  return typeof value === "string" && value.startsWith(prefix) && value.length <= 8192
    && /^[A-Za-z0-9._~+/-]+=*$/.test(value.slice(prefix.length));
}

async function readPair(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 32_768) throw new Error();
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Caller must serialize per connection and atomically persist the newest pair before use. */
export async function refreshRevenueCat(
  { clientId, refreshToken }: { clientId: string; refreshToken: string },
  fetcher: typeof fetch = fetch,
): Promise<{ accessToken: string; refreshToken: string; expiresAt: number }> {
  try {
    if (clientId !== CLIENT_ID || !validToken(refreshToken, "rtk_")) throw new Error();
    const issuedAt = Math.floor(Date.now() / 1000);
    const response = await fetcher(TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 200 || response.redirected || (response.url && response.url !== TOKEN_URL)
        || response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      await response.body?.cancel().catch(() => {});
      throw new Error();
    }
    const pair = await readPair(response);
    const scopes = typeof pair.scope === "string" ? pair.scope.trim().split(/ +/) : [];
    if ("error" in pair || typeof pair.token_type !== "string" || pair.token_type.toLowerCase() !== "bearer"
        || !validToken(pair.access_token, "atk_") || !validToken(pair.refresh_token, "rtk_")
        || pair.refresh_token === refreshToken || scopes.length !== 2
        || !scopes.includes(SCOPE_PROJECTS) || !scopes.includes(SCOPE_METRICS)
        || typeof pair.expires_in !== "number" || pair.expires_in <= 0
        || !Number.isSafeInteger(pair.expires_in) || !Number.isSafeInteger(issuedAt + pair.expires_in)) {
      throw new Error();
    }
    return { accessToken: pair.access_token, refreshToken: pair.refresh_token, expiresAt: issuedAt + pair.expires_in };
  } catch {
    // A response or network exception can include credentials. Never echo either.
    throw new Error("RevenueCat token refresh failed");
  }
}
