import chalk from "chalk";
import ora from "ora";
import { loginWithDeviceCode } from "../utils/subscription.js";

export async function runLoginCommand(): Promise<void> {
  const spinner = ora("Waiting for you to approve the device code...").start();
  try {
    const tokens = await loginWithDeviceCode({
      onUserCode: (code) => {
        spinner.stop();
        console.log(chalk.cyan(`Open ${code.url} in your browser and enter this code:`));
        console.log(chalk.bold.green(code.userCode));
        console.log(chalk.dim("The code expires in 15 minutes. Your ChatGPT subscription covers usage — no API key is needed."));
        spinner.start("Waiting for approval...");
      },
    });
    spinner.succeed(
      tokens.accountId
        ? `ChatGPT subscription connected (account ${tokens.accountId}).`
        : "ChatGPT subscription connected.",
    );
    console.log(chalk.dim("Tokens are stored in storage/llm-subscription.json (never in .env files)."));
  } catch (error) {
    spinner.fail("Subscription sign-in failed.");
    console.error(chalk.red(error instanceof Error ? error.message : "Unknown error"));
  }
}
