import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import common from "oci-common";
import oci from "oci-keymanagement";
import { clientConfiguration, FRANKFURT_CRYPTO, FRANKFURT_KEY } from "./oracle.js";

const NAME = "pingroom-metrics";
const REGION = "eu-frankfurt-1";
const VAULT_ID = /^ocid1\.vault\.oc1\.(fra|eu-frankfurt-1)\.[a-z0-9.]{8,255}$/;
class SetupError extends Error {}

type Operator = common.AuthenticationDetailsProvider & { getTenantId(): string; getRegion(): common.Region };

// Require a complete, named profile. OCI's normal reader inherits missing fields from DEFAULT.
function operator(path: string, profile: string): Operator {
  const config = common.ConfigFileReader.parseFileFromPath(path, profile);
  const fields = config.profileCredentials.configurationsByProfile.get(profile);
  if (!["region", "tenancy", "user", "fingerprint", "key_file"].every((field) => fields?.get(field))) {
    throw new SetupError("Provide a complete OCI signing profile.");
  }
  return new common.ConfigFileAuthenticationDetailsProvider(path, profile);
}

// OCI display names are not unique. Inspect every page before deciding that creation is safe.
async function unique<T extends { displayName: string; compartmentId: string }>(
  compartmentId: string, list: (page?: string) => Promise<{ items: T[]; opcNextPage?: string }>,
): Promise<T | undefined> {
  let found: T | undefined;
  let page: string | undefined;
  const seen = new Set<string>();
  do {
    const response = await list(page);
    for (const item of response.items) {
      if (item.compartmentId !== compartmentId) throw new SetupError("Unexpected OCI compartment.");
      if (item.displayName !== NAME) continue;
      if (found) throw new SetupError("Duplicate pingroom-metrics resources. Resolve manually.");
      found = item;
    }
    page = response.opcNextPage;
    if (page && seen.has(page)) throw new SetupError("Repeated OCI page token.");
    if (page) seen.add(page);
  } while (page);
  return found;
}

function retryToken(parentId: string): string {
  return createHash("sha256").update([REGION, NAME, parentId].join("/")).digest("hex");
}

export async function provision(args: string[], loadOperator = operator) {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: "string" }, profile: { type: "string" }, tenancy: { type: "string" },
      compartment: { type: "string" }, apply: { type: "boolean" }, "free-tier-verified": { type: "boolean" },
    },
  });
  const { config, profile, tenancy, compartment: compartmentId, apply } = values;
  if (!config || !isAbsolute(config) || !profile || !/^[a-zA-Z0-9_-]{1,64}$/.test(profile)
      || !tenancy || !/^ocid1\.tenancy\.oc1\.\.[a-z0-9]{8,255}$/.test(tenancy)
      || !compartmentId || !/^ocid1\.compartment\.oc1\.\.[a-z0-9]{8,255}$/.test(compartmentId)) {
    throw new SetupError("Supply --config /absolute/file --profile NAME --tenancy OCID --compartment OCID.");
  }
  // Only an operator with the full tenancy usage view can verify remaining free key versions.
  if (apply && !values["free-tier-verified"]) {
    throw new SetupError("Verify free HSM capacity across the tenancy before using --apply --free-tier-verified.");
  }
  const auth = loadOperator(config, profile);
  if (auth.getTenantId() !== tenancy || auth.getRegion()?.regionId !== REGION) {
    throw new SetupError("OCI profile must match the selected tenancy and eu-frankfurt-1.");
  }
  const target = { compartmentId, displayName: NAME };
  const credentials = { authenticationDetailsProvider: auth };
  const vaults = new oci.KmsVaultClient(credentials, clientConfiguration);
  vaults.endpoint = "https://kms.eu-frankfurt-1.oraclecloud.com";
  try {
    const vault = await unique(compartmentId, (page) => vaults.listVaults({ compartmentId, page }));
    if (!vault) {
      if (!apply) return { status: "would-create-vault" };
      await vaults.createVault({
        createVaultDetails: { ...target, vaultType: oci.models.CreateVaultDetails.VaultType.Default },
        opcRetryToken: retryToken(compartmentId),
      });
      return { status: "await-vault" };
    }
    if (vault.vaultType !== "DEFAULT" || !VAULT_ID.test(vault.id)) {
      throw new SetupError("Expected a Frankfurt DEFAULT vault.");
    }
    if (vault.lifecycleState === "CREATING") return { status: "await-vault" };
    if (vault.lifecycleState !== "ACTIVE" || !FRANKFURT_CRYPTO.test(vault.cryptoEndpoint)
        || vault.managementEndpoint !== vault.cryptoEndpoint.replace("-crypto.kms.", "-management.kms.")) {
      throw new SetupError("Vault is unavailable or its endpoints are invalid.");
    }
    const keys = new oci.KmsManagementClient(credentials, clientConfiguration);
    keys.endpoint = vault.managementEndpoint.replace(/\/$/, "");
    try {
      const summary = await unique(compartmentId, (page) => keys.listKeys({ compartmentId, page }));
      if (!summary) {
        if (!apply) return { status: "would-create-key" };
        await keys.createKey({
          createKeyDetails: {
            ...target,
            keyShape: { algorithm: oci.models.KeyShape.Algorithm.Aes, length: 32 },
            protectionMode: oci.models.CreateKeyDetails.ProtectionMode.Hsm,
            isAutoRotationEnabled: false,
          },
          opcRetryToken: retryToken(vault.id),
        });
        return { status: "await-key" };
      }
      if (!FRANKFURT_KEY.test(summary.id) || summary.vaultId !== vault.id) {
        throw new SetupError("Unexpected key location.");
      }
      if (summary.lifecycleState === "CREATING") return { status: "await-key" };
      const { key } = await keys.getKey({ keyId: summary.id });
      if (key.id !== summary.id || key.vaultId !== vault.id || key.compartmentId !== compartmentId
          || key.displayName !== NAME || key.lifecycleState !== "ENABLED" || key.protectionMode !== "HSM"
          || key.keyShape.algorithm !== "AES" || key.keyShape.length !== 32 || key.isAutoRotationEnabled) {
        throw new SetupError("Expected the enabled AES-256 HSM key with automatic rotation off.");
      }
      return { status: "ready", vaultId: vault.id, endpoint: vault.cryptoEndpoint, keyId: key.id };
    } finally {
      keys.close();
    }
  } finally {
    vaults.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await provision(process.argv.slice(2))));
  } catch (error) {
    console.error(error instanceof SetupError ? error.message : "Oracle setup failed. Check flags, profile and OCI access.");
    process.exitCode = 1;
  }
}
