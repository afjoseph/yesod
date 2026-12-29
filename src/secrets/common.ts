import * as crypto from "node:crypto";
import * as path from "node:path";
import * as fs from "node:fs";
import * as types from "./types.ts";
import * as age from "age-encryption";
import * as projectcommon from "../common.ts";

export const USERGROUP_ADMIN = "admin";
// An UnlockedStore will stay fresh for this long, before it is considered
// stale and cannot be locked again
export const UNLOCKEDSTORE_MAX_AGE_MILLIS = 60 * 60 * 1000;

export async function getSecretStorePath(): Promise<string> {
  return path.join(await projectcommon.getGitProjectRoot(), ".yesod");
}

export async function getKeypairBasePath(): Promise<string> {
  return path.join(
    await projectcommon.getHomeDir(),
    ".yesod",
    await projectcommon.getGitProjectName(),
  );
}

export async function mustGetInstalledKeypair(): Promise<{
  username: string;
  privKeyPath: string;
  pubKeyPath: string;
}> {
  const keypairBasePath = await getKeypairBasePath();
  if (!fs.existsSync(keypairBasePath)) {
    throw new Error(`YesodKeypair not found at ${keypairBasePath}`);
  }
  const usernames = fs
    // Read directory
    .readdirSync(keypairBasePath)
    // Filter for files ending with .priv
    .filter((f) => f.endsWith(".priv"))
    // Nuke the .priv suffix
    .map((f) => f.slice(0, -5));
  if (usernames.length === 0) {
    throw new Error(`No private keys found in ${keypairBasePath}`);
  }
  if (usernames.length > 1) {
    throw new Error(
      `Multiple private keys found in ${keypairBasePath}: ${usernames.join(
        ", ",
      )}`,
    );
  }

  const username = usernames[0]!;
  const privKeyPath = await getPrivKeyPathForUser(username);
  const pubKeyPath = await getPubKeyPathForUser(username);
  if (!fs.existsSync(privKeyPath)) {
    throw new Error(`Private key not found at ${privKeyPath}`);
  }
  if (!fs.existsSync(pubKeyPath)) {
    throw new Error(`Public key not found at ${pubKeyPath}`);
  }

  return { username, privKeyPath, pubKeyPath };
}

export async function hasInstalledSecretStore(): Promise<boolean> {
  return fs.existsSync(await getSecretStorePath());
}

export async function mustGetInstalledSecretStoreConfig(): Promise<types.SecretStoreConfig> {
  // Get store path as $ROOT/.yesod
  const storePath = await getSecretStorePath();
  if (!(await hasInstalledSecretStore())) {
    throw new Error(`YesodSecretsStore not found at ${storePath}`);
  }
  const config = JSON.parse(
    fs.readFileSync(path.join(storePath, "config.json"), "utf-8"),
  ) as types.SecretStoreConfig;

  // Validate that the config only has proper secret names
  for (const secretName of Object.keys(config.secrets)) {
    if (!/^[a-zA-Z0-9_-]+$/.test(secretName)) {
      throw new Error(`Invalid secret name in config.json: ${secretName}`);
    }
  }
  // Validate that filenames are /^[a-zA-Z0-9_-]+$/
  for (const username of Object.keys(config.users)) {
    if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
      throw new Error(`Invalid username in config.json: ${username}`);
    }
  }

  return config;
}

export async function ensureTTY(): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("This command requires a TTY");
  }
}

export async function mustDecryptIdentity(
  privKeyPath: string,
  passphrase: string,
): Promise<string> {
  // Read the private key as a binary file and de-armor it
  const privKeyBuf = age.armor.decode(fs.readFileSync(privKeyPath, "utf-8"));
  // Make a decrypter and add the passphrase to it
  const decrypter = new age.Decrypter();
  decrypter.addPassphrase(passphrase);
  try {
    // Decrypt the private key and return it as a string. Trim to remove the
    // trailing newline
    const decryptedPrivKeyBuf = await decrypter.decrypt(privKeyBuf, "text");
    return decryptedPrivKeyBuf.trim();
  } catch (err: any) {
    throw new Error(`Failed to decrypt private key: ${err.message}`, {
      cause: err,
    });
  }
}

export async function decryptSecret(
  secretName: string,
  identity: string,
): Promise<types.ReadSecret> {
  // Get the secret file path
  const secretFilePath = path.join(
    await getSecretStorePath(),
    `${secretName}.age`,
  );

  // If the secret file doesn't exist, return missing
  if (!fs.existsSync(secretFilePath)) {
    return { type: "missing" };
  }

  // Make a new decrypter with the supplied identity and try to decrypt the
  // secret
  const decrypter = new age.Decrypter();
  decrypter.addIdentity(identity);
  try {
    const decryptedSecret = await decrypter.decrypt(
      fs.readFileSync(secretFilePath),
      "text",
    );
    // Type it
    const typedDecryptedSecret = JSON.parse(
      decryptedSecret,
    ) as types.EncryptedSecret;

    // Sanity check: if the decrypted secret name doesn't match the expected
    // secret name, throw an error
    if (typedDecryptedSecret.name !== secretName) {
      throw new Error(
        `Decrypted secret name mismatch: expected ${secretName}, got ${typedDecryptedSecret.name}`,
      );
    }

    // Return an ok ReadSecret with the decrypted value and recipients
    return {
      type: "ok",
      value: typedDecryptedSecret.value,
      recipients: typedDecryptedSecret.recipients,
    };
  } catch (err: any) {
    if (err instanceof Error && err.message.includes("no identity matched")) {
      return { type: "locked" };
    }
    throw new Error(`Failed to decrypt secret ${secretName}: ${err.message}`, {
      cause: err,
    });
  }
}

export function hashWithBlake2b(input: string): string {
  return crypto.createHash("blake2b512").update(input).digest("hex");
}

export function getPubKeyShortHash(pubkey: string): string {
  // 16 hex chars == 8 bytes == 64 bits
  return hashWithBlake2b(pubkey).slice(0, 16);
}

export function isSecretAllowedForUser(
  config: types.SecretStoreConfig,
  secretName: string,
  username: string,
): boolean {
  const user = config.users[username];
  if (!user) {
    throw new Error(`User ${username} not found in secret store config`);
  }
  const secretPermissions = config.secrets[secretName];
  if (!secretPermissions) {
    throw new Error(`Secret ${secretName} not found in secret store config`);
  }
  return (
    // If admin, allow all secrets
    user.group === USERGROUP_ADMIN ||
    secretPermissions.allowedGroups.includes(user.group) ||
    secretPermissions.allowedUsers.includes(username)
  );
}

export async function getPrivKeyPathForUser(username: string): Promise<string> {
  return path.join(await getKeypairBasePath(), `${username}.priv`);
}

export async function getPubKeyPathForUser(username: string): Promise<string> {
  return path.join(await getKeypairBasePath(), `${username}.pub`);
}

export async function parseUnlockedStore(
  inPath: string,
): Promise<types.UnlockedStore> {
  const unlockedText = fs.readFileSync(inPath, "utf-8");
  return JSON.parse(unlockedText) as types.UnlockedStore;
}

// Returns $ROOT/.yesod/pubkeys/<username>.pub
export async function getStorePubKeyPathForUser(
  username: string,
): Promise<string> {
  return path.join(await getSecretStorePath(), "pubkeys", `${username}.pub`);
}

export async function mustGetStorePubKeyForUser(
  config: types.SecretStoreConfig,
  username: string,
): Promise<string> {
  // Make sure the user is in the config
  const user = config.users[username];
  if (!user) {
    throw new Error(`User ${username} not found in secret store config`);
  }
  // Make sure the pubkey file exists
  const pubkeyPath = await getStorePubKeyPathForUser(username);
  if (!fs.existsSync(pubkeyPath)) {
    throw new Error(
      `Public key for user ${username} not found at ${pubkeyPath}`,
    );
  }
  // Make sure PubKeyShortHash belongs to the user's public key
  const pubkey = fs.readFileSync(pubkeyPath, "utf-8").trim();
  if (getPubKeyShortHash(pubkey) !== user.pubkeyshorthash) {
    throw new types.PubKeyShortHashMismatchError(
      `Public key short hash mismatch for user ${username}: expected ${user.pubkeyshorthash}, got ${getPubKeyShortHash(
        pubkey,
      )}`,
    );
  }
  return pubkey;
}
