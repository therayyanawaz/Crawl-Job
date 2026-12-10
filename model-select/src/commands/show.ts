import chalk from "chalk";
import { getProviderById, getModelById } from "../data/providers.js";
import { getCustomServerSettings, getProviderApiKey, getSelectedConfig, maskApiKey } from "../utils/config.js";
import { readSubscriptionTokens } from "../utils/subscription.js";

export async function runShowCommand(profile: string): Promise<void> {
  try {
    const selected = getSelectedConfig(profile);

    if (!selected.providerId || !selected.modelId) {
      console.log(chalk.yellow(`No configuration saved yet for profile "${profile}".`));
      return;
    }

    const provider = getProviderById(selected.providerId);
    const catalogModel = getModelById(selected.providerId, selected.modelId);

    if (!provider) {
      console.log(chalk.yellow("Saved configuration references an unknown provider or model."));
      return;
    }

    // The custom provider stores the user's own model name, which is not in
    // the catalog. The saved name is the label; the catalog entry is only the
    // placeholder used by the interactive flow.
    const isCustom = provider.id === "custom";
    const model = isCustom
      ? catalogModel ?? { id: selected.modelId, label: selected.modelId.replace(/^custom\//, "") }
      : catalogModel;

    if (!model) {
      console.log(chalk.yellow("Saved configuration references an unknown provider or model."));
      return;
    }

    let apiKeyDisplay: string;
    if (provider.authType === "none") {
      apiKeyDisplay = "Not required";
    } else if (provider.authType === "oauth") {
      const tokens = readSubscriptionTokens();
      apiKeyDisplay = tokens
        ? `ChatGPT subscription${tokens.accountId ? ` (account ${tokens.accountId})` : ""}`
        : "Not signed in — run `model-select login`";
    } else {
      apiKeyDisplay = maskApiKey(await getProviderApiKey(provider.id, profile));
    }

    console.log(chalk.cyan(`Current saved configuration (profile: ${profile}):`));
    console.log(`Provider : ${provider.label}`);
    console.log(`Model    : ${model.label}`);
    console.log(`Model ID : ${model.id}`);
    console.log(`API Key  : ${apiKeyDisplay}`);
    if (isCustom) {
      const settings = getCustomServerSettings(profile);
      if (settings) {
        console.log(`Base URL : ${settings.baseUrl}`);
        console.log(`Style    : ${settings.apiStyle}`);
      } else {
        console.log(chalk.yellow("Base URL : not saved — run the interactive setup for the custom provider."));
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error(chalk.red(`Failed to show configuration: ${message}`));
  }
}
