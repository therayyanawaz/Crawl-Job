import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import Conf from "conf";
import {
  deleteFromKeychain,
  getFromKeychain,
  listKeychainAccounts,
  saveToKeychain
} from "./keychain.js";

// W15: the old derivation used a public constant salt, so the "encryption" was
// reversible by anyone holding the config file and a username. Keys are now
// sealed with a random per-value salt and authenticated encryption; the legacy
// form is still readable so existing installs migrate on the next save.
const LEGACY_SALT = "model-select-static-salt-v1";
const MACHINE_KEY = process.env.USER ?? process.env.USERNAME ?? "default-user";
const DERIVED_KEY = scryptSync(MACHINE_KEY, LEGACY_SALT, 32);
const SEALED_PREFIX = "v3";

function filePassphrase(): string {
  const value = process.env.MODEL_SELECT_FILE_PASSPHRASE ?? "";
  if (value.length < 16) throw new Error("Set MODEL_SELECT_FILE_PASSPHRASE to a strong passphrase of at least 16 characters");
  return value;
}

// Storing a key in the config file is an explicit choice, never a silent
// downgrade when the OS keychain is missing.
const ALLOW_FILE_STORAGE_ENV = "MODEL_SELECT_ALLOW_FILE_STORAGE";

interface ProviderCredentialConfig {
  apiKey?: string;
  /** Non-secret custom-server settings (base URL and request style). */
  baseUrl?: string;
  apiStyle?: string;
}

interface SelectedConfig {
  providerId: string | null;
  modelId: string | null;
}

interface ProfileConfig {
  providers: Record<string, ProviderCredentialConfig>;
  selected: SelectedConfig;
  /** Nonsecret list of providers whose key lives in the OS keychain only. */
  keychainProviders?: string[];
}

interface ModelSelectStore {
  profiles: Record<string, ProfileConfig>;
  providers?: Record<string, ProviderCredentialConfig>;
  selected?: SelectedConfig;
}

export interface ProfileSummary {
  name: string;
  providerId: string | null;
  modelId: string | null;
}

export type CredentialStorage = "keychain" | "file";

export type SaveCredentialResult =
  | { ok: true; storage: CredentialStorage }
  | {
      ok: false;
      reason: "keychain-unavailable" | "storage-disabled" | "invalid-key" | "error";
      message: string;
    };

export interface DeleteCredentialResult {
  ok: boolean;
  removedKeychain: boolean;
  removedFile: boolean;
  message?: string;
}

export interface ClearProfileResult {
  ok: boolean;
  failures: string[];
}

export interface DeleteProfileResult {
  deleted: boolean;
  ok: boolean;
  message?: string;
}

const DEFAULT_PROFILE = "default";
const MAX_PROFILE_NAME_LENGTH = 64;

function createDefaultSelected(): SelectedConfig {
  return {
    providerId: null,
    modelId: null
  };
}

function createDefaultProfileConfig(): ProfileConfig {
  return {
    providers: {},
    selected: createDefaultSelected(),
    keychainProviders: []
  };
}

function isProfileConfig(value: unknown): value is ProfileConfig {
  if (!value || typeof value !== "object") {
    return false;
  }

  const maybeProfile = value as Partial<ProfileConfig>;
  return Boolean(maybeProfile.providers && maybeProfile.selected);
}

const configStore = new Conf<ModelSelectStore>({
  projectName: "model-select",
  defaults: {
    profiles: {
      [DEFAULT_PROFILE]: createDefaultProfileConfig()
    }
  }
});

/**
 * Profile names become keys in the config object and part of keychain account
 * strings, so dots, separators and control characters are refused instead of
 * being turned into a path that addresses a different profile.
 */
export function isValidProfileName(name: string): boolean {
  if (name.length === 0 || name.length > MAX_PROFILE_NAME_LENGTH) {
    return false;
  }

  return /^[A-Za-z0-9][A-Za-z0-9 _-]*$/.test(name);
}

function normalizeProfileName(profile: string): string {
  const trimmed = profile.trim();
  const resolved = trimmed.length > 0 ? trimmed : DEFAULT_PROFILE;

  if (!isValidProfileName(resolved)) {
    throw new Error(
      `Invalid profile name "${resolved}": use 1-${MAX_PROFILE_NAME_LENGTH} letters, digits, spaces, "-" or "_"`
    );
  }

  return resolved;
}

function getProfilesStore(): Record<string, ProfileConfig> {
  const profiles = configStore.get("profiles");
  return profiles ?? {};
}

function ensureProfile(profile: string): ProfileConfig {
  const profileName = normalizeProfileName(profile);
  const profilePath = `profiles.${profileName}`;
  const existing = configStore.get(profilePath) as unknown;

  if (isProfileConfig(existing)) {
    return existing;
  }

  const defaultProfile = createDefaultProfileConfig();
  configStore.set(profilePath, defaultProfile);
  return defaultProfile;
}

function buildKeychainAccount(profile: string, providerId: string): string {
  return `${normalizeProfileName(profile)}:${providerId}`;
}

function getKeychainProviders(profileName: string): string[] {
  const profile = getProfilesStore()[profileName];
  return profile?.keychainProviders ?? [];
}

function addKeychainProvider(profileName: string, providerId: string): void {
  const current = new Set(getKeychainProviders(profileName));
  current.add(providerId);
  configStore.set(`profiles.${profileName}.keychainProviders`, [...current].sort());
}

function removeKeychainProvider(profileName: string, providerId: string): void {
  const current = getKeychainProviders(profileName).filter((id) => id !== providerId);
  configStore.set(`profiles.${profileName}.keychainProviders`, current);
}

function fileStorageAllowed(): boolean {
  const raw = (process.env[ALLOW_FILE_STORAGE_ENV] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function encryptValue(plaintext: string): string {
  try {
    const salt = randomBytes(16);
    const key = scryptSync(filePassphrase(), salt, 32);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = `${cipher.update(plaintext, "utf8", "hex")}${cipher.final("hex")}`;
    const tag = cipher.getAuthTag().toString("hex");
    return [SEALED_PREFIX, salt.toString("hex"), iv.toString("hex"), tag, encrypted].join(":");
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown encryption error";
    console.error(chalk.red(`Failed to encrypt key: ${message}`));
    return "";
  }
}

export function decryptValue(encrypted: string): string {
  try {
    const parts = encrypted.split(":");
    if (parts[0] === SEALED_PREFIX || parts[0] === "v2") {
      if (parts.length !== 5) throw new Error("Invalid sealed key format");
      const [, saltHex, ivHex, tagHex, cipherHex] = parts;
      const key = scryptSync(parts[0] === SEALED_PREFIX ? filePassphrase() : MACHINE_KEY, Buffer.from(saltHex, "hex"), 32);
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
      decipher.setAuthTag(Buffer.from(tagHex, "hex"));
      return `${decipher.update(cipherHex, "hex", "utf8")}${decipher.final("utf8")}`;
    }

    const [ivHex, encryptedHex] = parts;
    if (!ivHex || !encryptedHex) {
      throw new Error("Invalid encrypted key format");
    }

    const iv = Buffer.from(ivHex, "hex");
    if (iv.length !== 16) {
      throw new Error("Invalid IV length");
    }

    const decipher = createDecipheriv("aes-256-cbc", DERIVED_KEY, iv);
    return `${decipher.update(encryptedHex, "hex", "utf8")}${decipher.final("utf8")}`;
  } catch {
    console.error(
      chalk.red(
        "⚠ Failed to decrypt key. It may have been stored by a different user, tampered with, or corrupted."
      )
    );
    return "";
  }
}

export function getConfigPath(): string {
  return configStore.path;
}

export async function getProviderApiKey(
  providerId: string,
  profile = DEFAULT_PROFILE
): Promise<string | undefined> {
  try {
    const profileName = normalizeProfileName(profile);
    const keychain = await getFromKeychain(buildKeychainAccount(profileName, providerId));
    if (keychain.ok && keychain.value) {
      return keychain.value;
    }

    const currentProfile = ensureProfile(profileName);
    const encryptedKey = currentProfile.providers[providerId]?.apiKey;
    if (!encryptedKey) {
      return undefined;
    }

    const decrypted = decryptValue(encryptedKey);
    return decrypted || undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown read error";
    console.error(chalk.red(`Failed to read API key for ${providerId}: ${message}`));
    return undefined;
  }
}

export async function saveProviderApiKey(
  providerId: string,
  apiKey: string,
  profile = DEFAULT_PROFILE
): Promise<SaveCredentialResult> {
  try {
    const profileName = normalizeProfileName(profile);
    ensureProfile(profileName);

    const normalizedKey = apiKey.trim();
    if (normalizedKey.length === 0) {
      return { ok: false, reason: "invalid-key", message: "API key is empty" };
    }

    if (/[\r\n\0]/.test(apiKey)) {
      return {
        ok: false,
        reason: "invalid-key",
        message: "API key contains a line break or NUL character"
      };
    }

    const keychain = await saveToKeychain(
      buildKeychainAccount(profileName, providerId),
      normalizedKey
    );

    if (keychain.ok) {
      configStore.delete(`profiles.${profileName}.providers.${providerId}.apiKey`);
      addKeychainProvider(profileName, providerId);
      return { ok: true, storage: "keychain" };
    }

    if (!fileStorageAllowed()) {
      return {
        ok: false,
        reason: keychain.reason === "module-unavailable" ? "keychain-unavailable" : "storage-disabled",
        message:
          `${keychain.message}. The key was not saved. ` +
          `Set ${ALLOW_FILE_STORAGE_ENV}=1 and MODEL_SELECT_FILE_PASSPHRASE to use encrypted file storage.`
      };
    }

    const encrypted = encryptValue(normalizedKey);
    if (!encrypted) {
      return { ok: false, reason: "error", message: "Key could not be encrypted" };
    }

    configStore.set(`profiles.${profileName}.providers.${providerId}.apiKey`, encrypted);
    removeKeychainProvider(profileName, providerId);
    return { ok: true, storage: "file" };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown write error";
    return { ok: false, reason: "error", message };
  }
}

export async function deleteProviderApiKey(
  providerId: string,
  profile = DEFAULT_PROFILE
): Promise<DeleteCredentialResult> {
  try {
    const profileName = normalizeProfileName(profile);
    const keychain = await deleteFromKeychain(buildKeychainAccount(profileName, providerId));

    if (!keychain.ok && keychain.reason === "error") {
      return {
        ok: false,
        removedKeychain: false,
        removedFile: false,
        message: keychain.message
      };
    }

    const hadFileKey = Boolean(getProfilesStore()[profileName]?.providers?.[providerId]?.apiKey);
    configStore.delete(`profiles.${profileName}.providers.${providerId}.apiKey`);
    removeKeychainProvider(profileName, providerId);

    return {
      ok: true,
      removedKeychain: keychain.ok ? keychain.deleted : false,
      removedFile: hadFileKey
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown delete error";
    return { ok: false, removedKeychain: false, removedFile: false, message };
  }
}

export interface CustomServerSettings {
  baseUrl: string;
  apiStyle: string;
}

/** Saves the non-secret custom-server settings for a profile. */
export function saveCustomServerSettings(
  settings: CustomServerSettings,
  profile = DEFAULT_PROFILE
): void {
  const profileName = normalizeProfileName(profile);
  ensureProfile(profileName);
  configStore.set(`profiles.${profileName}.providers.custom.baseUrl`, settings.baseUrl.trim());
  configStore.set(`profiles.${profileName}.providers.custom.apiStyle`, settings.apiStyle.trim());
}

/** Reads the non-secret custom-server settings for a profile. */
export function getCustomServerSettings(
  profile = DEFAULT_PROFILE
): CustomServerSettings | null {
  try {
    const profileName = normalizeProfileName(profile);
    const currentProfile = ensureProfile(profileName);
    const entry = currentProfile.providers.custom;
    const baseUrl = entry?.baseUrl?.trim();
    if (!baseUrl) {
      return null;
    }
    return { baseUrl, apiStyle: entry?.apiStyle?.trim() || "openai" };
  } catch {
    return null;
  }
}

export function saveSelectedConfig(
  providerId: string,
  modelId: string,
  profile = DEFAULT_PROFILE
): void {
  const profileName = normalizeProfileName(profile);
  ensureProfile(profileName);
  configStore.set(`profiles.${profileName}.selected`, { providerId, modelId });
}

export interface AzureFoundrySettings {
  baseUrl: string;
}

/** Saves the non-secret Azure Foundry endpoint for a profile. */
export function saveAzureFoundrySettings(
  settings: AzureFoundrySettings,
  profile = DEFAULT_PROFILE
): void {
  const profileName = normalizeProfileName(profile);
  ensureProfile(profileName);
  configStore.set(`profiles.${profileName}.providers.azure-foundry.baseUrl`, settings.baseUrl.trim());
}

/** Reads the Azure Foundry endpoint for a profile. */
export function getAzureFoundrySettings(
  profile = DEFAULT_PROFILE
): AzureFoundrySettings | null {
  try {
    const profileName = normalizeProfileName(profile);
    const currentProfile = ensureProfile(profileName);
    const baseUrl = currentProfile.providers["azure-foundry"]?.baseUrl?.trim();
    if (!baseUrl) {
      return null;
    }
    return { baseUrl };
  } catch {
    return null;
  }
}

export function getSelectedConfig(profile = DEFAULT_PROFILE): SelectedConfig {
  const profileName = normalizeProfileName(profile);
  const currentProfile = ensureProfile(profileName);
  return currentProfile.selected;
}

async function providerIdsOwnedBy(profileName: string): Promise<{
  providerIds: string[];
  keychainListFailure: string | undefined;
}> {
  const profile = getProfilesStore()[profileName];
  const owned = new Set<string>([
    ...Object.keys(profile?.providers ?? {}),
    ...getKeychainProviders(profileName)
  ]);

  const accounts = await listKeychainAccounts(`${profileName}:`);
  if (accounts.ok) {
    for (const account of accounts.accounts) {
      owned.add(account.slice(profileName.length + 1));
    }
  }

  return {
    providerIds: [...owned].filter((id) => id.length > 0),
    keychainListFailure: accounts.ok ? undefined : accounts.message
  };
}

export async function clearProfileConfig(profile = DEFAULT_PROFILE): Promise<ClearProfileResult> {
  const failures: string[] = [];

  try {
    const profileName = normalizeProfileName(profile);
    ensureProfile(profileName);

    const { providerIds, keychainListFailure } = await providerIdsOwnedBy(profileName);
    if (keychainListFailure) {
      failures.push(`keychain enumeration: ${keychainListFailure}`);
    }

    for (const providerId of providerIds) {
      const result = await deleteProviderApiKey(providerId, profileName);
      if (!result.ok) {
        failures.push(`${providerId}: ${result.message ?? "delete failed"}`);
      }
    }

    if (failures.length === 0) {
      configStore.set(`profiles.${profileName}`, createDefaultProfileConfig());
    }

    return { ok: failures.length === 0, failures };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown clear error";
    return { ok: false, failures: [...failures, message] };
  }
}

export async function deleteProfile(profile: string): Promise<DeleteProfileResult> {
  const failures: string[] = [];

  try {
    const profileName = normalizeProfileName(profile);
    const profiles = getProfilesStore();

    if (!profiles[profileName]) {
      return { deleted: false, ok: true };
    }

    const { providerIds, keychainListFailure } = await providerIdsOwnedBy(profileName);
    if (keychainListFailure) {
      failures.push(`keychain enumeration: ${keychainListFailure}`);
    }

    for (const providerId of providerIds) {
      const result = await deleteProviderApiKey(providerId, profileName);
      if (!result.ok) {
        failures.push(`${providerId}: ${result.message ?? "delete failed"}`);
      }
    }

    if (failures.length > 0) {
      return {
        deleted: false,
        ok: false,
        message: `Some credentials could not be deleted: ${failures.join("; ")}`
      };
    }

    configStore.delete(`profiles.${profileName}`);
    return { deleted: true, ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown delete profile error";
    return { deleted: false, ok: false, message };
  }
}

export function listProfiles(): ProfileSummary[] {
  const profiles = getProfilesStore();
  return Object.entries(profiles)
    .map(([name, profile]) => ({
      name,
      providerId: profile.selected.providerId,
      modelId: profile.selected.modelId
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function migrateStoredKeysToEncryptedFormat(): Promise<boolean> {
  try {
    let migratedUnencrypted = false;

    const legacyProviders = configStore.get("providers");
    if (legacyProviders && Object.keys(legacyProviders).length > 0) {
      const defaultProfile = ensureProfile(DEFAULT_PROFILE);

      let allLegacyKeysCopied = true;
      Object.entries(legacyProviders).forEach(([providerId, credential]) => {
        const rawValue = credential?.apiKey;
        if (!rawValue) {
          return;
        }

        if (rawValue.includes(":")) {
          configStore.set(`profiles.${DEFAULT_PROFILE}.providers.${providerId}.apiKey`, rawValue);
        } else {
          const encrypted = encryptValue(rawValue);
          if (encrypted) {
            configStore.set(`profiles.${DEFAULT_PROFILE}.providers.${providerId}.apiKey`, encrypted);
            migratedUnencrypted = true;
          } else {
            allLegacyKeysCopied = false;
          }
        }
      });

      if (!defaultProfile.selected.providerId && !defaultProfile.selected.modelId) {
        const legacySelected = configStore.get("selected");
        if (legacySelected?.providerId || legacySelected?.modelId) {
          configStore.set(`profiles.${DEFAULT_PROFILE}.selected`, legacySelected);
        }
      }

      if (allLegacyKeysCopied) {
        configStore.delete("providers");
      }
      configStore.delete("selected");
    }

    const profiles = getProfilesStore();

    Object.entries(profiles).forEach(([profileName, profile]) => {
      Object.entries(profile.providers).forEach(([providerId, credential]) => {
        const rawValue = credential.apiKey;
        if (!rawValue || rawValue.startsWith(SEALED_PREFIX + ":")) {
          return;
        }

        if (!fileStorageAllowed() || (process.env.MODEL_SELECT_FILE_PASSPHRASE ?? "").length < 16) return;
        const clear = rawValue.includes(":") ? decryptValue(rawValue) : rawValue;
        if (!clear) return;
        const encrypted = encryptValue(clear);
        if (!encrypted) {
          return;
        }

        configStore.set(`profiles.${profileName}.providers.${providerId}.apiKey`, encrypted);
        migratedUnencrypted = true;
      });
    });

    return migratedUnencrypted;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown migration error";
    console.error(chalk.red(`Failed to migrate stored keys: ${message}`));
    return false;
  }
}

export function maskApiKey(apiKey: string | null | undefined): string {
  if (!apiKey) {
    return "Not configured";
  }

  const normalized = apiKey.trim();
  if (normalized.length <= 4) {
    return `****${normalized}`;
  }

  return `****${normalized.slice(-4)}`;
}

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_SAFE_VALUE = /^[A-Za-z0-9._:@/+-]+$/;

/** Encode one dotenv value, or throw when it cannot be represented safely. */
export function encodeDotenvValue(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error("Value contains a line break or NUL character");
  }

  if (ENV_SAFE_VALUE.test(value)) {
    return value;
  }

  if (!value.includes("'")) {
    return `'${value}'`;
  }

  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$");
  return `"${escaped}"`;
}

export interface ExportOptions {
  directory?: string;
  fileName?: string;
}

export function exportEnvSnippet(
  modelId: string,
  authEnvVar: string | null,
  apiKey: string | null | undefined,
  options: ExportOptions & { extraEntries?: Array<[string, string]> } = {}
): string {
  if (!ENV_SAFE_VALUE.test(modelId)) {
    throw new Error(`Model ID "${modelId}" cannot be written to a dotenv file`);
  }

  const entries: Array<[string, string]> = [["MODEL_ID", encodeDotenvValue(modelId)]];

  if (authEnvVar && apiKey) {
    if (!ENV_NAME_PATTERN.test(authEnvVar)) {
      throw new Error(`Environment variable name "${authEnvVar}" is not valid`);
    }

    entries.push([authEnvVar, encodeDotenvValue(apiKey)]);
  }

  for (const [name, value] of options.extraEntries ?? []) {
    if (!ENV_NAME_PATTERN.test(name)) {
      throw new Error(`Environment variable name "${name}" is not valid`);
    }
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      entries.push([name, encodeDotenvValue(trimmed)]);
    }
  }

  const directory = options.directory ?? process.cwd();
  const outputPath = join(directory, options.fileName ?? ".env.modelselect");

  // Merge: keep every unrelated line the user already has in this file.
  const replaced = new Set(entries.map(([name]) => name));
  const existingLines = existsSync(outputPath)
    ? readFileSync(outputPath, "utf-8").split(/\r?\n/)
    : [];
  const keptLines = existingLines.filter((line) => {
    if (line.trim().length === 0) {
      return false;
    }

    const name = line.split("=")[0]?.trim();
    return !name || !replaced.has(name);
  });

  const content = `${keptLines.concat(entries.map(([name, value]) => `${name}=${value}`)).join("\n")}\n`;

  // Atomic publish: a partial write can never leave a truncated key file.
  const tempPath = `${outputPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tempPath, content, { encoding: "utf-8", mode: 0o600 });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, outputPath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // The temp file never existed or is already gone.
    }
    throw error;
  }

  try {
    chmodSync(outputPath, 0o600);
  } catch {
    // Windows may not support POSIX modes; the file still exists with default ACLs.
  }

  return outputPath;
}
