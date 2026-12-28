import { describe, it, before, after } from "node:test";
import { expect } from "expect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $q } from "../src/shell.ts";

// Walks the "Getting Started" section of the README in a fresh Git repo that
// has no commits
void describe("Getting Started", () => {
  let root: string;

  before(async () => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "yesod-gettingstarted-")),
    );
    const instigatorDir = path.join(root, "instigator");
    fs.mkdirSync(path.join(instigatorDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".yarnrc.yml"),
      "nodeLinker: node-modules\n",
    );
    fs.writeFileSync(
      path.join(instigatorDir, "package.json"),
      JSON.stringify({ name: "instigator", private: true, type: "module" }),
    );
    fs.writeFileSync(path.join(instigatorDir, "yarn.lock"), "");
    fs.writeFileSync(
      path.join(instigatorDir, "src", "index.ts"),
      `import * as yesod from "yesod";
await yesod.main({
  commands: {
    greet: {
      action: async (positional, named) => console.log("Hello, " + named.name),
    },
  },
});
`,
    );
    await $q({ cwd: root })`git init`;

    // Install this checkout the way a project would get it from GitHub: packed,
    // with its own dependencies
    const tarball = path.join(root, "yesod.tgz");
    await $q({
      cwd: path.join(import.meta.dirname, ".."),
    })`yarn pack --out ${tarball}`;
    await $q({ cwd: instigatorDir })`yarn add ${`yesod@file:${tarball}`} tsx`;
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  void it("should install ./x then run a command with it", async () => {
    await $q({
      cwd: path.join(root, "instigator"),
    })`yarn tsx src/index.ts ${"(yesod:install-x)"}`;

    const { stdout } = await $q({
      cwd: root,
    })`./x ${"(greet name:habibi)"}`;
    expect(stdout).toContain("Hello, habibi");
    expect(stdout).toContain(
      `// ${path.basename(root)}:HEAD:nocommits\n// RAN SUCCESSFULLY`,
    );

    // One log per invocation, directly under $ROOT/__logs
    const logs = fs.readdirSync(path.join(root, "__logs"));
    expect(logs.filter((f) => f.endsWith(".log"))).toHaveLength(2);
  });
});
