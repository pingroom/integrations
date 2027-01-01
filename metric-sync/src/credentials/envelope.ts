import sodium from "libsodium-wrappers";

/** Rebuild this from the authorized connection, never from an incoming envelope. */
export interface Binding {
  readonly ownerId: string;
  readonly connectionId: string;
  readonly provider: string;
}

export interface Envelope {
  readonly version: 1;
  readonly wrappedKey: string;
  readonly nonce: string;
  readonly ciphertext: string;
}

export interface KeyManager {
  wrap(dataKey: Uint8Array, binding: Binding): Promise<string>;
  unwrap(wrappedKey: string, binding: Binding): Promise<Uint8Array>;
}

const MAX_TOKEN_BYTES = 16_384;

export function context({ ownerId, connectionId, provider }: Binding): string {
  for (const value of [ownerId, connectionId, provider]) {
    if (typeof value !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(value)) {
      throw new Error("Invalid credential binding");
    }
  }
  return JSON.stringify(["pingroom.metric-credential", 1, ownerId, connectionId, provider]);
}

function checkWrappedKey(value: string): void {
  if (typeof value !== "string" || !/^[!-~]{1,8192}$/.test(value)) {
    throw new Error("Invalid wrapped key");
  }
}

function decode(value: string, min: number, max: number): Buffer {
  if (typeof value !== "string" || value.length > 4 * Math.ceil(max / 3)) {
    throw new Error("Invalid envelope");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length < min || bytes.length > max || bytes.toString("base64") !== value) {
    throw new Error("Invalid envelope");
  }
  return bytes;
}

export function createCredentialVault(kms: KeyManager) {
  return {
    async seal(binding: Binding, token: string): Promise<Envelope> {
      let key: Uint8Array | undefined;
      let plaintext: Uint8Array | undefined;
      try {
        const aad = context(binding);
        if (typeof token !== "string" || !token.trim() || Buffer.byteLength(token) > MAX_TOKEN_BYTES) {
          throw new Error();
        }
        await sodium.ready;
        key = sodium.crypto_aead_xchacha20poly1305_ietf_keygen();
        const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
        plaintext = sodium.from_string(token);
        const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, aad, null, nonce, key);
        const wrappedKey = await kms.wrap(key, binding);
        checkWrappedKey(wrappedKey);
        return {
          version: 1,
          wrappedKey,
          nonce: Buffer.from(nonce).toString("base64"),
          ciphertext: Buffer.from(ciphertext).toString("base64"),
        };
      } catch {
        // SDK failures can contain fragments of request data. Never propagate their causes.
        throw new Error("Credential encryption failed");
      } finally {
        plaintext?.fill(0);
        key?.fill(0);
      }
    },

    async open(binding: Binding, envelope: Envelope): Promise<string> {
      let key: Uint8Array | undefined;
      let plaintext: Uint8Array | undefined;
      try {
        const aad = context(binding);
        if (envelope.version !== 1) throw new Error();
        checkWrappedKey(envelope.wrappedKey);
        await sodium.ready;
        const nonceBytes = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
        const tagBytes = sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES;
        const nonce = decode(envelope.nonce, nonceBytes, nonceBytes);
        const ciphertext = decode(envelope.ciphertext, tagBytes + 1, MAX_TOKEN_BYTES + tagBytes);
        key = await kms.unwrap(envelope.wrappedKey, binding);
        plaintext = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, aad, nonce, key);
        return sodium.to_string(plaintext);
      } catch {
        throw new Error("Credential decryption failed");
      } finally {
        plaintext?.fill(0);
        key?.fill(0);
      }
    },
  };
}
