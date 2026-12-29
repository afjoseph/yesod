import * as sh from "./shell.ts";
import * as path from "node:path";
import * as os from "node:os";
import fs from "node:fs";

export async function getOrCreateDefaultLogsDir(): Promise<string> {
  // Logs are in the project's git root, in a directory called __logs
  const logsDir = path.join(await getGitProjectRoot(), "__logs");
  // Create the directory if it doesn't exist
  if (!fs.existsSync(logsDir)) {
    fs.mkdirSync(logsDir, { recursive: true });
  }
  return logsDir;
}

export async function getGitProjectRoot(): Promise<string> {
  return (await sh.$q`git rev-parse --show-toplevel`.text()).trim();
}

export async function tryGetGitHeadCommitHash(): Promise<string> {
  // XXX <29-12-2026,afjoseph> Without `--verify`, Git will print just HEAD if
  // the repo has no commits (which is the case in the test suite)
  const ret = await sh.$q`git rev-parse --verify HEAD`.nothrow();
  if (ret.exitCode !== 0) {
    return "nohead";
  }
  if (ret.stdout.trim().length === 0) {
    return "nohead";
  }
  return ret.stdout.trim();
}

export async function getGitProjectName(): Promise<string> {
  // Get .git directory
  const gitCommonDir = (
    await sh.$q`git rev-parse --git-common-dir`.text()
  ).trim();
  // Resolve it to an absolute path
  const resolvedGitCommonDir = path.resolve(gitCommonDir);
  // Get the parent directory of the .git directory, which is the project root
  const parentDir = path.dirname(resolvedGitCommonDir);
  // Get the basename for that
  return path.basename(parentDir);
}

export async function getHomeDir(): Promise<string> {
  return os.homedir();
}

export async function ensureGitRepoAndOSX(): Promise<void> {
  try {
    await sh.$q`git rev-parse --show-toplevel`;
  } catch {
    console.error(
      "Error: Not in a Git project. Yesod only runs in a Git project",
    );
    process.exit(1);
  }

  if (os.platform() !== "darwin") {
    console.error("Error: Yesod only runs on OSX");
    process.exit(1);
  }
}
