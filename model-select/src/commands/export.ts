import { appendFileSync, existsSync, readFileSync } from "node:fs";
import chalk from "chalk";
import inquirer from "inquirer";
import ora from "ora";
import { getProviderById } from "../data/providers.js";
import { exportEnvSnippet, getAzureFoundrySettings, getCustomServerSettings, getProviderApiKey, getSelectedConfig } from "../utils/config.js";
import { normalizeCustomStyle } from "../utils/custom.js";

function isEnvFileIgnored(gitignoreContent: string): boolean {
  const ignoredEntries = gitignoreContent
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  return ignoredEntries.includes(".env.modelselect");
}

export async function runExportCommand(profile: string): Promise<void> {
  try {
    const selected = getSelectedConfig(profile);

    if (!selected.providerId || !selected.modelId) {
      console.log(chalk.yellow(`No saved configuration found for profile "${profile}". Run model-select first.`));
      return;
    }

    const provider = getProviderById(selected.providerId);
    if (!provider) {
      console.log(chalk.red("Saved provider could not be found in the current provider catalog."));
      return;
    }

    const isCustom = provider.id === "custom";
    const apiKey = provider.authType === "api_key" ? await getProviderApiKey(provider.id, profile) : null;

    // The custom provider key is optional (local servers). A missing key
    // there is not an error; a missing key anywhere else is.
    if (provider.authType === "api_key" && !isCustom && !apiKey) {
      console.log(chalk.red(`No saved API key found for ${provider.label} in profile "${profile}".`));
      return;
    }

    const extraEntries: Array<[string, string]> = [];
    if (isCustom) {
      const settings = getCustomServerSettings(profile);
      if (!settings) {
        console.log(
          chalk.red(
            "No custom-server settings saved for this profile. Run the interactive setup for the custom provider first."
          )
        );
        return;
      }
      const style = normalizeCustomStyle(settings.apiStyle);
      if (!style) {
        console.log(chalk.red(`Saved custom style "${settings.apiStyle}" is not valid. Use "openai" or "anthropic".`));
        return;
      }
      extraEntries.push(["CUSTOM_BASE_URL", settings.baseUrl], ["CUSTOM_API_STYLE", style]);
    }

    if (provider.id === "azure-foundry") {
      const azure = getAzureFoundrySettings(profile);
      if (!azure) {
        console.log(
          chalk.red(
            "No Azure Foundry endpoint saved for this profile. Run the interactive setup for Azure Foundry first."
          )
        );
        return;
      }
      extraEntries.push(["AZURE_FOUNDRY_BASE_URL", azure.baseUrl]);
    }

    const spinner = ora("Exporting configuration to .env.modelselect...").start();
    const outputPath = exportEnvSnippet(selected.modelId, provider.authEnvVar, apiKey, { extraEntries });
    spinner.succeed(`Exported configuration to ${outputPath}`);

    const gitignorePath = `${process.cwd()}/.gitignore`;

    if (!existsSync(gitignorePath)) {
      console.log(chalk.yellow("⚠ No .gitignore found. Consider creating one to avoid committing API keys."));
      return;
    }

    const gitignoreContent = readFileSync(gitignorePath, "utf-8");

    if (!isEnvFileIgnored(gitignoreContent)) {
      console.log(
        chalk.yellow("⚠ WARNING: .env.modelselect contains API keys and is NOT in your .gitignore!")
      );
      console.log(chalk.yellow(" Run: echo '.env.modelselect' >> .gitignore"));

      const addIgnoreAnswer = await inquirer.prompt<{ shouldAdd: boolean }>([
        {
          type: "confirm",
          name: "shouldAdd",
          message: "Add .env.modelselect to .gitignore automatically?",
          default: true
        }
      ]);

      if (addIgnoreAnswer.shouldAdd) {
        appendFileSync(gitignorePath, "\n.env.modelselect\n", "utf-8");
        console.log(chalk.green("✔ Added .env.modelselect to .gitignore"));
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error(chalk.red(`Failed to export configuration: ${message}`));
  }
}
