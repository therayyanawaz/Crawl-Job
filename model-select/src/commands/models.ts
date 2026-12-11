import chalk from "chalk";
import { Command } from "commander";
import inquirer from "inquirer";
import ora from "ora";
import { getCustomServerSettings, getProviderApiKey } from "../utils/config.js";
import {
  fetchCustomModels,
  normalizeCustomStyle,
  toCustomModelId,
  type CustomServerConfig
} from "../utils/custom.js";

export interface ModelsCommandOptions {
  baseUrl?: string;
  apiStyle?: string;
  apiKey?: string;
  profile?: string;
}

/**
 * `models` command: reads the model list from a custom server base URL and
 * prints the names. With `--pick`, the user selects one and the full
 * `custom/<name>` model ID is printed for use in MODEL_ID.
 */
export async function runModelsCommand(options: ModelsCommandOptions = {}): Promise<void> {
  const profile = options.profile?.trim() || "default";
  const saved = getCustomServerSettings(profile);

  const baseUrl = (options.baseUrl ?? saved?.baseUrl ?? "").trim();
  if (!baseUrl) {
    console.log(
      chalk.yellow(
        "No base URL given. Pass --base-url <url> or run the interactive setup for the custom provider first."
      )
    );
    return;
  }

  const style = normalizeCustomStyle(options.apiStyle ?? saved?.apiStyle);
  if (!style) {
    console.log(chalk.red(`Unknown style "${options.apiStyle}". Use "openai" or "anthropic".`));
    return;
  }

  const apiKey = options.apiKey ?? (await getProviderApiKey("custom", profile)) ?? null;
  const server: CustomServerConfig = { baseUrl, apiKey: apiKey || null, style };

  const spinner = ora(`Fetching models from ${baseUrl}...`).start();
  const fetched = await fetchCustomModels(server);
  if (!fetched.ok) {
    spinner.fail(fetched.message);
    return;
  }
  spinner.succeed(fetched.message);

  for (const name of fetched.models) {
    console.log(`  ${name}`);
  }
}

/** Interactive variant used by `--pick`: fetch, offer the list, print the chosen model ID. */
export async function runModelsPickCommand(options: ModelsCommandOptions = {}): Promise<void> {
  const profile = options.profile?.trim() || "default";
  const saved = getCustomServerSettings(profile);

  const baseUrl = (options.baseUrl ?? saved?.baseUrl ?? "").trim();
  if (!baseUrl) {
    console.log(chalk.yellow("No base URL given. Pass --base-url <url>."));
    return;
  }

  const style = normalizeCustomStyle(options.apiStyle ?? saved?.apiStyle);
  if (!style) {
    console.log(chalk.red(`Unknown style "${options.apiStyle}". Use "openai" or "anthropic".`));
    return;
  }

  const apiKey = options.apiKey ?? (await getProviderApiKey("custom", profile)) ?? null;
  const server: CustomServerConfig = { baseUrl, apiKey: apiKey || null, style };

  const spinner = ora(`Fetching models from ${baseUrl}...`).start();
  const fetched = await fetchCustomModels(server);
  if (!fetched.ok) {
    spinner.fail(fetched.message);
    return;
  }
  spinner.succeed(fetched.message);

  const manualValue = "__manual__";
  const answer = await inquirer.prompt<{ model: string }>([
    {
      type: "select",
      name: "model",
      message: "Select a model:",
      choices: [
        ...fetched.models.map((name) => ({ name, value: name })),
        { name: "Type a model name manually...", value: manualValue }
      ],
      pageSize: 16
    }
  ]);

  let chosen = answer.model;
  if (chosen === manualValue) {
    const manual = await inquirer.prompt<{ modelName: string }>([
      {
        type: "input",
        name: "modelName",
        message: "Type the full model name:",
        validate: (value: string) => (value.trim().length > 0 ? true : "Model name must not be empty")
      }
    ]);
    chosen = manual.modelName.trim();
  }

  console.log(chalk.green(`MODEL_ID=${toCustomModelId(chosen)}`));
}

/** Registers the `models` subcommand on the root program. */
export function registerModelsCommand(program: Command): void {
  program
    .command("models")
    .description("Fetch the model list from a custom server base URL (custom provider)")
    .option("--base-url <url>", "Base URL of the custom server")
    .option("--style <style>", "Request style: openai or anthropic")
    .option("--api-key <key>", "API key for the custom server")
    .option("--pick", "Interactively pick a model and print its MODEL_ID")
    .action(async (options: { baseUrl?: string; apiStyle?: string; apiKey?: string; pick?: boolean }) => {
      const resolvedProfile = (program.opts<{ profile?: string }>().profile ?? "default").trim() || "default";
      if (options.pick) {
        await runModelsPickCommand({ ...options, profile: resolvedProfile });
      } else {
        await runModelsCommand({ ...options, profile: resolvedProfile });
      }
    });
}
