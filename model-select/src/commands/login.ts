import chalk from "chalk";
import { loginWithDeviceCode } from "../utils/subscription.js";
import { loginXaiDevice, loginMinimaxDevice } from "../utils/oauth.js";

export async function runLoginCommand(providerSlug?: string): Promise<void> {
  const slug = (providerSlug ?? "").trim().toLowerCase() || "openai-codex";
  if (slug === "xai-oauth" || slug === "minimax-oauth") {
    try {
      if (slug === "xai-oauth") await loginXaiDevice();
      else await loginMinimaxDevice();
      console.log();
      console.log("Login successful!");
      console.log(chalk.dim("Tokens are stored in storage/llm-device-oauth.json (never in .env files)."));
    } catch (error) {
      console.error(chalk.red(error instanceof Error ? error.message : "Unknown error"));
    }
    return;
  }
  if (slug !== "openai-codex") {
    console.error(chalk.red(`Unknown sign-in provider "${slug}". Use openai-codex, xai-oauth or minimax-oauth.`));
    return;
  }
  console.log("Signing in to OpenAI Codex...");
  console.log("(Crawl-Job creates its own session \u2014 won't affect Codex CLI or VS Code)");
  console.log();
  try {
    const tokens = await loginWithDeviceCode({
      onUserCode: (code) => {
        console.log("To continue, follow these steps:\n");
        console.log("  1. Open this URL in your browser:");
        console.log(chalk.blue(`     ${code.url}\n`));
        console.log("  2. Enter this code:");
        console.log(chalk.blue(`     ${code.userCode}\n`));
        console.log("Waiting for sign-in... (press Ctrl+C to cancel)");
      },
    });
    console.log();
    console.log("Login successful!");
    if (tokens.accountId) console.log(chalk.dim(`Account: ${tokens.accountId}`));
    console.log(chalk.dim("Tokens are stored in storage/llm-subscription.json (never in .env files)."));
  } catch (error) {
    console.log(chalk.red("Subscription sign-in failed."));
    console.error(chalk.red(error instanceof Error ? error.message : "Unknown error"));
  }
}
