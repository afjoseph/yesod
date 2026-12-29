import * as log from "./log.ts";
import * as crypto from "node:crypto";
import * as types from "./types.ts";
import * as parser from "./parser.ts";
import * as runner from "./runner.ts";
import * as secrets from "./secrets/secrets.ts";
import * as sh from "yesod/shell";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as projectcommon from "./common.ts";
import dayjs from "dayjs";

// Make an INVOCATIONID and set it for the whole process
const INVOCATIONID = `INVO${crypto.randomBytes(4).toString("hex")}`;
// Set it for the whole process
process.env.INVOCATIONID = INVOCATIONID;

export async function main(opts: types.InstanceOptions): Promise<void> {
  // Ensure requirements
  await projectcommon.ensureGitRepoAndOSX();

  // Assign defaults
  if (!opts.logsPrefix) {
    opts.logsPrefix = "YESOD";
  }
  if (!opts.logsDir) {
    opts.logsDir = await projectcommon.getOrCreateDefaultLogsDir();
  }
  if (!opts.logger) {
    opts.logger = log.createDefaultLogger(opts.logsPrefix);
  }

  // Register default commands
  const commandMap: Record<string, types.CommandDefinition> = {
    ...installDefaultYesodCommands(opts.logger.child("yesod")),
    ...installYesodSecretsCommands(opts.logger.child("yesodsecrets")),
  };
  for (const [name, def] of Object.entries(opts.commands)) {
    commandMap[name] = def;
  }

  // Check if help is requested
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    console.log(`Usage: ./x 'YESOD_EXPRESSION'`);
    if (opts.commandsPath) {
      console.log(
        `See ${opts.commandsPath} for available commands and usage\n`,
      );
    }
    return;
  }

  // Make log file, set it for the whole process and start teeing
  const logFilePath = await makeLogFile(opts.logsPrefix, opts.logsDir);
  process.env.YESOD_LOG_FILE = logFilePath;
  console.log(`[${opts.logsPrefix}] Logging to ${logFilePath}`);
  const stopTeeingToLogFile = startTee(logFilePath);

  // Install handlers
  await installSignalHandler();
  await installUncaughtExceptionHandler();
  await installExitHandler({
    logsPrefix: opts.logsPrefix,
    logsDir: opts.logsDir,
    logFilePath,
    stopTeeingToLogFile,
    onExit: opts.onExit,
  });

  // Run lifecycle
  await printInvocationReceipt(args, false);
  await opts.onInit?.();
  try {
    // Join args and tokenize
    const input = args.join(" ");
    const statements = parser.tokenize(input);

    // Validate commands before executing
    const errors = runner.validateStatements(statements, commandMap);
    if (errors.length > 0) {
      opts.logger.error(`Validation failed with ${errors.length} error(s):`);
      for (const err of errors) {
        opts.logger.error(`  - ${err}`);
      }
      throw new Error(`Validation failed: ${errors.join("; ")}`);
    }

    // Execute and log summary
    const result = await runner.executeStatements(
      opts.logger,
      statements,
      commandMap,
    );
    runner.logExecutionSummary(opts.logger, result);
  } catch (err) {
    // If the error is not a known ShellError, we don't know how to handle it.
    // Just rethrow
    if (!(err instanceof sh.ShellError)) {
      throw err;
    }

    opts.logger.error(sh.humanizeShellError(err));
    process.exit(1);
  }

  await printInvocationReceipt(args, true);
}

// installExitHandler sets up a process.on("exit") handler that will call the
// provided onExit callback, stop teeing to log file, and generally
// finalize the process
async function installExitHandler(opts: {
  logsPrefix: string;
  logsDir: string;
  logFilePath: string;
  stopTeeingToLogFile: () => void;
  onExit?: (ctx: types.OnExitContext) => void;
}): Promise<void> {
  process.on("exit", (exitcode) => {
    // Stop teeing
    opts.stopTeeingToLogFile();

    try {
      opts.onExit?.({
        logsDir: opts.logsDir,
        logFilePath: opts.logFilePath,
        exitCode: exitcode,
      });
    } catch (err) {
      console.error(
        `[${opts.logsPrefix}] Error in onExit callback: ${err instanceof Error ? err.stack : String(err)}`,
      );
    }

    console.log(`[${opts.logsPrefix}] InvocationID: ${INVOCATIONID}`);
    console.log(`[${opts.logsPrefix}] Log file: ${opts.logFilePath}`);
  });
}

// installUncaughtExceptionHandler sets up a handler for uncaught exceptions
// that just logs and exits
async function installUncaughtExceptionHandler(): Promise<void> {
  process.on("uncaughtException", (err) => {
    console.error(
      `[uncaughtException] Uncaught exception: ${err instanceof Error ? err.stack : String(err)}`,
    );
    process.exit(1);
  });
}

// installSignalHandler sets up handlers for SIGINT/SIGTERM
async function installSignalHandler(): Promise<void> {
  // Essentially catch handlers and exit with code 1
  // XXX <29-10-2026,afjoseph> If we wanna be pedantic about it, we should
  // probably exit with the same code as the signal (+128, if I remember
  // correctly), but not an issue now
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      // Don't exit if there are other listeners for this signal. This is
      // important since commands like the ones in commands_excvback.ts
      // actually own the signal and can handle it themselves
      if (process.listenerCount(signal) > 1) {
        console.warn(
          `[${signal}] Signal received, but there are other listeners. Not exiting`,
        );
        return;
      }
      process.exit(1);
    });
  }
}

// makeLogFile creates a log file in logsDir, returning the path to the log
// file
async function makeLogFile(
  logsPrefix: string,
  logsDir: string,
): Promise<string> {
  // Create logs directory if it doesn't exist
  // Create log file name with timestamp, username, and invocation ID
  const logFileName = `${logsPrefix}_${dayjs().format("YYMMDDHHmmss")}_${os.userInfo().username}_${INVOCATIONID}.log`;

  return path.join(logsDir, logFileName);
}

// startTee copies all stdout/stderr from this process into logFilePath,
// essentially "teeing" the output. It returns a function that restores the
// original stdout/stderr streams and closes the log file, which is meant to be
// called on process exit
function startTee(logFilePath: string): () => void {
  // Open log file
  const fd = fs.openSync(logFilePath, "a");
  // Get current streams for thsi process
  const processStdioStreams = [process.stdout, process.stderr];

  // Save original stream writers
  const originalProcessStdioWriters = processStdioStreams.map((s) =>
    s.write.bind(s),
  );

  // For each stream, override the write method to write to both the log file
  // and the original stream. Essentially, making a "tee"
  for (let i = 0; i < processStdioStreams.length; i++) {
    const stream = processStdioStreams[i]!;
    const originalWriter = originalProcessStdioWriters[i]!;

    // Override
    stream.write = (chunk: string | Uint8Array, ...rest: any[]): boolean => {
      // Write to tee'd log file
      // XXX <29-10-2026,afjoseph> I tried to do it with fs.writeSync, but it
      // failed with a type issue and took some research to find that
      // appendFileSync is a better fit for the same thing: I believe the two
      // functions are close-enough in ambiguity to merit a comment
      fs.appendFileSync(fd, chunk);
      // Write to original stream
      return Reflect.apply(originalWriter, stream, [chunk, ...rest]);
    };
  }

  // Restore original writers on exit
  return () => {
    for (let i = 0; i < processStdioStreams.length; i++) {
      const stream = processStdioStreams[i]!;
      const originalWriter = originalProcessStdioWriters[i]!;
      stream.write = originalWriter;
    }
    fs.closeSync(fd);
  };
}

// printInvocationReceipt prints a receipt of the invocation to stdout and
// copies it to the clipboard in an acceptable format
async function printInvocationReceipt(args: string[], showSuccess: boolean) {
  // const quiet$$ = sh.$$({ quiet: true });
  const repoName = (
    await sh.$q`basename $(git rev-parse --show-toplevel)`.text()
  ).trim();
  // HEAD does not resolve before the first commit (e.g., right after `git init`)
  // - Read stdout, since text() includes stderr
  const branch = (
    await sh.$q`git rev-parse --abbrev-ref HEAD`.nothrow()
  ).stdout.trim();
  const shortCommitHash =
    (await sh.$q`git rev-parse --short HEAD`.nothrow()).stdout.trim() ||
    "nocommits";
  const repoInfo = `${repoName}:${branch}:${shortCommitHash}`;
  const invocationBlock = `// ${INVOCATIONID}
// ${repoInfo}${showSuccess ? "\n// RAN SUCCESSFULLY" : ""}
./x ${quoteArgs(args)}`;
  console.log(`\n${invocationBlock}\n`);
  // Copy to clipboard for easy pasting into notes
  await sh.$q`echo ${invocationBlock} | pbcopy`;
}

// Get a required named arg or die a horrible death
function mustGetNamedArg(
  named: Record<string, string | undefined>,
  name: string,
): string {
  const value = named[name];
  if (!value) {
    throw new Error(`Missing required argument: ${name}`);
  }
  return value;
}

// Install commands for the YesodSecrets subsystem
function installYesodSecretsCommands(
  logger: log.Logger,
): Record<string, types.CommandDefinition> {
  return {
    "yesod:install-keypair": {
      description: "Generate a YesodSecrets keypair for this project",
      action: async () => await secrets.generateAndInstallKeypair(logger),
    },
    "yesod:install-store": {
      description: "Create the YesodSecrets store in this Git repo",
      action: async () => await secrets.initAndInstallSecretStore(logger),
    },
    "yesod:login": {
      description:
        "Start a YesodSecrets session, or extend the live one, without unlocking the store",
      action: async () => await secrets.login(logger),
    },
    "yesod:unlock-store": {
      description:
        "Decrypt the YesodSecrets store into a temporary unlocked file",
      argsDescription: ["REQUIRED outpath: Where to write the unlocked file"],
      action: async (_positional, named) =>
        await secrets.unlockStore(logger, mustGetNamedArg(named, "outpath")),
    },
    "yesod:lock-store": {
      description:
        "Encrypt the YesodSecrets unlocked file from the temporary unlocked file (i.e., the result of unlock-store)",
      argsDescription: [
        "REQUIRED inpath: Path to the unlocked file to encrypt and store in the YesodSecrets store (i.e., the result of unlock-store)",
      ],
      action: async (_positional, named) =>
        await secrets.lockStore(logger, mustGetNamedArg(named, "inpath")),
    },
    "yesod:print-pubkeyshorthash": {
      description:
        "Print the PubKeyShortHash of the installed YesodSecrets keypair for this Git project",
      action: async () => await secrets.printPubKeyShortHash(),
    },
  };
}

function installDefaultYesodCommands(
  logger: log.Logger,
): Record<string, types.CommandDefinition> {
  return {
    "yesod:install-x": {
      description: "Install the ./x script into this Git project",
      action: async () => {
        // Add a file at root called ./x
        const xFilePath = path.join(
          await projectcommon.getGitProjectRoot(),
          "x",
        );
        // Nuke it if it already exists
        if (fs.existsSync(xFilePath)) {
          fs.unlinkSync(xFilePath);
        }
        // Write
        fs.writeFileSync(
          xFilePath,
          `#!/usr/bin/env bash
SCRIPT_DIR="$(dirname "$(realpath "\${BASH_SOURCE[0]}")")"
(cd "\${SCRIPT_DIR}"/instigator && yarn tsx src/index.ts "$@")
`,
        );
        // Make it executable
        fs.chmodSync(xFilePath, 0o755);
        logger.info(`Installed ./x script at ${xFilePath}`);
      },
    },
  };
}

// Single-quote each arg so the receipt can be pasted back into a shell
function quoteArgs(args: string[]): string {
  return args.map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(" ");
}

export function getInvocationID(): string {
  return INVOCATIONID;
}

// Reexport OnExitContext for convenience of callers
export type OnExitContext = types.OnExitContext;
