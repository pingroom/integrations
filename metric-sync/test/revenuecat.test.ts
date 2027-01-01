import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshRevenueCat } from "../src/credentials/revenuecat.js";

const clientId = "https://pingroom.io/oauth/revenuecat/client.json";
const grant = { clientId, refreshToken: "rtk_old-demo+test==" };
const pair = {
  access_token: "atk_current-demo",
  refresh_token: "rtk_next-demo",
  token_type: "Bearer",
  expires_in: 3600,
  scope: "charts_metrics:overview:read project_configuration:projects:read",
};
const failure = new Error("RevenueCat token refresh failed");

afterEach(() => { vi.useRealTimers(); });

describe("RevenueCat public client refresh", () => {
  it("submits only CIMD fields and returns the rotated pair and provider expiry in Unix seconds", async () => {
    vi.useFakeTimers().setSystemTime(1_850_000_000_123);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(pair));
    expect(await refreshRevenueCat(grant, fetcher)).toEqual({
      accessToken: pair.access_token, refreshToken: pair.refresh_token, expiresAt: 1_850_003_600,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://api.revenuecat.com/oauth2/token");
    expect(init).toMatchObject({ method: "POST", redirect: "error", credentials: "omit" });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init?.headers);
    expect(headers.has("Authorization")).toBe(false);
    expect(headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
      grant_type: "refresh_token", client_id: clientId, refresh_token: grant.refreshToken,
    });
  });

  it("rejects wrong credentials or another client before sending anything", async () => {
    const fetcher = vi.fn<typeof fetch>();
    for (const patch of [
      { clientId: "https://pingroom.io.other.example/oauth/revenuecat/client.json" },
      { clientId: clientId + "?other=client" }, { refreshToken: "atk_bad" }, { refreshToken: "rtk_bad\n" },
    ]) {
      await expect(refreshRevenueCat({ ...grant, ...patch }, fetcher)).rejects.toEqual(failure);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("requires both read scopes and rejects broader grants or a stale pair", async () => {
    for (const patch of [
      { scope: undefined }, { scope: "charts_metrics:overview:read" },
      { scope: pair.scope + " customer_information:customers:read" },
      { scope: pair.scope.replace("projects:read", "projects:read_write") },
      { access_token: "sk_broad" }, { refresh_token: grant.refreshToken },
      { refresh_token: undefined }, { token_type: "Basic" }, { error: "invalid_grant" },
      { expires_in: 0 }, { expires_in: 0.1 }, { expires_in: "3600" },
    ]) {
      const request = refreshRevenueCat(grant, async () => Response.json({ ...pair, ...patch }));
      await expect(request).rejects.toEqual(failure);
    }
  });

  it("does not follow redirects, retry lost responses or leak credentials in failures", async () => {
    const redirected = Response.json(pair);
    Object.defineProperty(redirected, "redirected", { value: true });
    const foreign = Response.json(pair);
    Object.defineProperty(foreign, "url", { value: "https://untrusted.example/oauth2/token" });
    for (const response of [
      redirected, foreign, Response.redirect("https://untrusted.example/", 307),
      Response.json({ error_description: grant.refreshToken }, { status: 400 }),
      Response.json(pair, { status: 401 }), new Response(JSON.stringify(pair)),
      Response.json({ ...pair, extra: "a".repeat(32_768) }),
      new Response("{", { headers: { "content-type": "application/json" } }),
    ]) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response);
      await expect(refreshRevenueCat(grant, fetcher)).rejects.toEqual(failure);
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
    const failed = vi.fn<typeof fetch>().mockRejectedValue(new Error(grant.refreshToken));
    await expect(refreshRevenueCat(grant, failed)).rejects.toEqual(failure);
    expect(failed).toHaveBeenCalledTimes(1);
  });
});
