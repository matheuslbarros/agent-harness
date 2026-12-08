#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { type ModelProvider, Session } from "@harness/core";
import { createAnthropicProvider, createOpenAIProvider } from "@harness/providers";
import { type CliOptions, parseCliArgs, USAGE, UsageError } from "./args.ts";
import { EchoProvider } from "./echo-provider.ts";
import { createRenderer } from "./render.ts";
import { runRepl } from "./repl.ts";

const SYSTEM_PROMPT = `You are a helpful assistant running inside a small study harness.
You have no tools yet, so answer from what you know and say when you're unsure.`;

async function main(): Promise<number> {
  let options: CliOptions;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  loadDotEnv();
  if (options.provider === "openai" && !process.env.OPENAI_API_KEY) {
    console.error("OPENAI_API_KEY is not set. Copy .env.example to .env and add your key,");
    console.error("or run with --provider fake to try the chat without an API.");
    return 1;
  }

  let provider: ModelProvider;
  try {
    provider = createProvider(options);
  } catch (error) {
    console.error(`Could not start the ${options.provider} provider: ${errorMessage(error)}`);
    return 1;
  }
  const session = new Session({ provider, systemPrompt: SYSTEM_PROMPT, effort: options.effort });
  const write = (text: string) => process.stdout.write(text);
  session.events.on(createRenderer(write));

  const model = "model" in provider ? ` ${String(provider.model)}` : "";
  console.log(`agent-harness (study project): ${provider.name}${model}, effort ${options.effort}`);
  console.log("Type /help for commands.\n");

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });
  // The iterator buffers lines, so piped input isn't lost while a turn is running.
  const lines = rl[Symbol.asyncIterator]();
  async function readLine(): Promise<string | null> {
    rl.prompt();
    const next = await lines.next();
    return next.done ? null : next.value;
  }

  try {
    await runRepl(session, readLine, write);
  } finally {
    rl.close();
  }
  return 0;
}

function createProvider(options: CliOptions): ModelProvider {
  if (options.provider === "fake") {
    return new EchoProvider();
  }
  const settings = options.model === undefined ? {} : { model: options.model };
  if (options.provider === "anthropic") {
    // Credentials come from ANTHROPIC_API_KEY or an `ant auth login` profile.
    return createAnthropicProvider(settings);
  }
  return createOpenAIProvider(settings);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Reads .env from the repo root or the current folder, without overriding variables already set.
function loadDotEnv(): void {
  const candidates = [join(import.meta.dirname, "../../../.env"), join(process.cwd(), ".env")];
  const path = candidates.find((candidate) => existsSync(candidate));
  if (path !== undefined) {
    process.loadEnvFile(path);
  }
}

process.exitCode = await main();
