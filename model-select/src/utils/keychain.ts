const SERVICE_NAME = "model-select-cli";

interface KeytarLike {
  setPassword(service: string, account: string, password: string): Promise<void>;
  getPassword(service: string, account: string): Promise<string | null>;
  deletePassword(service: string, account: string): Promise<boolean>;
  findCredentials?(service: string): Promise<Array<{ account: string; password: string }>>;
}

export type KeychainFailureReason = "module-unavailable" | "error";

export interface KeychainFailure {
  ok: false;
  reason: KeychainFailureReason;
  message: string;
}

export type KeychainSaveResult = { ok: true } | KeychainFailure;
export type KeychainReadResult = { ok: true; value: string | null } | KeychainFailure;
export type KeychainDeleteResult = { ok: true; deleted: boolean } | KeychainFailure;
export type KeychainListResult = { ok: true; accounts: string[] } | KeychainFailure;

let keytarModulePromise: Promise<KeytarLike | null> | null = null;

async function loadKeytar(): Promise<KeytarLike | null> {
  if (!keytarModulePromise) {
    keytarModulePromise = import("keytar")
      .then((mod) => {
        const maybeKeytar = (mod.default ?? mod) as Partial<KeytarLike>;
        if (
          typeof maybeKeytar.setPassword === "function" &&
          typeof maybeKeytar.getPassword === "function" &&
          typeof maybeKeytar.deletePassword === "function"
        ) {
          return maybeKeytar as KeytarLike;
        }

        return null;
      })
      .catch(() => null);
  }

  return keytarModulePromise;
}

// Tests inject a fake keytar and reset the cached module promise between cases.
export function __setKeytarLoaderForTests(loader: (() => Promise<KeytarLike | null>) | null): void {
  keytarModulePromise = loader ? loader() : null;
}

function toFailure(error: unknown, fallback: string): KeychainFailure {
  const message = error instanceof Error ? error.message : fallback;
  return { ok: false, reason: "error", message };
}

export async function saveToKeychain(provider: string, key: string): Promise<KeychainSaveResult> {
  const keytar = await loadKeytar();
  if (!keytar) {
    return {
      ok: false,
      reason: "module-unavailable",
      message: "OS keychain is not available on this system"
    };
  }

  try {
    await keytar.setPassword(SERVICE_NAME, provider, key);
    return { ok: true };
  } catch (error) {
    return toFailure(error, "Keychain write failed");
  }
}

export async function getFromKeychain(provider: string): Promise<KeychainReadResult> {
  const keytar = await loadKeytar();
  if (!keytar) {
    return {
      ok: false,
      reason: "module-unavailable",
      message: "OS keychain is not available on this system"
    };
  }

  try {
    const value = await keytar.getPassword(SERVICE_NAME, provider);
    return { ok: true, value: value ?? null };
  } catch (error) {
    return toFailure(error, "Keychain read failed");
  }
}

export async function deleteFromKeychain(provider: string): Promise<KeychainDeleteResult> {
  const keytar = await loadKeytar();
  if (!keytar) {
    return {
      ok: false,
      reason: "module-unavailable",
      message: "OS keychain is not available on this system"
    };
  }

  try {
    const deleted = await keytar.deletePassword(SERVICE_NAME, provider);
    return { ok: true, deleted };
  } catch (error) {
    return toFailure(error, "Keychain delete failed");
  }
}

/**
 * Enumerate stored accounts so a profile clear can remove credentials that only
 * exist in the keychain (a successful keychain save deletes the config entry).
 */
export async function listKeychainAccounts(prefix = ""): Promise<KeychainListResult> {
  const keytar = await loadKeytar();
  if (!keytar) {
    return {
      ok: false,
      reason: "module-unavailable",
      message: "OS keychain is not available on this system"
    };
  }

  if (typeof keytar.findCredentials !== "function") {
    return {
      ok: false,
      reason: "module-unavailable",
      message: "This keychain implementation cannot list stored accounts"
    };
  }

  try {
    const entries = await keytar.findCredentials(SERVICE_NAME);
    return {
      ok: true,
      accounts: entries.map((entry) => entry.account).filter((account) => account.startsWith(prefix))
    };
  } catch (error) {
    return toFailure(error, "Keychain enumeration failed");
  }
}
