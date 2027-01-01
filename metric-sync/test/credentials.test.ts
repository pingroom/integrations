import { generateKeyPairSync } from "node:crypto";
import common from "oci-common";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCredentialVault,
  createOracleKeyManager,
  type Envelope,
  type KeyManager,
} from "../src/credentials/index.js";

const binding = { ownerId: "member-01", connectionId: "connection-01", provider: "revenuecat" };
const token = "demo-key-local-test-only";
const endpoint = "https://samplevault-crypto.kms.eu-frankfurt-1.oraclecloud.com";
const keyId = "ocid1.key.oc1.eu-frankfurt-1.examplekey";

// Deliberately ignores binding so these tests also exercise local AEAD independently of OCI.
function fakeManager() {
  const keys = new Map<string, Uint8Array>();
  const wrap = vi.fn<KeyManager["wrap"]>(async (key) => {
    const id = "wrapped-" + keys.size;
    keys.set(id, key.slice());
    return id;
  });
  const unwrap = vi.fn<KeyManager["unwrap"]>(async (id) => {
    const key = keys.get(id);
    if (!key) throw new Error("Unknown key");
    return key.slice();
  });
  return { wrap, unwrap, keys };
}

describe("metric credentials", () => {
  it("creates a new data key and nonce per seal, persists only ciphertext, and clears temporary keys", async () => {
    const kms = fakeManager();
    const vault = createCredentialVault(kms);
    const first = await vault.seal(binding, token);
    const second = await vault.seal(binding, token);
    expect(Object.keys(first).sort()).toEqual(["ciphertext", "nonce", "version", "wrappedKey"]);
    expect(first.nonce).not.toEqual(second.nonce);
    expect(first.ciphertext).not.toEqual(second.ciphertext);
    expect(kms.keys.get(first.wrappedKey)).not.toEqual(kms.keys.get(second.wrappedKey));
    expect(JSON.stringify(first)).not.toContain(token);
    expect(kms.wrap.mock.calls[0]![0]).toEqual(new Uint8Array(32));
    expect(await vault.open(binding, JSON.parse(JSON.stringify(first)))).toBe(token);
    expect(await kms.unwrap.mock.results[0]!.value).toEqual(new Uint8Array(32));
  });

  it("rejects a different owner, connection, provider, data key, ciphertext or nonce", async () => {
    const vault = createCredentialVault(fakeManager());
    const a = await vault.seal(binding, token);
    const b = await vault.seal(binding, token);
    for (const field of ["ownerId", "connectionId", "provider"] as const) {
      await expect(vault.open({ ...binding, [field]: "other" }, a)).rejects.toThrow("Credential decryption failed");
    }
    for (const field of ["wrappedKey", "ciphertext", "nonce"] as const) {
      await expect(vault.open(binding, { ...a, [field]: b[field] })).rejects.toThrow("Credential decryption failed");
    }
  });

  it("rejects missing and malformed input before requesting any key operations", async () => {
    const kms = fakeManager();
    const vault = createCredentialVault(kms);
    for (const credential of ["", "  ", "a".repeat(16_385)]) {
      await expect(vault.seal(binding, credential)).rejects.toThrow("Credential encryption failed");
    }
    await expect(vault.seal({ ...binding, ownerId: "" }, token)).rejects.toThrow();
    expect(kms.wrap).not.toHaveBeenCalled();
    const envelope = await vault.seal(binding, token);
    for (const patch of [{ version: 2 }, { wrappedKey: "" }, { nonce: "!" }, { ciphertext: envelope.ciphertext + "!" }]) {
      await expect(vault.open(binding, { ...envelope, ...patch } as Envelope)).rejects.toThrow();
    }
    expect(kms.unwrap).not.toHaveBeenCalled();
  });

  it("never falls back or leaks KMS errors", async () => {
    const kms = fakeManager();
    const vault = createCredentialVault(kms);
    kms.wrap.mockRejectedValueOnce(new Error(token));
    await expect(vault.seal(binding, token)).rejects.toEqual(new Error("Credential encryption failed"));
    expect(kms.wrap.mock.calls[0]![0]).toEqual(new Uint8Array(32));
    const envelope = await vault.seal(binding, token);
    kms.unwrap.mockRejectedValueOnce(new Error(token));
    await expect(vault.open(binding, envelope)).rejects.toEqual(new Error("Credential decryption failed"));
  });
});

describe("Oracle KMS", () => {
  // Ephemeral local signer exercises the OCI SDK without a user profile or any network traffic.
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const authenticationDetailsProvider = new common.SimpleAuthenticationDetailsProvider(
    "tenant", "member", "fingerprint", privateKey.export({ format: "pem", type: "pkcs8" }).toString(), null,
  );
  const settings = { endpoint, keyId, authenticationDetailsProvider };
  afterEach(() => { vi.unstubAllGlobals(); });

  it("requires explicit auth, a Frankfurt key and the exact HTTPS cryptographic endpoint", () => {
    for (const url of [
      endpoint + ".example.org", endpoint + "?query=1", endpoint + "/path", endpoint.replace("https", "http"),
      endpoint.replace("eu-frankfurt-1", "us-ashburn-1"), endpoint.replace("crypto", "management"),
    ]) {
      expect(() => createOracleKeyManager({ ...settings, endpoint: url })).toThrow("Invalid Oracle KMS configuration");
    }
    expect(() => createOracleKeyManager({ ...settings, keyId: "ocid1.key.oc1.iad.examplekey" })).toThrow();
    expect(() => createOracleKeyManager({ ...settings, authenticationDetailsProvider: undefined! })).toThrow();
  });

  it("signs both OCI calls with the same binding and sends only the data key for encryption", async () => {
    let plaintext: string;
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      if (url.endsWith("/encrypt")) {
        plaintext = request.plaintext;
        return Response.json({ ciphertext: "example-wrapped-key" });
      }
      return Response.json({ plaintext, plaintextChecksum: "checksum" });
    });
    vi.stubGlobal("fetch", fetch);
    const manager = createOracleKeyManager(settings);
    try {
      const vault = createCredentialVault(manager);
      const envelope = await vault.seal(binding, token);
      expect(await vault.open(binding, envelope)).toBe(token);
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        endpoint + "/20180608/encrypt", endpoint + "/20180608/decrypt",
      ]);
      const [encrypt, decrypt] = fetch.mock.calls.map(([, init]) => {
        expect(init.redirect).toBe("error");
        expect(new Headers(init.headers).has("authorization")).toBe(true);
        expect(String(init.body)).not.toContain(token);
        expect(String(init.body)).not.toContain(binding.ownerId);
        return JSON.parse(String(init.body));
      });
      expect(Buffer.from(encrypt.plaintext, "base64")).toHaveLength(32);
      expect(encrypt).toMatchObject({
        keyId, encryptionAlgorithm: "AES_256_GCM", associatedData: { binding: expect.any(String) },
      });
      expect(decrypt).toEqual({
        keyId, encryptionAlgorithm: "AES_256_GCM", associatedData: encrypt.associatedData, ciphertext: envelope.wrappedKey,
      });
      expect(fetch.mock.calls[0]![1].signal).not.toBe(fetch.mock.calls[1]![1].signal);
    } finally {
      manager.close();
    }
  });
});
