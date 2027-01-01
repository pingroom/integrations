import { generateKeyPairSync } from "node:crypto";
import common from "oci-common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { provision } from "../src/credentials/provision.js";

const tenancy = "ocid1.tenancy.oc1..exampletenant";
const compartmentId = "ocid1.compartment.oc1..examplecompartment";
const displayName = "pingroom-metrics";
const vault = {
  compartmentId, displayName,
  id: "ocid1.vault.oc1.eu-frankfurt-1.samplevault",
  vaultType: "DEFAULT",
  lifecycleState: "ACTIVE",
  cryptoEndpoint: "https://samplevault-crypto.kms.eu-frankfurt-1.oraclecloud.com",
  managementEndpoint: "https://samplevault-management.kms.eu-frankfurt-1.oraclecloud.com",
};
const key = {
  compartmentId, displayName,
  id: "ocid1.key.oc1.eu-frankfurt-1.samplevault.examplekey",
  vaultId: vault.id,
  lifecycleState: "ENABLED",
  keyShape: { algorithm: "AES", length: 32 },
  protectionMode: "HSM",
  isAutoRotationEnabled: false,
};
const read = ["--config", "/fake/config", "--profile", "PINGROOM", "--tenancy", tenancy, "--compartment", compartmentId];
const apply = [...read, "--apply", "--free-tier-verified"];
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const operator = () => new common.SimpleAuthenticationDetailsProvider(
  tenancy, "member", "fingerprint", privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  null, common.Region.EU_FRANKFURT_1,
);

function network(...responses: Response[]) {
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected request");
    return response;
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("Frankfurt KMS provisioning", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("blocks ambiguous or unverified targets before contacting OCI", async () => {
    const fetch = network();
    await expect(provision([...read, "--apply"], operator)).rejects.toThrow("free HSM capacity");
    await expect(provision(read.slice(2), operator)).rejects.toThrow("absolute");
    await expect(provision(read.map((a) => a === compartmentId ? tenancy : a), operator)).rejects.toThrow("compartment");
    await expect(provision(apply.map((a) => a === tenancy ? tenancy + "other" : a), operator)).rejects.toThrow("tenancy");
    const auth = operator();
    auth.setRegion(common.Region.US_ASHBURN_1);
    await expect(provision(apply, () => auth)).rejects.toThrow("eu-frankfurt-1");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("performs read-only discovery by default", async () => {
    const fetch = network(Response.json([]), Response.json([vault]), Response.json([]));
    expect(await provision(read, operator)).toEqual({ status: "would-create-vault" });
    expect(await provision(read, operator)).toEqual({ status: "would-create-key" });
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "GET", "GET"]);
  });

  it("only creates a shared vault and HSM key, then reuses both on subsequent runs", async () => {
    const fetch = network(
      Response.json([]), Response.json(vault),
      Response.json([vault]), Response.json([]), Response.json(key),
      Response.json([], { headers: { "opc-next-page": "p2" } }), Response.json([vault]),
      Response.json([key]), Response.json(key),
    );
    expect(await provision(apply, operator)).toEqual({ status: "await-vault" });
    expect(await provision(apply, operator)).toEqual({ status: "await-key" });
    expect(await provision(apply, operator)).toEqual({
      status: "ready", endpoint: vault.cryptoEndpoint, vaultId: vault.id, keyId: key.id,
    });
    const writes = fetch.mock.calls.filter(([, init]) => init.method !== "GET");
    expect(writes.map(([url]) => url)).toEqual([
      "https://kms.eu-frankfurt-1.oraclecloud.com/20180608/vaults", vault.managementEndpoint + "/20180608/keys",
    ]);
    expect(writes.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
      { compartmentId, displayName, vaultType: "DEFAULT" },
      { compartmentId, displayName, protectionMode: "HSM", keyShape: key.keyShape, isAutoRotationEnabled: false },
    ]);
    for (const [, init] of writes) {
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("opc-retry-token")).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(fetch.mock.calls[6]![0]).toContain("page=p2");
  });

  it("never replaces a resource while creation is pending", async () => {
    const fetch = network(
      Response.json([{ ...vault, lifecycleState: "CREATING" }]),
      Response.json([vault]), Response.json([{ ...key, lifecycleState: "CREATING" }]),
    );
    expect(await provision(apply, operator)).toEqual({ status: "await-vault" });
    expect(await provision(apply, operator)).toEqual({ status: "await-key" });
    expect(fetch.mock.calls).toHaveLength(3);
  });

  it("fails closed on duplicate, incompatible or redirected resources", async () => {
    const fetch = network(
      Response.json([vault], { headers: { "opc-next-page": "next" } }), Response.json([vault]),
      Response.json([{ ...vault, vaultType: "VIRTUAL_PRIVATE" }]),
      Response.json([{ ...vault, managementEndpoint: "https://other.invalid" }]),
      Response.json([vault]), Response.json([key]), Response.json({ ...key, protectionMode: "SOFTWARE" }),
    );
    await expect(provision(apply, operator)).rejects.toThrow("Duplicate");
    await expect(provision(apply, operator)).rejects.toThrow("DEFAULT");
    await expect(provision(apply, operator)).rejects.toThrow("endpoints");
    await expect(provision(apply, operator)).rejects.toThrow("AES-256 HSM");
    expect(fetch.mock.calls.every(([, init]) => init.method === "GET")).toBe(true);
  });
});
