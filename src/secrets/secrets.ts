// This file houses the YesodSecrets functionality
//
// See "On The YesodSecrets Subsystem" in README.md for the design
import * as age from "age-encryption";
import * as fs from "node:fs";
import * as path from "node:path";
import * as log from "../log.ts";
import * as types from "./types.ts";
import * as common from "./common.ts";
import * as projectcommon from "../common.ts";
import * as prompt from "./prompt.ts";
import * as session from "./session.ts";
import inquireConfirm from "@inquirer/confirm";

// Initialize a new YesodSecretsStore
export async function initAndInstallSecretStore(
  logger: log.Logger,
): Promise<void> {
  await common.ensureTTY();

  if (await common.hasInstalledSecretStore()) {
    throw new Error("YesodSecretsStore already exists");
  }

  // Get private and public key paths
  const { username, pubKeyPath } = await common.mustGetInstalledKeypair();
  const pubkey = fs.readFileSync(pubKeyPath, "utf-8").trim();

  // Make a config and write it to the store path
  const config: types.SecretStoreConfig = {
    name: await projectcommon.getGitProjectName(),
    users: {
      [username]: {
        group: common.USERGROUP_ADMIN,
        pubkeyshorthash: common.getPubKeyShortHash(pubkey),
      },
    },
    // Template the secrets with something so a first-time user has an idea
    // what's happening
    secrets: {
      MY_FIRST_SECRET: {
        allowedGroups: [common.USERGROUP_ADMIN],
        allowedUsers: [],
      },
    },
  };

  const storePath = await common.getSecretStorePath();
  fs.mkdirSync(storePath, { recursive: true });
  fs.writeFileSync(
    path.join(storePath, "config.json"),
    JSON.stringify(config, null, 2),
  );
  // Write public key to $ROOT/.yesod/pubkeys/<username>.pub
  const storePubKeyPath = await common.getStorePubKeyPathForUser(username);
  fs.mkdirSync(path.dirname(storePubKeyPath), { recursive: true });
  fs.writeFileSync(storePubKeyPath, `${pubkey}\n`, { mode: 0o644 });

  logger.info(`YesodSecretsStore initialized at ${storePath}`);
}

// Print the installed pubkey and its PubKeyShortHash
// - PubKey: goes in $ROOT/.yesod/pubkeys/<username>.pub
// - PubKeyShortHash: goes in config.json, and to your admin
export async function printPubKey(): Promise<void> {
  const { pubKeyPath } = await common.mustGetInstalledKeypair();
  const pubkey = fs.readFileSync(pubKeyPath, "utf-8").trim();
  console.log();
  console.log(`===============`);
  console.warn(`PubKey: ${pubkey}`);
  console.warn(`PubKeyShortHash: ${common.getPubKeyShortHash(pubkey)}`);
  console.log(`===============`);
  console.log();
}

// Generate a new keypair and store it in the default location (i.e.,
// ~/.yesod/${gitProjectName}/${username}.priv and ${username}.pub)
//
// Be mindful the config is really just for tests to make tests run faster:
// there's no need to touch the scryptWorkFactor in production
export async function generateAndInstallKeypair(
  logger: log.Logger,
  config: { scryptWorkFactor?: number } = {},
): Promise<void> {
  await common.ensureTTY();

  // Die if keypair already exists
  const keypairBasePath = await common.getKeypairBasePath();
  fs.mkdirSync(keypairBasePath, { recursive: true, mode: 0o700 });
  const installedKeypairs = fs
    .readdirSync(keypairBasePath)
    .filter((f) => f.endsWith(".priv") || f.endsWith(".pub"));
  if (installedKeypairs.length > 0) {
    throw new Error(
      `YesodKeypair already exists at ${keypairBasePath}: ${installedKeypairs.join(
        ", ",
      )}`,
    );
  }

  // Get keypair password from user
  const { username, passphrase } =
    await prompt.getKeypairPassphraseAndUsernameFromUser();

  // Make an identity
  // Convert it to a recipient
  // Encrypt the identity with the passphrase
  const identity = await age.generateIdentity();
  const pubkey = await age.identityToRecipient(identity);
  const encrypter = new age.Encrypter();
  // Set Scrypt work factor if provided
  if (config.scryptWorkFactor) {
    encrypter.setScryptWorkFactor(config.scryptWorkFactor);
  }
  encrypter.setPassphrase(passphrase);
  const encrypted = age.armor.encode(await encrypter.encrypt(`${identity}\n`));

  // Write private key with `wx` flag to avoid overwriting existing files, and
  // with `0o600` like SSH private keys and 0o644 for public keys
  const privKeyPath = await common.getPrivKeyPathForUser(username);
  const pubKeyPath = await common.getPubKeyPathForUser(username);
  fs.writeFileSync(privKeyPath, encrypted, { flag: "wx", mode: 0o600 });
  fs.writeFileSync(pubKeyPath, `${pubkey}\n`, { flag: "wx", mode: 0o644 });

  logger.info(`YesodKeypair generated at ${keypairBasePath}`);
  logger.info(`Public key is: ${pubkey}`);
  logger.info(`PubKeyShortHash: ${common.getPubKeyShortHash(pubkey)}`);
}

export async function unlockStore(
  logger: log.Logger,
  outPath: string,
): Promise<void> {
  const readAllowedSecretsFunc = async (
    storeConfig: types.SecretStoreConfig,
    username: string,
    identity: string,
  ): Promise<Map<string, types.ReadSecret>> => {
    // Get all allowed secrets for this user
    const allowedSecrets = Object.keys(storeConfig.secrets).filter(
      (secretName: string) =>
        common.isSecretAllowedForUser(storeConfig, secretName, username),
    );
    // Decrypt all allowed secrets using the provided identity
    const decryptedSecretsMap = await Promise.all(
      allowedSecrets.map(
        async (
          secretName: string,
        ): Promise<{ key: string; value: types.ReadSecret }> => {
          const decryptedSecret = await common.decryptSecret(
            secretName,
            identity,
          );
          return { key: secretName, value: decryptedSecret };
        },
      ),
    );
    // Map to record type
    return new Map(decryptedSecretsMap.map(({ key, value }) => [key, value]));
  };

  // Ensure TTY
  await common.ensureTTY();

  // Get username
  const { username } = await common.mustGetInstalledKeypair();
  // Start or load a secret session
  const loadedSession = await loadOrStartSession(logger);
  // Open config
  const storeConfig = await common.mustGetInstalledSecretStoreConfig();
  // Read secrets that the user has access to
  const decryptedSecrets = await readAllowedSecretsFunc(
    storeConfig,
    username,
    loadedSession.identity,
  );
  decryptedSecrets.forEach((readSecret, secretName) => {
    if (readSecret.type === "ok") {
      logger.info(`Secret "${secretName}": ok`);
    } else if (readSecret.type === "missing") {
      logger.info(`Secret "${secretName}": missing`);
    } else {
      logger.info(`Secret "${secretName}": locked`);
    }
  });

  // Make an UnlockedStore and write ti
  const unlockedStore: types.UnlockedStore = {
    secrets: Object.fromEntries(
      decryptedSecrets
        .entries()
        .flatMap(([secretName, readSecret]): [string, string][] => {
          if (readSecret.type === "ok") {
            return [[secretName, readSecret.value]];
          } else if (readSecret.type === "missing") {
            return [[secretName, ""]];
          } else if (readSecret.type === "locked") {
            // Locked secrets are left out
          }
          return [];
        }),
    ),
    pleaseignorethis: {
      checksums: Object.fromEntries(
        decryptedSecrets
          .entries()
          .flatMap(([secretName, readSecret]): [string, string][] => {
            if (readSecret.type === "ok") {
              return [[secretName, common.hashWithBlake2b(readSecret.value)]];
            } else if (readSecret.type === "missing") {
              return [[secretName, ""]];
            } else if (readSecret.type === "locked") {
              // Locked secrets are left out
            }
            return [];
          }),
      ),
      decryptedAtUnixMillis: Date.now(),
      decryptedOnCommitHash: await projectcommon.tryGetGitHeadCommitHash(),
    },
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(unlockedStore, null, 2), {
    mode: 0o600,
  });
  logger.info(`Decrypted secrets written to ${outPath}`);
}

export async function lockStore(
  logger: log.Logger,
  inPath: string,
): Promise<void> {
  // Plan a secret change for a given secret name and value
  const planSecretChangeFunc = async (
    unlockedStore: types.UnlockedStore,
    secretName: string,
  ): Promise<types.SecretChange | undefined> => {
    const secretValue = unlockedStore.secrets[secretName];
    const checksumFromUnlockedStore =
      unlockedStore.pleaseignorethis.checksums[secretName];
    // Not an edit when the value is:
    // - Absent (e.g., NO_VICTORS_ALLOWED_SECRET in Bob's yesodstore.unlocked.json.
    //   See README.md)
    // - Empty
    // - Unchanged (i.e., the checksum matches the checksum in the
    //   yesodstore.unlocked.json)
    const wasSecretEdited =
      secretValue !== undefined &&
      secretValue !== "" &&
      common.hashWithBlake2b(secretValue) !== checksumFromUnlockedStore;
    // If the user is not allowed to edit this secret, throw an error or return
    // undefined so that nothing changes
    if (!common.isSecretAllowedForUser(storeConfig, secretName, username)) {
      // TODO <24-12-2026,afjoseph> Is there ever a case where this can happen?
      // The user shouldn't even see the secret in their yesodstore.unlocked.json if
      // they don't have access to it
      if (wasSecretEdited) {
        throw new types.SecretEditNotAllowedError(
          `User ${username} is not allowed to edit secret "${secretName}"`,
        );
      }
      return undefined;
    }
    // Make recipients
    const recipients = Object.entries(storeConfig.users)
      .filter((entry: [string, types.User]) => {
        return common.isSecretAllowedForUser(storeConfig, secretName, entry[0]);
      })
      // Map as `${username} ${pubkey}`
      .map((entry: [string, types.User]) => `${entry[0]} ${pubkeys[entry[0]]}`);
    // Check if the secret file exists
    if (!fs.existsSync(await getSecretFileFromNameFunc(secretName))) {
      if (!wasSecretEdited) {
        logger.info(
          `Secret "${secretName}" does not exist and was not edited, skipping`,
        );
        return undefined;
      }
      // If it doesn't exist, create it with the new value
      return {
        secret: { name: secretName, value: secretValue, recipients },
        gained: recipients,
        lost: [],
      };
    }
    // Attempt to decrypt the secret
    const decryptedSecret = await common.decryptSecret(
      secretName,
      loadedSession.identity,
    );
    if (decryptedSecret.type !== "ok") {
      // If the secret was edited, throw an error
      if (wasSecretEdited) {
        throw new Error(
          `Secret ${secretName} is ${decryptedSecret.type} for ${username}. Ask an admin to re-run lockStore() first`,
        );
      }
      logger.warn(
        `Secret "${secretName}" could not be decrypted, skipping: ${decryptedSecret.type}`,
      );
      return undefined;
    }
    // Protect against a change since unlockStore. Be mindful that there is no
    // guarantee that unlockStore() and lockStore() will run on the same
    // machine or even in the same timeframe: someone could've changed the
    // value in the store since unlockStore() was run
    const changedInStore =
      common.hashWithBlake2b(decryptedSecret.value) !==
      checksumFromUnlockedStore;
    if (
      wasSecretEdited &&
      changedInStore &&
      secretValue !== decryptedSecret.value
    ) {
      throw new Error(
        `Secret ${secretName} changed since you unlocked. Delete ${inPath} and re-run unlockStore()`,
      );
    }
    // Get the new value
    const newSecretValue = wasSecretEdited
      ? secretValue
      : decryptedSecret.value;
    const gained = recipients.filter(
      (r) => !decryptedSecret.recipients.includes(r),
    );
    const lost = decryptedSecret.recipients.filter(
      (r) => !recipients.includes(r),
    );
    if (
      newSecretValue === decryptedSecret.value &&
      gained.length === 0 &&
      lost.length === 0
    ) {
      logger.info(`Secret "${secretName}" unchanged, skipping`);
      return undefined;
    }
    return {
      secret: { name: secretName, value: newSecretValue, recipients },
      gained,
      lost,
    };
  };
  const getSecretFileFromNameFunc = async (
    secretName: string,
  ): Promise<string> => {
    return path.join(await common.getSecretStorePath(), `${secretName}.age`);
  };

  // Ensure TTY
  await common.ensureTTY();

  // Parse UnlockedStore
  if (!fs.existsSync(inPath)) {
    throw new types.UnlockedStoreDoesNotExistError(
      `Unlocked store file does not exist at ${inPath}`,
    );
  }
  let unlockedStore: types.UnlockedStore;
  try {
    unlockedStore = await common.parseUnlockedStore(inPath);
  } catch {
    // XXX <25-12-2026,afjoseph> Do not print errors: printing errors can
    // contain secrets in the unlocked store
    throw new types.BadUnlockedStoreError(`Invalid JSON at ${inPath}`);
  }
  // Also be sure that all secrets are strings: Typescript can't guarantee that
  // since we're reading from a random-ass JSON file
  for (const [k, v] of Object.entries(unlockedStore.secrets)) {
    if (typeof v !== "string") {
      throw new types.BadUnlockedStoreError(
        `Secret ${k} is not a string in ${inPath}`,
      );
    }
  }
  // Make sure UnlockedStore is not stale
  if (
    !unlockedStore.pleaseignorethis ||
    !unlockedStore.pleaseignorethis.decryptedAtUnixMillis ||
    !unlockedStore.pleaseignorethis.decryptedOnCommitHash
  ) {
    throw new types.BadUnlockedStoreError(
      `Unlocked store file at ${inPath} has missing pleaseignorethis metadata`,
    );
  }
  if (
    Date.now() - unlockedStore.pleaseignorethis.decryptedAtUnixMillis >
    common.UNLOCKEDSTORE_MAX_AGE_MILLIS
  ) {
    throw new types.StaleUnlockedStoreError(
      `Unlocked store file at ${inPath} is stale. Delete it and re-run unlockStore()`,
    );
  }
  if (
    (await projectcommon.tryGetGitHeadCommitHash()) !==
    unlockedStore.pleaseignorethis.decryptedOnCommitHash
  ) {
    throw new types.StaleUnlockedStoreError(
      `Unlocked store file at ${inPath} was decrypted on a different commit. Delete it and re-run unlockStore()`,
    );
  }

  // Get installed keypair
  const { username } = await common.mustGetInstalledKeypair();
  // Start or load a secret session
  const loadedSession = await loadOrStartSession(logger);
  // Get store config
  const storeConfig = await common.mustGetInstalledSecretStoreConfig();
  // Get every user's pubkey from $ROOT/.yesod/pubkeys
  const pubkeys: Record<string, string> = Object.fromEntries(
    await Promise.all(
      Object.keys(storeConfig.users).map(
        async (u: string): Promise<[string, string]> => [
          u,
          await common.mustGetStorePubKeyForUser(storeConfig, u),
        ],
      ),
    ),
  );
  // Double-check that the pubkey in the store matches the pubkey for this
  // user
  const myPubKey = await age.identityToRecipient(loadedSession.identity);
  if (pubkeys[username] !== myPubKey) {
    throw new Error(`Store does not have your pubkey for ${username}`);
  }

  // Vet the secrets in the unlocked file against the store config
  const unknownSecrets = Object.keys(unlockedStore.secrets).filter(
    (secretName: string) => !storeConfig.secrets[secretName],
  );
  if (unknownSecrets.length > 0) {
    throw new Error(
      `Unknown secrets found in unlocked file: ${unknownSecrets.join(", ")}`,
    );
  }

  // Loop over the secrets in the unlocked file
  let secretChanges = await Promise.all(
    Object.keys(storeConfig.secrets).map(async (secretName: string) => {
      return await planSecretChangeFunc(unlockedStore, secretName);
    }),
  );
  // We don't care about undefined since they essentially means skips
  secretChanges = secretChanges.filter((change) => change !== undefined);

  // Approve every single gain
  for (const secretChange of secretChanges) {
    for (const recipient of secretChange!.gained) {
      const [gainer, pubkey] = recipient.split(" ") as [string, string];
      logger.warn(
        `User ${gainer} (PubKeyShortHash ${common.getPubKeyShortHash(pubkey)}) gained access to secret ${secretChange!.secret.name}`,
      );
      const isYes = await inquireConfirm({
        message: "Grant this access?",
        default: false,
      });
      if (!isYes) {
        throw new types.GrantRefusedError(
          `User ${gainer} (PubKeyShortHash ${common.getPubKeyShortHash(pubkey)}) gained access to secret ${secretChange!.secret.name}, but you did not grant it`,
        );
      }
    }
  }

  const encryptedSecrets: {
    secretFilePath: string;
    secret: Uint8Array;
  }[] = [];
  for (const secretChange of secretChanges) {
    // Make an encrypter and add all recipients to it
    const encrypter = new age.Encrypter();
    for (const recipient of secretChange!.secret.recipients) {
      // A recipient is of the form `${username} ${pubkey}`, so we need to
      // split it to get the pubkey
      const pubkey = recipient.split(" ")[1]!;
      encrypter.addRecipient(pubkey);
    }

    // Encrypt once, after every recipient is added
    encryptedSecrets.push({
      secretFilePath: await getSecretFileFromNameFunc(
        secretChange!.secret.name,
      ),
      secret: await encrypter.encrypt(JSON.stringify(secretChange!.secret)),
    });
  }

  for (const { secretFilePath, secret } of encryptedSecrets) {
    fs.writeFileSync(secretFilePath, secret);
  }

  for (const secretChange of secretChanges) {
    logger.info(`Secret ${secretChange!.secret.name} updated`);
    for (const gained of secretChange!.gained) {
      logger.info(`  Gained recipient: ${gained}`);
    }
    for (const lost of secretChange!.lost) {
      logger.info(`  Lost recipient: ${lost}`);
    }
  }

  fs.rmSync(inPath, { force: true });
  logger.info(`Secrets locked and written to store and unlocked file removed`);
}

// Load or start a YesodSecrets session. If a saved session existsin the OSX
// chain, it will be loaded. Otherwise, a new session will be started and saved
// to the OSX keychain.
export async function loadOrStartSession(
  logger: log.Logger,
): Promise<session.Session> {
  await common.ensureTTY();

  const savedSession = await session.loadSavedSession();
  if (savedSession) {
    logger.info(`Reusing saved YesodSecrets session`);
    return savedSession;
  }

  const { username, privKeyPath } = await common.mustGetInstalledKeypair();
  const passphrase = await prompt.getKeypairPassphraseFromUser();
  const identity = await common.mustDecryptIdentity(privKeyPath, passphrase);
  const ret = await session.saveSession(identity);
  logger.info(`YesodSecrets session started for user ${username}`);

  return ret;
}

// Start a session, or extend the live one to a full hour from now
export async function login(logger: log.Logger): Promise<void> {
  const { identity } = await loadOrStartSession(logger);
  const { expiresAt } = await session.saveSession(identity);
  logger.info(
    `YesodSecrets session valid until ${new Date(expiresAt).toLocaleTimeString()}`,
  );
}

// Given a string, resolve all secrets in the form of
// {{FROMYESOD__MY_SECRET}} and return the string with the secrets replaced
// with their decrypted values. If a secret cannot be decrypted, an error will
// be thrown
export async function resolveSecrets(text: string): Promise<string> {
  const regex = /\{\{FROMYESOD__([A-Za-z0-9_-]+)\}\}/g;
  const uniqueMatches = new Set(Array.from(text.matchAll(regex), (m) => m[1]!));
  // Not `!text.matchAll()`: an iterator is always truthy
  if (uniqueMatches.size === 0) {
    return text;
  }

  // Load the saved session
  const savedSession = await session.loadSavedSession();
  if (!savedSession) {
    throw new types.NoSessionError(
      `No saved YesodSecrets session found. Run (yesod:login) or call loadOrStartSession()`,
    );
  }

  // Load the store config
  const storeConfig = await common.mustGetInstalledSecretStoreConfig();

  // Map the uniqueMatches to their decrypted values, throwing an error if any
  // secret is missing from the store config or cannot be decrypted
  const substringsToBeReplacedPromises = Array.from(
    uniqueMatches,
    async (match: string): Promise<[string, string]> => {
      if (!storeConfig.secrets[match]) {
        throw new types.UnknownSecretError(
          `Secret ${match} found in text but not in store config`,
        );
      }
      const decryptedSecret = await common.decryptSecret(
        match,
        savedSession.identity,
      );
      if (decryptedSecret.type !== "ok") {
        const ReadError =
          decryptedSecret.type === "missing"
            ? types.SecretMissingError
            : types.SecretLockedError;
        throw new ReadError(
          `Secret ${match} could not be decrypted: type=${decryptedSecret.type}`,
        );
      }
      return [match, decryptedSecret.value];
    },
  );
  const substringsToBeReplaced = Object.fromEntries(
    await Promise.all(substringsToBeReplacedPromises),
  );

  // Replace all occurrences of the secrets in the text with their decrypted values
  return text.replace(
    regex,
    (_, name: string) => substringsToBeReplaced[name]!,
  );
}
