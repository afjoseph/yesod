// This file houses saving/loading functionality for YesodSecrets sessions in
// OSX keychain
import * as sh from "../shell.ts";
import * as projectcommon from "../common.ts";

const SERVICE_NAME = "yesod";

export interface Session {
  identity: string;
  expiresAt: number;
}

// Session has expired
class SessionExpiredError extends Error {}

function marshallSession(session: Session): string {
  return JSON.stringify(session);
}

function parseSession(raw: string, now: number): Session {
  const session = JSON.parse(raw) as Session;
  if (session.expiresAt < now) {
    throw new SessionExpiredError();
  }
  return session;
}

// Loads a YesodSession
export async function loadSavedSession(): Promise<Session | null> {
  // Load the marshalled session string from OSX Keychain
  const account = await projectcommon.getGitProjectName();
  const ret = await sh.$q({
    nothrow: true,
  })`security find-generic-password -s ${SERVICE_NAME} -a ${account} -w`;
  // 44 is security's "I didn't find the item, brother man" exit code
  if (ret.exitCode === 44) {
    return null;
  }
  if (ret.exitCode !== 0) {
    throw new Error(
      `Failed to load session from keychain: ${ret.stderr || ret.stdout}`,
    );
  }

  // Try to parse and return
  try {
    return parseSession(ret.stdout.trim(), Date.now());
  } catch (err) {
    if (err instanceof SessionExpiredError) {
      await deleteSavedSession();
      return null;
    }
    // Rethrow
    throw err;
  }
}

export async function deleteSavedSession(): Promise<void> {
  const account = await projectcommon.getGitProjectName();
  const ret = await sh.$q({
    nothrow: true,
  })`security delete-generic-password -s ${SERVICE_NAME} -a ${account}`;
  if (ret.exitCode !== 0) {
    throw new Error(
      `Failed to delete session from keychain: ${ret.stderr || ret.stdout}`,
    );
  }
}

export async function saveSession(identity: string): Promise<Session> {
  const account = await projectcommon.getGitProjectName();
  const marshalledSession = marshallSession({
    identity,
    // 1 hour from now
    expiresAt: Date.now() + 60 * 60 * 1000,
  });
  const ret = await sh.$q({
    nothrow: true,
  })`security add-generic-password -s ${SERVICE_NAME} -a ${account} -w ${marshalledSession} -U`;
  if (ret.exitCode !== 0) {
    throw new Error(
      `Failed to save session to keychain: ${ret.stderr || ret.stdout}`,
    );
  }
  // Read it back just to be sure
  const loadedSession = await loadSavedSession();
  if (!loadedSession) {
    throw new Error(`Failed to verify saved session in keychain`);
  }
  return loadedSession;
}
