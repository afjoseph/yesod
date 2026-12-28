import inquirePassword from "@inquirer/password";
import inquireInput from "@inquirer/input";

export async function getKeypairPassphraseAndUsernameFromUser(): Promise<{
  username: string;
  passphrase: string;
}> {
  // Get username and passphrase
  const username = (
    await inquireInput({
      message: `Enter your username (keep it [a-zA-Z0-9_-] and short): `,
    })
  ).trim();
  if (!username) {
    throw new Error("Username is required to generate keypair");
  }
  const passphrase = await inquirePassword({
    message: "Enter your YesodKeyPair passphrase:",
    toggleMask: false,
  });
  if (!passphrase) {
    throw new Error("Passphrase is required to generate keypair");
  }
  const again = await inquirePassword({
    message: "Confirm your YesodKeyPair passphrase:",
    toggleMask: false,
  });
  if (passphrase !== again) {
    throw new Error("Passphrases do not match");
  }

  // Test regex
  if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
    throw new Error(
      "Username must only contain alphanumeric characters, underscores, or hyphens",
    );
  }
  return { username, passphrase };
}

export async function getKeypairPassphraseFromUser(): Promise<string> {
  // Get a password from user
  const password = await inquirePassword({
    message: "Enter your YesodKeyPair passphrase:",
    toggleMask: false,
  });
  if (!password) {
    throw new Error("Password is required to generate keypair");
  }
  return password;
}
