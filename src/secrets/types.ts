// User edited a secret they have no access to
export class SecretEditNotAllowedError extends Error {}

// User answered no when asked to grant access to a secret
export class GrantRefusedError extends Error {}

// UnlockedStore does not exist
export class UnlockedStoreDoesNotExistError extends Error {}

// resolveSecrets() was called without a live session
export class NoSessionError extends Error {}

// A placeholder names a secret that is not in config.json
export class UnknownSecretError extends Error {}

// In config.json, but there is no .age file
export class SecretMissingError extends Error {}

// The .age file is not encrypted to this user
export class SecretLockedError extends Error {}

export interface User {
  group: string;
  pubkey: string;
}

export interface SecretPermissions {
  allowedGroups: string[];
  allowedUsers: string[];
}

// {
//  "name": "myproject",
//  "users": {
//    "alice": {
//      "group": "admin",
//      "pubkey": "age1pq1..."
//    },
//    "bob": {
//      "group": "dev",
//      "pubkey": "age1pq1..."
//    }
//  },
//  "secrets": {
//    "db_password": {
//      "allowedGroups": ["admin"],
//      "allowedUsers": ["bob"]
//    }
//  }
// }
export interface SecretStoreConfig {
  name: string;
  users: Record<string, User>;
  secrets: Record<string, SecretPermissions>;
}

export interface EncryptedSecret {
  name: string;
  value: string;
  recipients: string[];
}

export type ReadSecret =
  | { type: "ok"; value: string; recipients: string[] }
  // This user has no access to this secret
  | { type: "locked" }
  // In config.json, but no .age file exists in the filesystem
  | { type: "missing" };

export interface SecretChange {
  secret: EncryptedSecret;
  gained: string[];
  lost: string[];
}

// Represents an unlocked secret store, after the user runs unlockStore() and
// decrypts the secrets they have access to
// XXX <24-12-2026,afjoseph> Make sure to use Record, not Map, since
// JSON.stringify doesn't work with Map
export interface UnlockedStore {
  secrets: Record<string, string>;
  checksums: Record<string, string>;
}
