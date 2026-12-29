import { describe, it, before, after, beforeEach, mock } from "node:test";
import { expect } from "expect";
import * as sh from "../src/shell.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { Logger } from "../src/log.ts";
import type { SecretStoreConfig } from "../src/secrets/types.ts";

// Mock stuff
const prompts = {
  username: "testuser",
  passphrase: "testpassphrase",
  grant: true,
  confirms: [] as Array<{ default?: boolean }>,
  // How often the passphrase was asked for
  passwordAsks: 0,
};
mock.module("@inquirer/input", {
  exports: { default: async () => prompts.username },
});
mock.module("@inquirer/password", {
  exports: {
    default: async () => {
      prompts.passwordAsks++;
      return prompts.passphrase;
    },
  },
});
mock.module("@inquirer/confirm", {
  exports: {
    default: async (config: { default?: boolean }) => {
      prompts.confirms.push(config);
      return prompts.grant;
    },
  },
});
// Then import the modules under test so the mocks are in place
const store = await import("../src/secrets/secrets.ts");
const common = await import("../src/secrets/common.ts");
const session = await import("../src/secrets/session.ts");
const types = await import("../src/secrets/types.ts");
// Make a dummy logger that does nothing
const logger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  logFunctionInfo: () => {},
  debug: () => {},
  child: () => logger,
};

// Unique root per run, holds all homes and the git repo. It'll look like
// `$TMPDIR/yesod-test-a1B2c3/yesod-home-for-alice`
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "yesod-test-"));

// Where a test writes the unlocked store
const unlockedPathIn = (dir: string): string =>
  path.join(dir, "unlockedstore.json");

async function setHomeAsTmpDirForUser(username: string): Promise<string> {
  const tmpDir = path.join(tmpRoot, `yesod-home-for-${username}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  // Pretend we're at their home
  process.env.HOME = tmpDir;
  await mustCreateKeychain(tmpDir);
  return tmpDir;
}

// Give a temp HOME its own default keychain: `security` looks keychains up
// through HOME, so tests use the real command and never touch your keychain
async function mustCreateKeychain(homeDir: string): Promise<void> {
  const libraryDir = path.join(homeDir, "Library");
  const keychain = path.join(libraryDir, "Keychains", "test.keychain-db");
  if (fs.existsSync(keychain)) {
    return;
  }
  fs.mkdirSync(path.dirname(keychain), { recursive: true });
  fs.mkdirSync(path.join(libraryDir, "Preferences"), { recursive: true });
  // HOME is passed explicitly: with yours, default-keychain would change it
  const run = sh.$q({ env: { ...process.env, HOME: homeDir } });
  await run`security create-keychain -p test ${keychain}`;
  await run`security default-keychain -s ${keychain}`;
  await run`security list-keychains -s ${keychain}`;
}

// The directory name of the test repo, hence the project and session account
const REPO_NAME = "yesod-secretstore-test";

// Leave Alice without a session: the keychain outlives a test, and an old
// session holds an old key
async function mustClearSession(): Promise<void> {
  await setHomeAsTmpDirForUser("alice");
  // Fails when there is no session, which is fine
  await sh.$q({
    nothrow: true,
  })`security delete-generic-password -s yesod -a ${REPO_NAME}`;
}

async function setGitProjectRootAsTmpDir(): Promise<string> {
  // Make it tmpdir as the working directory
  const tmpDir = path.join(tmpRoot, REPO_NAME);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  // Make a dummy git repo so that getGitProjectRoot() works
  await sh.withDir(tmpDir, async () => {
    await sh.$q`git init`;
  });
  return tmpDir;
}

async function mustGenerateTestKeypairsForUsers<U extends string>(
  usernames: U[],
): Promise<Record<U, string>> {
  const identities = {} as Record<U, string>;
  for (const username of usernames) {
    // Pretend we're at their home
    const homeDir = await setHomeAsTmpDirForUser(username);
    // Nuke keypairs from previous tests: they're written with `wx`, so
    // leftovers would throw
    fs.rmSync(path.join(homeDir, ".yesod"), {
      recursive: true,
      force: true,
    });
    // Nuke session from OSX keychain
    await sh.$q({
      nothrow: true,
    })`security delete-generic-password -s yesod -a ${REPO_NAME}`;
    // Set what prompts returns
    prompts.username = username;
    // Generate and install keypair for each
    await store.generateAndInstallKeypair(logger, { scryptWorkFactor: 1 });
    // Decrypt the private key
    identities[username] = await common.mustDecryptIdentity(
      await common.getPrivKeyPathForUser(username),
      prompts.passphrase,
    );
  }
  return identities;
}

// Add a user to storeConfig and commit their pubkey to the store, like an
// admin onboarding them would
// - e.g., writes $ROOT/.yesod/pubkeys/bob.pub
// - Caller still writes config.json
async function mustAddUserToStore(
  storeConfig: SecretStoreConfig,
  username: string,
  group: string,
  pubkey: string,
): Promise<void> {
  const pubkeyPath = await common.getStorePubKeyPathForUser(username);
  fs.mkdirSync(path.dirname(pubkeyPath), { recursive: true });
  fs.writeFileSync(pubkeyPath, `${pubkey}\n`);
  storeConfig.users[username] = {
    group,
    pubkeyshorthash: common.getPubKeyShortHash(pubkey),
  };
}

before(async () => {
  // Make ensureTTY() happy
  process.stdin.isTTY = true;
  process.stdout.isTTY = true;
});

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// afterEach(async () => {});

void describe("SecretStore", () => {
  void it("should generate a keypair for a user", async () => {
    // Pretend we are Alice the admin
    await setHomeAsTmpDirForUser("alice");
    // Pretend we're at a git repo
    await setGitProjectRootAsTmpDir();

    // Generate keypairs
    await mustGenerateTestKeypairsForUsers(["alice"]);

    // Verify private key structure
    const privKey = fs.readFileSync(
      await common.getPrivKeyPathForUser("alice"),
      "utf-8",
    );
    expect(privKey.startsWith("-----BEGIN AGE ENCRYPTED FILE-----\n")).toBe(
      true,
    );
    // Verify public key structure
    const pubKey = fs.readFileSync(
      await common.getPubKeyPathForUser("alice"),
      "utf-8",
    );
    expect(pubKey.startsWith("age1pq1")).toBe(true);
  });

  void it("should not generate a keypair when one is already installed", async () => {
    await setHomeAsTmpDirForUser("alice");
    await setGitProjectRootAsTmpDir();
    await mustGenerateTestKeypairsForUsers(["alice"]);

    // Die for the same username and for a different one
    for (const username of ["alice", "bob"]) {
      prompts.username = username;
      await expect(
        store.generateAndInstallKeypair(logger, { scryptWorkFactor: 1 }),
      ).rejects.toThrow("YesodKeypair already exists");
    }
  });

  void it("should init a templated YesodSecretsStore", async () => {
    // Pretend we're at a git repo
    const repoDir = await setGitProjectRootAsTmpDir();
    await sh.withDir(repoDir, async () => {
      // Pretend we are Alice the admin
      await setHomeAsTmpDirForUser("alice");
      // Generate keypairs
      // Do it inside the repo since the keypair will be installed in
      // ~/.yesod/${repoName}/${username}.priv/.pub
      await mustGenerateTestKeypairsForUsers(["alice"]);

      // Install YesodSecretsStore
      await store.initAndInstallSecretStore(logger);

      // Get config
      const storeConfig = await common.mustGetInstalledSecretStoreConfig();
      expect(storeConfig.name).toBe("yesod-secretstore-test");
      const alicePubKey = fs
        .readFileSync(await common.getPubKeyPathForUser("alice"), "utf-8")
        .trim();
      expect(storeConfig.users).toEqual({
        alice: {
          group: "admin",
          pubkeyshorthash: common.getPubKeyShortHash(alicePubKey),
        },
      });
      expect(storeConfig.users["alice"]!.pubkeyshorthash).toMatch(
        /^[0-9a-f]{16}$/,
      );
      // Expect the full pubkey committed next to config.json
      expect(
        fs
          .readFileSync(
            await common.getStorePubKeyPathForUser("alice"),
            "utf-8",
          )
          .trim(),
      ).toBe(alicePubKey);
      expect(storeConfig.secrets).toEqual({
        MY_FIRST_SECRET: { allowedGroups: ["admin"], allowedUsers: [] },
      });
    });
  });

  void it("should encrypt secret", async () => {
    // Pretend we're at a git repo
    const repoDir = await setGitProjectRootAsTmpDir();
    await sh.withDir(repoDir, async () => {
      // Pretend we are Alice the admin
      await setHomeAsTmpDirForUser("alice");
      // Generate keypairs for Alice
      await mustGenerateTestKeypairsForUsers(["alice"]);
      // Init and install YesodSecretsStore
      await store.initAndInstallSecretStore(logger);

      // Pretend we are Bob the dev
      await setHomeAsTmpDirForUser("bob");
      // Generate keypairs for Bob
      const { bob: bobIdentity } = await mustGenerateTestKeypairsForUsers([
        "bob",
      ]);
      const bobPubKey = fs
        .readFileSync(await common.getPubKeyPathForUser("bob"), "utf-8")
        .trim();

      // As Alice, add Bob and a new secret to the config that only Alice can
      // access
      await setHomeAsTmpDirForUser("alice");
      // Get config
      const storeConfig = await common.mustGetInstalledSecretStoreConfig();
      // Add Bob as a user, but don't give him access to the secret
      await mustAddUserToStore(storeConfig, "bob", "dev", bobPubKey);
      // Add a secret that only Alice can access
      storeConfig.secrets["db_password"] = {
        allowedGroups: ["admin"],
        allowedUsers: [],
      };
      // Rewrite the config
      fs.writeFileSync(
        path.join(await common.getSecretStorePath(), "config.json"),
        JSON.stringify(storeConfig, null, 2),
      );

      // Unlock the store
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      const unlockedStore = await common.parseUnlockedStore(
        unlockedPathIn(repoDir),
      );
      // Expect an empty secret, next to the empty template
      expect(unlockedStore.secrets).toEqual({
        MY_FIRST_SECRET: "",
        db_password: "",
      });
      expect(unlockedStore.pleaseignorethis.checksums).toEqual({
        MY_FIRST_SECRET: "",
        db_password: "",
      });
      // Amend the secret
      unlockedStore.secrets["db_password"] = "bunnyfoofoo";
      // Write it back
      fs.writeFileSync(
        unlockedPathIn(repoDir),
        JSON.stringify(unlockedStore, null, 2),
      );
      // Lock the store
      await store.lockStore(logger, unlockedPathIn(repoDir));

      // Unlock the store again
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      const unlockedStore2 = await common.parseUnlockedStore(
        unlockedPathIn(repoDir),
      );
      // Expect the secret to be present
      expect(unlockedStore2.secrets).toEqual({
        MY_FIRST_SECRET: "",
        db_password: "bunnyfoofoo",
      });
      // Expect the checksum to be present
      expect(unlockedStore2.pleaseignorethis.checksums).toEqual({
        MY_FIRST_SECRET: "",
        db_password: common.hashWithBlake2b("bunnyfoofoo"),
      });

      // Nuke Alice's unlocked file: Bob would have his own checkout
      fs.rmSync(unlockedPathIn(repoDir));
      // Pretend we are Bob the dev
      await setHomeAsTmpDirForUser("bob");
      // Unlock the store
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      const bobUnlockedStore = await common.parseUnlockedStore(
        unlockedPathIn(repoDir),
      );
      // Expect the secret to be absent, not empty
      expect(bobUnlockedStore.secrets).toEqual({});
      expect(bobUnlockedStore.pleaseignorethis.checksums).toEqual({});
      // Expect the .age file itself to be locked for Bob, regardless of what
      // config.json says
      expect(await common.decryptSecret("db_password", bobIdentity)).toEqual({
        type: "locked",
      });

      // Sneak in an edit as Bob
      const secretFilePath = path.join(
        await common.getSecretStorePath(),
        "db_password.age",
      );
      const secretBefore = fs.readFileSync(secretFilePath);
      bobUnlockedStore.secrets["db_password"] = "allahakbar";
      fs.writeFileSync(
        unlockedPathIn(repoDir),
        JSON.stringify(bobUnlockedStore, null, 2),
      );
      // Expect the lock to be rejected and the secret to be untouched
      await expect(
        store.lockStore(logger, unlockedPathIn(repoDir)),
      ).rejects.toBeInstanceOf(types.SecretEditNotAllowedError);
      expect(fs.readFileSync(secretFilePath).equals(secretBefore)).toBe(true);
    });
  });

  void it("should leave out a locked secret until it is re-locked for the new user", async () => {
    // Pretend we're at a git repo
    const repoDir = await setGitProjectRootAsTmpDir();
    await sh.withDir(repoDir, async () => {
      // Generate keypairs for Alice the admin and Bob the dev
      await mustGenerateTestKeypairsForUsers(["alice", "bob"]);
      const bobPubKey = fs
        .readFileSync(await common.getPubKeyPathForUser("bob"), "utf-8")
        .trim();

      // As Alice, lock a secret that only Alice can access
      await setHomeAsTmpDirForUser("alice");
      await store.initAndInstallSecretStore(logger);
      const storeConfig = await common.mustGetInstalledSecretStoreConfig();
      await mustAddUserToStore(storeConfig, "bob", "dev", bobPubKey);
      storeConfig.secrets["db_password"] = {
        allowedGroups: ["admin"],
        allowedUsers: [],
      };
      const configPath = path.join(
        await common.getSecretStorePath(),
        "config.json",
      );
      fs.writeFileSync(configPath, JSON.stringify(storeConfig, null, 2));
      const unlockedStorePath = unlockedPathIn(repoDir);
      fs.writeFileSync(
        unlockedStorePath,
        JSON.stringify({
          secrets: { db_password: "bunnyfoofoo" },
          pleaseignorethis: {
            checksums: { db_password: "" },
            decryptedAtUnixMillis: Date.now(),
            decryptedOnCommitHash: "nohead",
          },
        }),
      );
      await store.lockStore(logger, unlockedPathIn(repoDir));

      // Give Bob access in config.json without re-locking: the .age file is
      // still encrypted for Alice only
      storeConfig.secrets["db_password"].allowedUsers.push("bob");
      fs.writeFileSync(configPath, JSON.stringify(storeConfig, null, 2));

      // Unlock as Bob
      await setHomeAsTmpDirForUser("bob");
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      // Expect the secret to be locked
      expect(await common.parseUnlockedStore(unlockedPathIn(repoDir))).toEqual({
        secrets: {},
        pleaseignorethis: {
          checksums: {},
          decryptedAtUnixMillis: expect.any(Number),
          decryptedOnCommitHash: "nohead",
        },
      });

      // Re-lock as Alice, which grants Bob access
      fs.rmSync(unlockedStorePath);
      await setHomeAsTmpDirForUser("alice");
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      await store.lockStore(logger, unlockedPathIn(repoDir));

      // Unlock as Bob again and expect the secret to be present
      await setHomeAsTmpDirForUser("bob");
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      expect(await common.parseUnlockedStore(unlockedPathIn(repoDir))).toEqual({
        secrets: { db_password: "bunnyfoofoo" },
        pleaseignorethis: {
          checksums: { db_password: common.hashWithBlake2b("bunnyfoofoo") },
          decryptedAtUnixMillis: expect.any(Number),
          decryptedOnCommitHash: "nohead",
        },
      });
    });
  });

  void it("should edit an existing secret", async () => {
    // Pretend we're at a git repo
    const repoDir = await setGitProjectRootAsTmpDir();
    await sh.withDir(repoDir, async () => {
      // As Alice, lock a secret
      await mustGenerateTestKeypairsForUsers(["alice"]);
      await store.initAndInstallSecretStore(logger);
      const storeConfig = await common.mustGetInstalledSecretStoreConfig();
      storeConfig.secrets["db_password"] = {
        allowedGroups: ["admin"],
        allowedUsers: [],
      };
      const configPath = path.join(
        await common.getSecretStorePath(),
        "config.json",
      );
      fs.writeFileSync(configPath, JSON.stringify(storeConfig, null, 2));
      const unlockedStorePath = unlockedPathIn(repoDir);
      fs.writeFileSync(
        unlockedStorePath,
        JSON.stringify({
          secrets: { db_password: "bunnyfoofoo" },
          pleaseignorethis: {
            checksums: { db_password: "" },
            decryptedAtUnixMillis: Date.now(),
            decryptedOnCommitHash: "nohead",
          },
        }),
      );
      await store.lockStore(logger, unlockedPathIn(repoDir));

      // Edit the value, but leave the checksum as is
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      const unlockedStore = await common.parseUnlockedStore(
        unlockedPathIn(repoDir),
      );
      expect(unlockedStore.secrets).toEqual({
        MY_FIRST_SECRET: "",
        db_password: "bunnyfoofoo",
      });
      unlockedStore.secrets["db_password"] = "shahrukhkhan";
      fs.writeFileSync(
        unlockedStorePath,
        JSON.stringify(unlockedStore, null, 2),
      );
      await store.lockStore(logger, unlockedPathIn(repoDir));

      // Unlock again and expect the new value and checksum
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      expect(await common.parseUnlockedStore(unlockedPathIn(repoDir))).toEqual({
        secrets: { MY_FIRST_SECRET: "", db_password: "shahrukhkhan" },
        pleaseignorethis: {
          checksums: {
            MY_FIRST_SECRET: "",
            db_password: common.hashWithBlake2b("shahrukhkhan"),
          },
          decryptedAtUnixMillis: expect.any(Number),
          decryptedOnCommitHash: "nohead",
        },
      });
    });
  });

  void it("should let a non-admin add a secret without touching the ones they can't access", async () => {
    // Pretend we're at a git repo
    const repoDir = await setGitProjectRootAsTmpDir();
    await sh.withDir(repoDir, async () => {
      // Generate keypairs for Alice the admin and Bob the dev
      await mustGenerateTestKeypairsForUsers(["alice", "bob"]);
      const bobPubKey = fs
        .readFileSync(await common.getPubKeyPathForUser("bob"), "utf-8")
        .trim();

      // As Alice, add two secrets to the config, but only lock db_password
      // - db_password: only Alice can access
      // - api_key: Bob can access through the dev group
      await setHomeAsTmpDirForUser("alice");
      await store.initAndInstallSecretStore(logger);
      const storeConfig = await common.mustGetInstalledSecretStoreConfig();
      await mustAddUserToStore(storeConfig, "bob", "dev", bobPubKey);
      storeConfig.secrets["db_password"] = {
        allowedGroups: ["admin"],
        allowedUsers: [],
      };
      storeConfig.secrets["api_key"] = {
        allowedGroups: ["admin", "dev"],
        allowedUsers: [],
      };
      const configPath = path.join(
        await common.getSecretStorePath(),
        "config.json",
      );
      fs.writeFileSync(configPath, JSON.stringify(storeConfig, null, 2));
      const unlockedStorePath = unlockedPathIn(repoDir);
      fs.writeFileSync(
        unlockedStorePath,
        JSON.stringify({
          secrets: { db_password: "bunnyfoofoo" },
          pleaseignorethis: {
            checksums: { db_password: "" },
            decryptedAtUnixMillis: Date.now(),
            decryptedOnCommitHash: "nohead",
          },
        }),
      );
      await store.lockStore(logger, unlockedPathIn(repoDir));
      const dbPasswordFilePath = path.join(
        await common.getSecretStorePath(),
        "db_password.age",
      );
      const dbPasswordBefore = fs.readFileSync(dbPasswordFilePath);

      // As Bob, expect only an empty api_key
      await setHomeAsTmpDirForUser("bob");
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      const bobUnlockedStore = await common.parseUnlockedStore(
        unlockedPathIn(repoDir),
      );
      expect(bobUnlockedStore).toEqual({
        secrets: { api_key: "" },
        pleaseignorethis: {
          checksums: { api_key: "" },
          decryptedAtUnixMillis: expect.any(Number),
          decryptedOnCommitHash: "nohead",
        },
      });
      // Add a value for it and lock
      bobUnlockedStore.secrets["api_key"] = "bobskey";
      fs.writeFileSync(
        unlockedStorePath,
        JSON.stringify(bobUnlockedStore, null, 2),
      );
      await store.lockStore(logger, unlockedPathIn(repoDir));

      // Expect db_password to be untouched
      expect(fs.readFileSync(dbPasswordFilePath).equals(dbPasswordBefore)).toBe(
        true,
      );
      // Expect Bob to only see api_key
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      expect(
        (await common.parseUnlockedStore(unlockedPathIn(repoDir))).secrets,
      ).toEqual({
        api_key: "bobskey",
      });
      // Expect Alice to see both
      fs.rmSync(unlockedStorePath);
      await setHomeAsTmpDirForUser("alice");
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      expect(
        (await common.parseUnlockedStore(unlockedPathIn(repoDir))).secrets,
      ).toEqual({
        MY_FIRST_SECRET: "",
        db_password: "bunnyfoofoo",
        api_key: "bobskey",
      });
    });
  });

  void it("should not re-encrypt a secret when a grant is refused", async (t) => {
    // Other tests expect grants to be approved
    t.after(() => {
      prompts.grant = true;
    });
    // Pretend we're at a git repo
    const repoDir = await setGitProjectRootAsTmpDir();
    await sh.withDir(repoDir, async () => {
      const unlockedStorePath = unlockedPathIn(repoDir);

      // Generate keypairs for Alice the admin and Bob the dev
      const { bob: bobIdentity } = await mustGenerateTestKeypairsForUsers([
        "alice",
        "bob",
      ]);
      const bobPubKey = fs
        .readFileSync(await common.getPubKeyPathForUser("bob"), "utf-8")
        .trim();

      // As Alice, lock a secret that only Alice can access
      await setHomeAsTmpDirForUser("alice");
      await store.initAndInstallSecretStore(logger);
      const storeConfig = await common.mustGetInstalledSecretStoreConfig();
      await mustAddUserToStore(storeConfig, "bob", "dev", bobPubKey);
      storeConfig.secrets["db_password"] = {
        allowedGroups: ["admin"],
        allowedUsers: [],
      };
      const configPath = path.join(
        await common.getSecretStorePath(),
        "config.json",
      );
      fs.writeFileSync(configPath, JSON.stringify(storeConfig, null, 2));
      fs.writeFileSync(
        unlockedStorePath,
        JSON.stringify({
          secrets: { db_password: "bunnyfoofoo" },
          pleaseignorethis: {
            checksums: { db_password: "" },
            decryptedAtUnixMillis: Date.now(),
            decryptedOnCommitHash: "nohead",
          },
        }),
      );
      await store.lockStore(logger, unlockedPathIn(repoDir));
      const secretFilePath = path.join(
        await common.getSecretStorePath(),
        "db_password.age",
      );
      const secretBefore = fs.readFileSync(secretFilePath);

      // Pretend Bob snuck into config.json
      storeConfig.secrets["db_password"].allowedUsers.push("bob");
      fs.writeFileSync(configPath, JSON.stringify(storeConfig, null, 2));

      // As Alice, refuse the grant when locking
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      prompts.grant = false;
      prompts.confirms = [];
      await expect(
        store.lockStore(logger, unlockedPathIn(repoDir)),
      ).rejects.toBeInstanceOf(types.GrantRefusedError);
      // Expect one prompt, only for Bob, that defaults to no
      expect(prompts.confirms.map((c) => c.default)).toEqual([false]);
      // Expect the secret to be untouched and still locked for Bob
      expect(fs.readFileSync(secretFilePath).equals(secretBefore)).toBe(true);
      expect(await common.decryptSecret("db_password", bobIdentity)).toEqual({
        type: "locked",
      });
    });
  });

  void it("should not lock when a store pubkey does not match its pubkeyshorthash", async () => {
    // Pretend we're at a git repo
    const repoDir = await setGitProjectRootAsTmpDir();
    await sh.withDir(repoDir, async () => {
      const unlockedStorePath = unlockedPathIn(repoDir);

      // Generate keypairs for Alice the admin, Bob the dev and Zendaya the
      // attacker
      await mustGenerateTestKeypairsForUsers(["alice", "bob", "zendaya"]);
      const zendayaPubKey = fs
        .readFileSync(await common.getPubKeyPathForUser("zendaya"), "utf-8")
        .trim();
      await setHomeAsTmpDirForUser("bob");
      const bobPubKey = fs
        .readFileSync(await common.getPubKeyPathForUser("bob"), "utf-8")
        .trim();

      // As Alice, add Bob and a secret he can access
      await setHomeAsTmpDirForUser("alice");
      await store.initAndInstallSecretStore(logger);
      const storeConfig = await common.mustGetInstalledSecretStoreConfig();
      await mustAddUserToStore(storeConfig, "bob", "dev", bobPubKey);
      storeConfig.secrets["db_password"] = {
        allowedGroups: ["admin"],
        allowedUsers: ["bob"],
      };
      fs.writeFileSync(
        path.join(await common.getSecretStorePath(), "config.json"),
        JSON.stringify(storeConfig, null, 2),
      );

      // Pretend Zendaya swapped pubkeys/bob.pub for their own key, but left
      // config.json alone
      fs.writeFileSync(
        await common.getStorePubKeyPathForUser("bob"),
        `${zendayaPubKey}\n`,
      );

      // Expect lockStore() to die before encrypting anything
      fs.writeFileSync(
        unlockedStorePath,
        JSON.stringify({
          secrets: { db_password: "bunnyfoofoo" },
          pleaseignorethis: {
            checksums: { db_password: "" },
            decryptedAtUnixMillis: Date.now(),
            decryptedOnCommitHash: "nohead",
          },
        }),
      );
      await expect(
        store.lockStore(logger, unlockedStorePath),
      ).rejects.toBeInstanceOf(types.PubKeyShortHashMismatchError);
      expect(
        fs.existsSync(
          path.join(await common.getSecretStorePath(), "db_password.age"),
        ),
      ).toBe(false);
    });
  });

  void it("should let a user add a secret they can't access to config.json, but not set its value", async () => {
    // Pretend we're at a git repo
    const repoDir = await setGitProjectRootAsTmpDir();
    await sh.withDir(repoDir, async () => {
      const unlockedStorePath = unlockedPathIn(repoDir);

      // Generate keypairs for Alice the admin and Bob the dev
      const { bob: bobIdentity } = await mustGenerateTestKeypairsForUsers([
        "alice",
        "bob",
      ]);
      const bobPubKey = fs
        .readFileSync(await common.getPubKeyPathForUser("bob"), "utf-8")
        .trim();

      // As Alice, init the store with Bob as a user and no secrets
      await setHomeAsTmpDirForUser("alice");
      await store.initAndInstallSecretStore(logger);
      const storeConfig = await common.mustGetInstalledSecretStoreConfig();
      await mustAddUserToStore(storeConfig, "bob", "dev", bobPubKey);
      const configPath = path.join(
        await common.getSecretStorePath(),
        "config.json",
      );
      fs.writeFileSync(configPath, JSON.stringify(storeConfig, null, 2));

      // As Bob, add a secret that only Alice can access
      await setHomeAsTmpDirForUser("bob");
      storeConfig.secrets["no_bobs_allowed"] = {
        allowedGroups: ["admin"],
        allowedUsers: [],
      };
      fs.writeFileSync(configPath, JSON.stringify(storeConfig, null, 2));
      // Expect it to be absent, not empty like a new secret Bob can access
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      const bobUnlockedStore = await common.parseUnlockedStore(
        unlockedPathIn(repoDir),
      );
      expect(bobUnlockedStore).toEqual({
        secrets: {},
        pleaseignorethis: {
          checksums: {},
          decryptedAtUnixMillis: expect.any(Number),
          decryptedOnCommitHash: "nohead",
        },
      });
      // Expect a lock without edits to pass and create nothing
      await store.lockStore(logger, unlockedPathIn(repoDir));
      const secretFilePath = path.join(
        await common.getSecretStorePath(),
        "no_bobs_allowed.age",
      );
      expect(fs.existsSync(secretFilePath)).toBe(false);

      // Sneak in a value as Bob
      bobUnlockedStore.secrets["no_bobs_allowed"] = "allahakbar";
      fs.writeFileSync(
        unlockedStorePath,
        JSON.stringify(bobUnlockedStore, null, 2),
      );
      // Expect the lock to be rejected and create nothing
      await expect(
        store.lockStore(logger, unlockedPathIn(repoDir)),
      ).rejects.toBeInstanceOf(types.SecretEditNotAllowedError);
      expect(fs.existsSync(secretFilePath)).toBe(false);

      // As Alice, expect an empty secret and set its value
      fs.rmSync(unlockedStorePath);
      await setHomeAsTmpDirForUser("alice");
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      const aliceUnlockedStore = await common.parseUnlockedStore(
        unlockedPathIn(repoDir),
      );
      expect(aliceUnlockedStore).toEqual({
        secrets: { MY_FIRST_SECRET: "", no_bobs_allowed: "" },
        pleaseignorethis: {
          checksums: { MY_FIRST_SECRET: "", no_bobs_allowed: "" },
          decryptedAtUnixMillis: expect.any(Number),
          decryptedOnCommitHash: "nohead",
        },
      });
      aliceUnlockedStore.secrets["no_bobs_allowed"] = "bunnyfoofoo";
      fs.writeFileSync(
        unlockedStorePath,
        JSON.stringify(aliceUnlockedStore, null, 2),
      );
      await store.lockStore(logger, unlockedPathIn(repoDir));

      // As Bob, expect it to still be absent and the .age file to be locked
      await setHomeAsTmpDirForUser("bob");
      await store.unlockStore(logger, unlockedPathIn(repoDir));
      expect(await common.parseUnlockedStore(unlockedPathIn(repoDir))).toEqual({
        secrets: {},
        pleaseignorethis: {
          checksums: {},
          decryptedAtUnixMillis: expect.any(Number),
          decryptedOnCommitHash: "nohead",
        },
      });
      expect(
        await common.decryptSecret("no_bobs_allowed", bobIdentity),
      ).toEqual({ type: "locked" });
    });
  });

  void it("should say when there is no unlocked file to lock", async () => {
    const emptyDir = fs.mkdtempSync(path.join(tmpRoot, "empty-"));
    await expect(
      store.lockStore(logger, unlockedPathIn(emptyDir)),
    ).rejects.toBeInstanceOf(types.UnlockedStoreDoesNotExistError);
  });

  void it("should not lock a stale UnlockedStore (i.e., one that is too old or on another commit)", async () => {
    // Pretend we're at a git repo
    const repoDir = await setGitProjectRootAsTmpDir();
    await sh.withDir(repoDir, async () => {
      // Pretend to be a Git user
      // XXX Keep this inside withDir(), else it commits to the Yesod repo itself
      await sh.$q`git -c user.name=shahrukhkhan -c user.email=shahrukhkhan@srk.com commit --allow-empty -m test`;
      // Generate keypairs for Alice and initialize the store
      await mustGenerateTestKeypairsForUsers(["alice"]);
      await store.initAndInstallSecretStore(logger);

      // Unlock the store
      await store.unlockStore(logger, unlockedPathIn(repoDir));

      // Let's pretend 1 hour passed. To do that, rewrite decryptedAtUnixMillis
      // in unlockedstore.json to be short
      const unlockedStorePath = unlockedPathIn(repoDir);
      const unlockedStore = await common.parseUnlockedStore(unlockedStorePath);
      unlockedStore.pleaseignorethis.decryptedAtUnixMillis = 1;
      fs.writeFileSync(unlockedStorePath, JSON.stringify(unlockedStore));
      // Sleep for a bit
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Assert lockStore() rejects it
      await expect(
        store.lockStore(logger, unlockedPathIn(repoDir)),
      ).rejects.toBeInstanceOf(types.StaleUnlockedStoreError);

      // Restore the decryptedAtUnixMillis
      unlockedStore.pleaseignorethis.decryptedAtUnixMillis = Date.now();
      fs.writeFileSync(unlockedStorePath, JSON.stringify(unlockedStore));

      // Pretend the UnlockStore is on a different commit
      unlockedStore.pleaseignorethis.decryptedOnCommitHash = "shahrukhkhan";
      fs.writeFileSync(unlockedStorePath, JSON.stringify(unlockedStore));

      // Assert lockStore() rejects it
      await expect(
        store.lockStore(logger, unlockedPathIn(repoDir)),
      ).rejects.toBeInstanceOf(types.StaleUnlockedStoreError);
    });
  });
});

void describe("resolveSecrets", () => {
  beforeEach(mustClearSession);

  // Helper function to shortcut the setup of a store with secrets for tests
  async function mustSetupStoreWithValues(
    values: Record<string, string>,
  ): Promise<string> {
    // Pretend we're at a git repo
    const repoDir = await setGitProjectRootAsTmpDir();
    await sh.withDir(repoDir, async () => {
      // Generate keypairs for Alice the admin
      await mustGenerateTestKeypairsForUsers(["alice"]);
      // Initialize the store
      await store.initAndInstallSecretStore(logger);
      // Add the secrets to config.json
      const config = await common.mustGetInstalledSecretStoreConfig();
      for (const v of Object.keys(values)) {
        config.secrets[v] = { allowedGroups: ["admin"], allowedUsers: [] };
      }
      // Write the config.json
      fs.writeFileSync(
        path.join(await common.getSecretStorePath(), "config.json"),
        JSON.stringify(config, null, 2),
      );
      // Pretend Alice unlocked the store and wrote the values to it
      // Yes, this is a shortcut to using unlockStore()
      fs.writeFileSync(
        unlockedPathIn(repoDir),
        JSON.stringify({
          secrets: values,
          pleaseignorethis: {
            checksums: {},
            decryptedAtUnixMillis: Date.now(),
            decryptedOnCommitHash: "nohead",
          },
        }),
      );
      await store.lockStore(logger, unlockedPathIn(repoDir));
    });
    return repoDir;
  }

  void it("should replace every placeholder, once and literally", async () => {
    const password = "pa$$word$&$1$'";
    const repoDir = await mustSetupStoreWithValues({
      DB_USER: "app",
      DB_PASSWORD: password,
      FIRST: "{{FROMYESOD__DB_USER}}",
    });
    await sh.withDir(repoDir, async () => {
      await store.loadOrStartSession(logger);
      expect(
        await store.resolveSecrets(
          "{{FROMYESOD__DB_USER}}:{{FROMYESOD__DB_PASSWORD}}@{{FROMYESOD__DB_USER}} {{FROMYESOD__FIRST}}",
        ),
        // Be mindful {{FROMYESOD__FIRST}} technically should resolve to
        // "{{FROMYESOD__DB_USER}}" and not do any weird recursive shit
      ).toBe(`app:${password}@app {{FROMYESOD__DB_USER}}`);
    });
  });

  void it("should need a session only for text with placeholders", async () => {
    expect(await store.resolveSecrets("plain text")).toBe("plain text");
    await expect(
      store.resolveSecrets("{{FROMYESOD__DB_PASSWORD}}"),
    ).rejects.toBeInstanceOf(types.NoSessionError);
  });

  void it("should throw for an unknown, missing or locked secret", async () => {
    const repoDir = await mustSetupStoreWithValues({ DB_PASSWORD: "hunter2" });
    await sh.withDir(repoDir, async () => {
      const configPath = path.join(
        await common.getSecretStorePath(),
        "config.json",
      );
      const config = await common.mustGetInstalledSecretStoreConfig();
      // In config.json but never given a value
      config.secrets["EMPTY"] = { allowedGroups: [], allowedUsers: [] };
      fs.writeFileSync(configPath, JSON.stringify(config));

      await store.loadOrStartSession(logger);
      await expect(
        store.resolveSecrets("{{FROMYESOD__NOPE}}"),
      ).rejects.toBeInstanceOf(types.UnknownSecretError);
      await expect(
        store.resolveSecrets("{{FROMYESOD__EMPTY}}"),
      ).rejects.toBeInstanceOf(types.SecretMissingError);

      // Bob has a keypair but DB_PASSWORD was not encrypted to it
      // His HOME has its own keychain, hence his own session
      await mustGenerateTestKeypairsForUsers(["bob"]);
      await store.loadOrStartSession(logger);
      await expect(
        store.resolveSecrets("{{FROMYESOD__DB_PASSWORD}}"),
      ).rejects.toBeInstanceOf(types.SecretLockedError);
    });
  });
});

void describe("Session", () => {
  const HOUR_MS = 60 * 60 * 1000;
  // Run as alice inside the test repo, the account is the project name
  const inRepo = async (fn: () => Promise<void>) => {
    await sh.withDir(await setGitProjectRootAsTmpDir(), fn);
  };

  beforeEach(mustClearSession);

  void it("should ask for the passphrase once and reuse the session", async () => {
    await inRepo(async () => {
      await mustGenerateTestKeypairsForUsers(["alice"]);
      prompts.passwordAsks = 0;
      await store.loadOrStartSession(logger);
      await store.loadOrStartSession(logger);
      expect(prompts.passwordAsks).toBe(1);
    });
  });

  void it("should save a session that lasts one hour", async () => {
    await inRepo(async () => {
      const start = Date.now();
      // saveSession() returns what it reads back from the keychain
      const saved = await session.saveSession("AGE-SECRET-KEY-PQ-1TEST");

      expect(saved.identity).toBe("AGE-SECRET-KEY-PQ-1TEST");
      expect(saved.expiresAt).toBeGreaterThanOrEqual(start + HOUR_MS);
      expect(saved.expiresAt).toBeLessThanOrEqual(Date.now() + HOUR_MS);
    });
  });

  void it("should delete an expired session", async () => {
    await inRepo(async () => {
      const expired = JSON.stringify({
        identity: "x",
        expiresAt: Date.now() - 1,
      });
      await sh.$q`security add-generic-password -s yesod -a ${REPO_NAME} -w ${expired}`;

      expect(await session.loadSavedSession()).toBeNull();
      const found = await sh.$q({
        nothrow: true,
      })`security find-generic-password -s yesod -a ${REPO_NAME}`;
      // 44 is "no such item"
      expect(found.exitCode).toBe(44);
    });
  });
});
