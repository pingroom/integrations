import { createHash } from "node:crypto";
import type { AuthenticationDetailsProvider } from "oci-common";
import oci from "oci-keymanagement";
import { context, type Binding, type KeyManager } from "./envelope.js";

interface OracleSettings {
  endpoint: string;
  keyId: string;
  authenticationDetailsProvider: AuthenticationDetailsProvider;
}

// The deployment pins the vault and master key. Never take either from a stored envelope.
export const FRANKFURT_CRYPTO = /^https:\/\/[a-z0-9]{1,56}-crypto\.kms\.eu-frankfurt-1\.oraclecloud\.com\/?$/;
export const FRANKFURT_KEY = /^ocid1\.key\.oc1\.(fra|eu-frankfurt-1)\.(?:[a-z0-9]{1,56}\.)?[a-z0-9]{8,255}$/;

export const clientConfiguration = {
  httpOptions: {
    redirect: "error",
    // The SDK copies these fetch options for each call. Give each request a fresh deadline.
    get signal() { return AbortSignal.timeout(10_000); },
  },
};

function associatedData(binding: Binding) {
  return { binding: createHash("sha256").update(context(binding)).digest("hex") };
}

export function createOracleKeyManager({
  endpoint, keyId, authenticationDetailsProvider,
}: OracleSettings): KeyManager & { close(): void } {
  if (!authenticationDetailsProvider || !FRANKFURT_CRYPTO.test(endpoint) || !FRANKFURT_KEY.test(keyId)) {
    throw new Error("Invalid Oracle KMS configuration");
  }
  const client = new oci.KmsCryptoClient({ authenticationDetailsProvider }, clientConfiguration);
  client.endpoint = endpoint.replace(/\/$/, "");

  return {
    close: () => client.close(),

    async wrap(dataKey, binding) {
      try {
        if (dataKey.byteLength !== 32) throw new Error();
        const plaintext = Buffer.from(dataKey.buffer, dataKey.byteOffset, dataKey.byteLength).toString("base64");
        const { encryptedData } = await client.encrypt({
          encryptDataDetails: {
            keyId,
            associatedData: associatedData(binding),
            plaintext,
            encryptionAlgorithm: oci.models.EncryptDataDetails.EncryptionAlgorithm.Aes256Gcm,
          },
        });
        if (!encryptedData.ciphertext || encryptedData.ciphertext === plaintext) throw new Error();
        return encryptedData.ciphertext;
      } catch {
        throw new Error("Oracle key encryption failed");
      }
    },

    async unwrap(wrappedKey, binding) {
      try {
        const { decryptedData } = await client.decrypt({
          decryptDataDetails: {
            keyId,
            associatedData: associatedData(binding),
            ciphertext: wrappedKey,
            encryptionAlgorithm: oci.models.DecryptDataDetails.EncryptionAlgorithm.Aes256Gcm,
          },
        });
        const key = Buffer.from(decryptedData.plaintext, "base64");
        if (key.length !== 32 || key.toString("base64") !== decryptedData.plaintext) {
          key.fill(0);
          throw new Error();
        }
        return key;
      } catch {
        throw new Error("Oracle key decryption failed");
      }
    },
  };
}
