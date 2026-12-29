#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { ModelProvider } from "@harness/core";
import {
  createAnthropicProvider,
  createOpenAIProvider,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_OPENAI_REFLECTION_MODEL,
} from "@harness/providers";
import { createApp, newSessionId } from "./app.ts";
import type { ReadLine } from "./approve.ts";
import { type CliOptions, parseCliArgs, USAGE, UsageError } from "./args.ts";
import { EchoProvider } from "./echo-provider.ts";
import { runHeadless } from "./headless.ts";
import { runRepl } from "./repl.ts";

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

  const sessionId = newSessionId();
  let provider: ModelProvider;
  let reflectionProvider: ModelProvider | undefined;
  try {
    provider = createProvider(options, sessionId);
    reflectionProvider = options.reflect ? createReflectionProvider(options) : undefined;
  } catch (error) {
    console.error(`Could not start the ${options.provider} provider: ${errorMessage(error)}`);
    return 1;
  }
  const workspaceFolder = options.workspace ?? process.cwd();
  const providerForModel = (model: string) => createProvider({ ...options, model }, sessionId);
  if (options.prompt !== undefined) {
    return runHeadless({
      provider,
      workspaceFolder,
      effort: options.effort,
      prompt: options.prompt,
      sessionId,
      providerForModel,
      tavilyApiKey: process.env.TAVILY_API_KEY,
      hiddenSkills: options.hiddenSkills,
      out: (text) => process.stdout.write(text),
      err: (text) => process.stderr.write(text),
    });
  }

  const write = (text: string) => process.stdout.write(text);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // The iterator buffers lines, so piped input isn't lost while a turn is running.
  const lines = rl[Symbol.asyncIterator]();
  const readLine: ReadLine = async (prompt = "> ") => {
    rl.setPrompt(prompt);
    rl.prompt();
    const next = await lines.next();
    return next.done ? null : next.value;
  };

  try {
    let app: Awaited<ReturnType<typeof createApp>>;
    try {
      app = await createApp({
        provider,
        workspaceFolder,
        effort: options.effort,
        readLine,
        write,
        ...(reflectionProvider === undefined ? {} : { reflectionProvider }),
        providerForModel,
        tavilyApiKey: process.env.TAVILY_API_KEY,
        hiddenSkills: options.hiddenSkills,
        sessionId,
      });
    } catch (error) {
      console.error(`Could not start: ${errorMessage(error)}`);
      return 1;
    }

    const model = "model" in provider ? ` ${String(provider.model)}` : "";
    console.log(
      `agent-harness (study project): ${provider.name}${model}, effort ${options.effort}`,
    );
    console.log(`Workspace: ${app.workspace.root} (you approve every change)`);
    for (const notice of app.notices) console.log(notice);
    console.log("Type /help for commands.\n");

    let end: Awaited<ReturnType<typeof runRepl>>;
    try {
      end = await runRepl(app.session, readLine, write, app.repl);
    } finally {
      // The memory review below needs no MCP server.
      await app.close();
    }
    // After Ctrl+D there's no one left to approve suggestions, so the review only runs on /exit.
    if (end === "exit" && reflectionProvider !== undefined) {
      try {
        await app.reflect();
      } catch (error) {
        console.error(`The memory review failed: ${errorMessage(error)}`);
      }
    }
  } finally {
    rl.close();
  }
  return 0;
}

function createProvider(options: CliOptions, sessionId: string): ModelProvider {
  if (options.provider === "fake") {
    return new EchoProvider();
  }
  const settings = options.model === undefined ? {} : { model: options.model };
  if (options.provider === "anthropic") {
    // Credentials come from ANTHROPIC_API_KEY or an `ant auth login` profile.
    return createAnthropicProvider(settings);
  }
  // One cache key per session keeps its turns on the same OpenAI prompt cache.
  return createOpenAIProvider({ ...settings, promptCacheKey: `agent-harness-${sessionId}` });
}

// The review is a short, cheap pass, so it uses a smaller model at low effort.
function createReflectionProvider(options: CliOptions): ModelProvider | undefined {
  if (options.provider === "fake") return undefined;
  if (options.provider === "anthropic") {
    return createAnthropicProvider({ model: options.reflectModel ?? DEFAULT_ANTHROPIC_MODEL });
  }
  return createOpenAIProvider({ model: options.reflectModel ?? DEFAULT_OPENAI_REFLECTION_MODEL });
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
