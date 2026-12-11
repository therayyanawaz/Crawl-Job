import chalk from "chalk";
import clipboardy from "clipboardy";
import inquirer from "inquirer";
import ora from "ora";
import { PROVIDERS, pickerRows, type ProviderDefinition } from "../data/providers.js";
import {
  deleteProviderApiKey,
  getAzureFoundrySettings,
  saveAzureFoundrySettings,
  exportEnvSnippet,
  getCustomServerSettings,
  getProviderApiKey,
  maskApiKey,
  saveCustomServerSettings,
  saveProviderApiKey,
  saveSelectedConfig
} from "../utils/config.js";
import {
  fetchCustomModels,
  normalizeCustomStyle,
  toCustomModelId,
  type CustomApiStyle,
  type CustomServerConfig
} from "../utils/custom.js";
import { validateApiKey, validateCustomServerKey } from "../utils/validate.js";
import { fetchProviderModels, mergeWithLive } from "../data/hermesCatalog.js";
import { getProviderRoute } from "../data/providerRoutes.js";
import { loginWithDeviceCode, readSubscriptionTokens } from "../utils/subscription.js";
import {
  loginXaiDevice,
  loginMinimaxDevice,
  readDeviceTokens,
  type OauthProvider,
} from "../utils/oauth.js";
import { readQwenCliTokens, QWEN_OAUTH_DISCONTINUED } from "../utils/qwen.js";
import { printBanner, printConfirmationBox } from "../utils/display.js";

interface SearchChoice {
  name: string;
  value: string;
  disabled?: boolean;
}

type NextAction =
  | "Copy model ID to clipboard"
  | "Export config as .env snippet"
  | "Start over"
  | "Exit";

function findProvider(providerId: string): ProviderDefinition {
  const provider = PROVIDERS.find((item) => item.id === providerId);
  if (!provider) {
    throw new Error(`Provider not found: ${providerId}`);
  }

  return provider;
}

function buildProviderChoices(term: string | undefined): SearchChoice[] {
  const normalizedTerm = term?.trim().toLowerCase();
  const rows = pickerRows();
  const visible = normalizedTerm
    ? rows.filter((r) => r.kind === "group" ? r.members.some((id) => PROVIDERS.find((p) => p.id === id)?.label.toLowerCase().includes(normalizedTerm)) : (r.label.toLowerCase().includes(normalizedTerm) || PROVIDERS.find((p) => p.id === r.value)?.id.toLowerCase().includes(normalizedTerm)))
    : rows;
  return visible.map((r) => ({ name: r.name, value: r.value }));
}

function buildModelChoices(provider: ProviderDefinition, term: string | undefined): SearchChoice[] {
  const normalizedTerm = term?.trim().toLowerCase();

  const filtered = provider.models.filter((model) => {
    if (!normalizedTerm) {
      return true;
    }

    return model.label.toLowerCase().includes(normalizedTerm) || model.id.toLowerCase().includes(normalizedTerm);
  });

  const source = filtered.length > 0 ? filtered : provider.models;

  return source.map((model) => ({
    name: model.label,
    value: model.id
  }));
}

/**
 * Live-first picker (Hermes `provider_model_ids`): ask the provider's own
 * `/models` address with the resolved key, then merge with the static
 * catalog (live-first slugs keep the live order). Falls back to the
 * static list when the live list is unavailable.
 */
async function withLiveModels(provider: ProviderDefinition, apiKey: string | null): Promise<ProviderDefinition> {
  const route = getProviderRoute(provider.hermesSlug);
  if (!route.baseUrl || !provider.live) return provider;
  const live = await fetchProviderModels(provider.hermesSlug, { apiKey, baseUrl: route.baseUrl });
  if (!live.ok) return provider;
  const merged = mergeWithLive(provider.hermesSlug, provider.models.map((m) => m.id), live.models);
  if (merged.length === 0) return provider;
  const byId = new Map(provider.models.map((m) => [m.id, m]));
  const models = merged.map((id) => {
    const existing = byId.get(id);
    if (existing) return existing;
    const bare = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
    return { id: `${provider.id}/${id}`, label: bare };
  });
  return { ...provider, models };
}

const CUSTOM_MANUAL_VALUE = "__custom_manual__";

interface CustomFlowResult {
  modelId: string;
  label: string;
  server: CustomServerConfig;
}

/**
 * Custom-server flow: asks for the base URL, the request style and an
 * optional key, then fetches the model list from the server. The user picks
 * a model from that list, or types a name by hand.
 */
async function runCustomFlow(profile: string): Promise<CustomFlowResult> {
  const saved = getCustomServerSettings(profile);
  const savedStyle = saved ? normalizeCustomStyle(saved.apiStyle) : null;

  const serverAnswer = await inquirer.prompt<{ baseUrl: string; apiStyle: CustomApiStyle }>(
    [
      {
        type: "input",
        name: "baseUrl",
        message: "Base URL of your server (e.g. http://localhost:1234/v1 or https://api.example.com/v1):",
        default: saved?.baseUrl ?? "",
        validate: (value: string) => {
          try {
            const url = new URL(value.trim());
            return url.protocol === "http:" || url.protocol === "https:"
              ? true
              : "Use an http:// or https:// address";
          } catch {
            return "That is not a valid URL";
          }
        }
      },
      {
        type: "select",
        name: "apiStyle",
        message: "Which request style does your server use?",
        choices: [
          { name: "OpenAI style (/chat/completions)", value: "openai" },
          { name: "Anthropic style, Claude (/v1/messages)", value: "anthropic" }
        ],
        default: savedStyle ?? "openai"
      }
    ]
  );

  const baseUrl = serverAnswer.baseUrl.trim();
  const style = serverAnswer.apiStyle;

  const keyAnswer = await inquirer.prompt<{ apiKey: string }>([
    {
      type: "password",
      name: "apiKey",
      message: "API key for your server (leave empty if your server needs no key):",
      mask: "*"
    }
  ]);
  const apiKey = keyAnswer.apiKey.trim() || null;

  const server: CustomServerConfig = { baseUrl, apiKey, style };

  // Check the key against the server before saving anything. A rejected key
  // is reported and not stored as valid.
  if (apiKey) {
    const validationSpinner = ora("Verifying API key with your server...").start();
    const validation = await validateCustomServerKey(server);
    if (validation.state === "rejected") {
      validationSpinner.fail(validation.message);
      console.log(chalk.yellow("The key was not saved. Run the setup again with the correct key."));
      throw new Error("Custom server rejected the API key.");
    }
    if (validation.state === "verified") {
      validationSpinner.succeed(validation.message);
    } else {
      validationSpinner.warn(validation.message);
    }
  }

  // Save the key in the same store the export and models commands read.
  // An empty key clears any old key for this profile.
  if (apiKey) {
    const saveResult = await saveProviderApiKey("custom", apiKey, profile);
    if (saveResult.ok) {
      console.log(chalk.green(`✔ API key saved (${saveResult.storage} storage).`));
    } else {
      console.log(chalk.yellow(`⚠ Key not saved: ${saveResult.message}`));
    }
  } else {
    await deleteProviderApiKey("custom", profile).catch(() => undefined);
  }

  saveCustomServerSettings({ baseUrl, apiStyle: style }, profile);

  const spinner = ora("Fetching model list from your server...").start();
  const fetched = await fetchCustomModels(server);
  if (fetched.ok) {
    spinner.succeed(fetched.message);
  } else {
    spinner.warn(`${fetched.message} You can type the model name by hand.`);
  }

  const learned: SearchChoice[] = fetched.models.map((name) => ({
    name,
    value: name
  }));
  const choices: SearchChoice[] = [
    ...learned,
    { name: "Type a model name manually...", value: CUSTOM_MANUAL_VALUE }
  ];

  const modelAnswer = await inquirer.prompt<{ model: string }>([
    {
      type: "search",
      name: "model",
      message: fetched.ok
        ? "Select a model from your server:"
        : "Enter a model name:",
      pageSize: 16,
      source: (term: string | undefined) => {
        const normalized = term?.trim().toLowerCase();
        if (!normalized) return choices;
        const filtered = choices.filter((choice) => choice.name.toLowerCase().includes(normalized));
        return filtered.length > 0 ? filtered : choices;
      }
    }
  ]);

  if (modelAnswer.model === CUSTOM_MANUAL_VALUE) {
    const manual = await inquirer.prompt<{ modelName: string }>([
      {
        type: "input",
        name: "modelName",
        message: "Type the full model name:",
        validate: (value: string) => (value.trim().length > 0 ? true : "Model name must not be empty")
      }
    ]);
    const modelId = toCustomModelId(manual.modelName);
    return { modelId, label: manual.modelName.trim(), server };
  }

  return {
    modelId: toCustomModelId(modelAnswer.model),
    label: modelAnswer.model,
    server
  };
}

async function promptSubscriptionLogin(): Promise<void> {
  console.log("Signing in to OpenAI Codex...");
  console.log("(Crawl-Job creates its own session \u2014 won't affect Codex CLI or VS Code)");
  console.log();
  try {
    await loginWithDeviceCode({
      onUserCode: (code) => {
        console.log("To continue, follow these steps:\n");
        console.log("  1. Open this URL in your browser:");
        console.log(chalk.blue(`     ${code.url}\n`));
        console.log("  2. Enter this code:");
        console.log(chalk.blue(`     ${code.userCode}\n`));
        console.log("Waiting for sign-in... (press Ctrl+C to cancel)");
      }
    });
    console.log();
    console.log("Login successful!");
  } catch (error) {
    console.error(chalk.red(error instanceof Error ? error.message : "Subscription sign-in failed"));
    throw error;
  }
}


async function promptDeviceLogin(slug: OauthProvider, label: string): Promise<void> {
  if (readDeviceTokens(slug)) {
    console.log(chalk.green(`\u2714 ${label} already connected.`));
    const again = await inquirer.prompt<{ res: boolean }>([
      {
        type: "confirm",
        name: "res",
        message: `Use the existing ${label} sign-in or sign in again?`,
        default: false
      }
    ]);
    if (!again.res) return;
  }
  try {
    if (slug === "xai-oauth") await loginXaiDevice();
    else await loginMinimaxDevice();
    console.log();
    console.log("Login successful!");
  } catch (error) {
    console.error(chalk.red(error instanceof Error ? error.message : "Device sign-in failed"));
    throw error;
  }
}

async function runAzureFoundryFlow(): Promise<string> {
  const saved = getAzureFoundrySettings();
  const answer = await inquirer.prompt<{ baseUrl: string }>([
    {
      type: "input",
      name: "baseUrl",
      message: "Azure Foundry base URL (e.g. https://<resource>.services.ai.azure.com/openai/v1):",
      default: saved?.baseUrl ?? "",
      validate: (value: string) => {
        try {
          const url = new URL(value.trim());
          return url.protocol === "http:" || url.protocol === "https:" ? true : "Use an http:// or https:// address";
        } catch {
          return "That is not a valid URL";
        }
      }
    }
  ]);
  saveAzureFoundrySettings({ baseUrl: answer.baseUrl.trim() });
  return answer.baseUrl.trim().replace(/\/+$/, "");
}

async function promptAndValidateApiKey(provider: ProviderDefinition): Promise<string | null> {
  while (true) {
    console.log(chalk.dim(provider.authInstructions));

    const apiKeyAnswer = await inquirer.prompt<{ apiKey: string }>([
      {
        type: "password",
        name: "apiKey",
        message: `Enter your ${provider.authEnvVar} API key:`,
        mask: "*",
        validate: (value: string) => {
          if (value.trim().length >= 10) {
            return true;
          }

          return "Key seems too short, please check";
        }
      }
    ]);

    const enteredKey = apiKeyAnswer.apiKey.trim();

    const validationSpinner = ora("Verifying API key with provider...").start();
    const validation = await validateApiKey(provider.id, enteredKey);

    if (validation.state !== "rejected") {
      if (validation.state === "verified") {
        validationSpinner.succeed(validation.message);
      } else {
        validationSpinner.warn(validation.message);
      }

      return enteredKey;
    }

    validationSpinner.fail(validation.message);

    const retryAnswer = await inquirer.prompt<{ retry: boolean }>([
      {
        type: "confirm",
        name: "retry",
        message: "Try a different key?",
        default: true
      }
    ]);

    if (!retryAnswer.retry) {
      return null;
    }
  }
}

export async function runInteractiveFlow(profile = "default"): Promise<void> {
  try {
    let shouldRestart = true;

    while (shouldRestart) {
      shouldRestart = false;
      printBanner();

      const providerAnswer = await inquirer.prompt<{ providerId: string }>([
        {
          type: "search",
          name: "providerId",
          message: "Select provider:",
          pageSize: 18,
          source: (term: string | undefined) => buildProviderChoices(term)
        }
      ]);

      let providerId: string = providerAnswer.providerId;
      if (providerId.startsWith("group:")) {
        const groupId = providerId.slice(6);
        const groupRow = pickerRows().find((r) => r.kind === "group" && r.value === `group:${groupId}`);
        if (groupRow) {
          const memberChoices = groupRow.members.map((id) => {
            const p = PROVIDERS.find((x) => x.id === id)!;
            return { name: p.description || p.label, value: p.id };
          });
          const memberAnswer = await inquirer.prompt<{ memberId: string }>([
            {
              type: "search",
              name: "memberId",
              message: `Select ${groupRow.label} provider:`,
              pageSize: 14,
              source: (term: string | undefined) => {
                const n = term?.trim().toLowerCase();
                return n ? memberChoices.filter((c) => c.name.toLowerCase().includes(n) || c.value.toLowerCase().includes(n)) : memberChoices;
              }
            }
          ]);
          providerId = memberAnswer.memberId;
        }
      }
      const provider = findProvider(providerId);
      let resolvedApiKey: string | null = null;
      let shouldCheckSavedKey = true;
      let customResult: CustomFlowResult | null = null;

      if (provider.id === "custom") {
        customResult = await runCustomFlow(profile);
        resolvedApiKey = customResult.server.apiKey;
        shouldCheckSavedKey = false;
      } else if (provider.authType === "api_key") {
        const envKey = provider.authEnvVar ? process.env[provider.authEnvVar] : undefined;

        if (envKey && envKey.trim().length > 0) {
          console.log(chalk.green(`✔ Found ${provider.authEnvVar} in your environment variables.`));

          const envChoice = await inquirer.prompt<{
            use: "Use environment variable" | "Enter a different key";
          }>([
            {
              type: "select",
              name: "use",
              message: "Use this environment variable key or enter a different one?",
              choices: ["Use environment variable", "Enter a different key"]
            }
          ]);

          if (envChoice.use === "Use environment variable") {
            resolvedApiKey = envKey.trim();
            shouldCheckSavedKey = false;

            const saveEnvAnswer = await inquirer.prompt<{ shouldSaveEnvKey: boolean }>([
              {
                type: "confirm",
                name: "shouldSaveEnvKey",
                message: "Save this to config for future sessions?",
                default: false
              }
            ]);

            if (saveEnvAnswer.shouldSaveEnvKey) {
              const saveSpinner = ora("Saving API key...").start();
              const saveResult = await saveProviderApiKey(provider.id, resolvedApiKey, profile);
              if (saveResult.ok) {
                saveSpinner.succeed(`API key saved (${saveResult.storage} storage).`);
              } else {
                saveSpinner.fail(saveResult.message);
              }
            }
          }
        }

        if (shouldCheckSavedKey && !resolvedApiKey) {
          const existingKey = await getProviderApiKey(provider.id, profile);
          let shouldRequestReplacement = true;

          if (existingKey) {
            console.log(chalk.green(`✔ API key already configured for ${provider.label}`));

            const existingKeyAction = await inquirer.prompt<{ keyAction: "Use existing" | "Replace" }>([
              {
                type: "select",
                name: "keyAction",
                message: "Do you want to use the existing key or replace it?",
                choices: ["Use existing", "Replace"]
              }
            ]);

            if (existingKeyAction.keyAction === "Use existing") {
              resolvedApiKey = existingKey;
              shouldRequestReplacement = false;
            }
          }

          if (shouldRequestReplacement) {
            const promptedApiKey = await promptAndValidateApiKey(provider);
            if (!promptedApiKey) {
              console.log(chalk.yellow("Configuration cancelled."));
              return;
            }

            resolvedApiKey = promptedApiKey;

            const saveKeyAnswer = await inquirer.prompt<{ shouldSaveKey: boolean }>([
              {
                type: "confirm",
                name: "shouldSaveKey",
                message: "Save this key for future sessions?",
                default: true
              }
            ]);

            if (saveKeyAnswer.shouldSaveKey) {
              const saveSpinner = ora("Saving API key...").start();
              const saveResult = await saveProviderApiKey(provider.id, resolvedApiKey, profile);
              if (saveResult.ok) {
                saveSpinner.succeed(`API key saved (${saveResult.storage} storage).`);
              } else {
                saveSpinner.fail(saveResult.message);
              }
            }
          }
        }
      } else if (provider.id === "xai-oauth" || provider.id === "minimax-oauth") {
        await promptDeviceLogin(provider.id, provider.label);
        shouldCheckSavedKey = false;
      } else if (provider.id === "qwen-oauth") {
        const qwen = readQwenCliTokens();
        if (!qwen.ok) {
          console.log(chalk.yellow(`${qwen.message} ${QWEN_OAUTH_DISCONTINUED}`));
          return;
        }
        console.log(chalk.green(`\u2714 Qwen CLI sign-in found in ${qwen.path} (tokens refresh at runtime).`));
        shouldCheckSavedKey = false;
      } else if (provider.id === "azure-foundry") {
        await runAzureFoundryFlow();
        const promptedApiKey = await promptAndValidateApiKey(provider);
        if (!promptedApiKey) {
          console.log(chalk.yellow("Configuration cancelled."));
          return;
        }
        resolvedApiKey = promptedApiKey;
        const saveKeyAnswer = await inquirer.prompt<{ shouldSaveKey: boolean }>([
          {
            type: "confirm",
            name: "shouldSaveKey",
            message: "Save this key for future sessions?",
            default: true
          }
        ]);
        if (saveKeyAnswer.shouldSaveKey) {
          const saveSpinner = ora("Saving API key...").start();
          const saveResult = await saveProviderApiKey(provider.id, resolvedApiKey, profile);
          if (saveResult.ok) {
            saveSpinner.succeed(`API key saved (${saveResult.storage} storage).`);
          } else {
            saveSpinner.fail(saveResult.message);
          }
        }
        shouldCheckSavedKey = false;
      } else if (!provider.live) {
        console.log(chalk.yellow(provider.authInstructions));
        return;
      } else if (provider.authType === "oauth") {
        if (readSubscriptionTokens()) {
          console.log(chalk.green("✔ ChatGPT subscription already connected."));
          const again = await inquirer.prompt<{ res: boolean }>([
            {
              type: "confirm",
              name: "res",
              message: "Use the existing subscription sign-in or sign in again?",
              default: false
            }
          ]);
          if (again.res) {
            await promptSubscriptionLogin();
          }
        } else {
          await promptSubscriptionLogin();
        }
        shouldCheckSavedKey = false;
      } else if (provider.authType === "none") {
        console.log(chalk.yellow("No API key needed. Make sure the local server is running."));
      }

      let model: { id: string; label: string };
      if (customResult) {
        model = { id: customResult.modelId, label: customResult.label };
      } else {
        const liveProvider = await withLiveModels(provider, resolvedApiKey);
        const modelAnswer = await inquirer.prompt<{ modelId: string }>([
          {
            type: "search",
            name: "modelId",
            message: `Select a model from ${provider.label}:`,
            pageSize: 14,
            source: (term: string | undefined) => buildModelChoices(liveProvider, term)
          }
        ]);

        const found = liveProvider.models.find((item) => item.id === modelAnswer.modelId);
        if (!found) {
          throw new Error(`Model not found for provider ${provider.id}: ${modelAnswer.modelId}`);
        }
        model = found;
      }

      console.log(chalk.dim(`Model ID will be: ${model.id}`));
      if (customResult) {
        console.log(chalk.dim(`Server     : ${customResult.server.baseUrl} (${customResult.server.style} style)`));
      }

      const selectionSpinner = ora("Saving selected provider and model...").start();
      saveSelectedConfig(provider.id, model.id, profile);
      selectionSpinner.succeed("Selection saved.");

      const apiKeyDisplay = provider.authType === "none" ? "Not required" : maskApiKey(resolvedApiKey);

      printConfirmationBox({
        providerLabel: provider.label,
        modelLabel: model.label,
        modelId: model.id,
        apiKeyDisplay
      });

      const nextActionAnswer = await inquirer.prompt<{ nextAction: NextAction }>([
        {
          type: "select",
          name: "nextAction",
          message: "What would you like to do next?",
          choices: [
            "Copy model ID to clipboard",
            "Export config as .env snippet",
            "Start over",
            "Exit"
          ]
        }
      ]);

      if (nextActionAnswer.nextAction === "Copy model ID to clipboard") {
        const clipboardSpinner = ora("Copying model ID to clipboard...").start();
        await clipboardy.write(model.id);
        clipboardSpinner.succeed("Model ID copied to clipboard.");
      }

      if (nextActionAnswer.nextAction === "Export config as .env snippet") {
        const exportSpinner = ora("Exporting .env snippet...").start();
        const exportKey = provider.authType === "api_key" ? resolvedApiKey : null;

        try {
          const extraEntries: Array<[string, string]> = customResult
            ? [
                ["CUSTOM_BASE_URL", customResult.server.baseUrl],
                ["CUSTOM_API_STYLE", customResult.server.style]
              ]
            : [];
          if (provider.id === "azure-foundry") {
            const azure = getAzureFoundrySettings(profile);
            if (azure) extraEntries.push(["AZURE_FOUNDRY_BASE_URL", azure.baseUrl]);
          }
          const outputPath = exportEnvSnippet(model.id, provider.authEnvVar, exportKey, { extraEntries });
          exportSpinner.succeed(`Exported configuration to ${outputPath}`);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Unknown error";
          exportSpinner.fail(`Could not export configuration: ${message}`);
        }
      }

      if (nextActionAnswer.nextAction === "Start over") {
        shouldRestart = true;
      }

      if (nextActionAnswer.nextAction === "Exit") {
        console.log(chalk.green("Done! Happy building. 🚀"));
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error(chalk.red(`Interactive flow failed: ${message}`));
  }
}
