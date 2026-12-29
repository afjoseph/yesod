# Yesod

Lispy Command Orchestration Framework

## What is Yesod

Yesod is a command orchestration framework. Just like
Makefile/Justfile/Rake/MageFile, it runs tasks. Its main advantage is the
ability to write those tasks in a mature scripting language (i.e., TypeScript)
with clean shell capabilities (through [zx](https://github.com/google/zx) and
`yesod/shell`)

Some terminology: **Yesod** is the name of the framework. Yesod **produces
Instigators**, just like an educational institution is meant to produce
thinkers. An Instigator is the entrypoint to your project: it lives in
`$ROOT/instigator`, holds your commands, and is called through `./x`

Here's what you get with every Instigator:

- Invocation IDs
    - Every run has a unique ID (e.g., `INVOedc5f7c8`), available to your
      commands through `yesod.getInvocationID()` and to any process they spawn
      through the `INVOCATIONID` environment variable
    - This is tremendously helpful in debugging: hardcode it in whatever you
      build, and you can trace an artifact back to the run that built it
- Logs
    - The output of every run is also written to its own file in `$ROOT/__logs`,
      with the invocation ID in its name
- Validation before execution
    - You can chain commands in one expression (see `DSL Syntax`). A typo in the
      name of the last command fails the whole expression before the first
      command runs
- Secrets
    - See `On The YesodSecrets Subsystem`
- Receipts
    - Every run prints a receipt with its invocation ID, repo, branch and
      commit, and copies it to your clipboard
    - Paste them in your notes and you have a clean deployment log:

            - [x] Run tests

                // INVOedc5f7c8
                // myproject:main:a7ba0158
                // RAN SUCCESSFULLY
                ./x '(back:test)'

            - [x] Run migration on staging

                // INVOa2d30884
                // myproject:staging:8c6c4f88
                // RAN SUCCESSFULLY
                ./x '(db:migrate env:staging)'

            - [x] Deploy to staging

                // INVO7845fcf1
                // myproject:staging:8c6c4f88
                // RAN SUCCESSFULLY
                ./x '(back:deploy env:staging)'

## Getting Started

Before we start, Yesod has a couple of requirements:
- Yesod only runs inside a Git repo
- Yesod only runs on OSX machines
- You should add these to your project's root

      # $ROOT/.yarnrc.yml
      nodeLinker: node-modules
      approvedGitRepositories:
        - "https://github.com/afjoseph/yesod.git"

      # $ROOT/.gitignore
      node_modules/
      __logs/

Let's assume your project is in `$ROOT` and you'd like Yesod to maintain it:

    cd $ROOT

    // You'll need a place for Yesod to live. This'll be the `instigator`
    // subdirectory
    mkdir -p instigator/src
    cd instigator

    // Don't use `yarn init` here: it makes a nested Git repo in `instigator`,
    // which Yesod would then mistake for your project's root
    echo '{ "name": "instigator", "private": true, "type": "module" }' > package.json
    touch yarn.lock

    yarn add yesod@github:afjoseph/yesod tsx
    // To upgrade an existing installation, run `yarn up yesod@github:afjoseph/yesod`

    // Make a new src/index.ts file that looks like this
    cat src/index.ts

        import * as yesod from "yesod"

        await yesod.main({
            commands: {
              greet: {
                description: "Say hello",
                argsDescription: ["name: Person to greet"],
                action: async (positional, named) => {
                    console.log(`Hello, ${named.name} xD xD`)
                },
              },
            },
            // Do something before any command run
            onInit: async () => {},
            // Do something right after all commands run
            onExit: (ctx: yesod.OnExitContext) => {},
        })

    // Then install the ./x script
    yarn tsx src/index.ts '(yesod:install-x)'

    // Then run a command
    cd $ROOT
    ./x '(greet name:habibi)'

## DSL Syntax

    // Simple command with named arg
    (greet name:world)

    // Assign return value to variable
    config:(get-env env:prod)

    // Chain commands, reference variables
    config:(get-env env:prod) (deploy config:$config)

    // Discard return value (for commands with `returns`)
    _:(get-env)

    // Positional args
    (deploy prod verbose)

## On The YesodSecrets Subsystem

YesodSecrets (see `src/secrets`) is a subsystem responsible for maintaining the
secrets of a project so that Yesod commands can resolve those secrets in
runtime in a secure and version-controlled manner

Each secret is essentially an [age](https://age-encryption.org) file, encrypted
to only the people allowed to read/write and maintained in a `config.json`

### Overview

Let's assume you have the project from `Getting Started`

The typical flow is to:
- Run `./x '(yesod:install-keypair)'` to generate a new keypair for this
  machine and the user
- Run `./x '(yesod:install-store)'` to initialize and place a
  YesodSecretsStore in $ROOT/.yesodsecrets
    - Now we have a store with a single user (the current user, who is also the
      admin) and MY_FIRST_SECRET, an admin-only template secret with no value
    - The admin (or whomever) can edit $ROOT/.yesod/config.json to
      add/modify users and secrets
    - Each secret is stored in its own file,
      $ROOT/.yesod/${secretName}.age, encrypted with the public keys of
      all users who have access to it
    - Each user's public key is stored in its own file,
      $ROOT/.yesod/pubkeys/${username}.pub. config.json only holds its
      pubkeyshorthash
- Run `./x '(yesod:unlock-store outpath:/tmp/unlockedstore.json)'` to unlock
  the store to `/tmp/unlockedstore.json`
- Modify any secrets you want
- Run `./x '(yesod:lock-store inpath:/tmp/unlockedstore.json)'` to lock
  the store

Take the following example config.json:

    // $ROOT/.yesod/config.json
    {
      "name": "myproject",
      "users": {
        "alice": {
          "group": "admin",
          "pubkeyshorthash": "3f9a1c07d2b84e65"
        },
        "bob": {
          "group": "dev",
          "pubkeyshorthash": "b70e4d29a1f6c358"
        },
        "victor": {
          "group": "datascience",
          "pubkeyshorthash": "51c8e0a96f2d7b34"
        }
      },
      "secrets": {
        "DB_PASSWORD": {
          "allowedGroups": ["admin"],
          "allowedUsers": ["bob"]
        }
      }
    }

The above config assumes a secret in $ROOT/.yesod/DB_PASSWORD.age,
which is encrypted with the public keys of alice and bob, and the public keys
of all three users in $ROOT/.yesod/pubkeys/{alice,bob,victor}.pub

When alice/bob run unlockStore(), they'll get an yesodstore.unlocked.json that
looks like:

    // /tmp/yesodstore.unlocked.json
    {
      "secrets": {
        "DB_PASSWORD": "supersecretpassword"
      },
      "pleaseignorethis": {
        "checksums": {
          "DB_PASSWORD": "blake2b512checksum"
        },
        "decryptedAtUnixMillis": 1660161120000,
        "decryptedOnCommitHash": "36aa18b..."
      }
    }

Alice can modify the above yesodstore.unlocked.json (without touching
pleaseignorethis) then run lockStore() to re-encrypt the secrets and write
them back to the store

lockStore() rejects a yesodstore.unlocked.json that:
- Was unlocked over an hour ago
- Was unlocked on a different commit than the current HEAD

In both cases, delete it, re-run unlockStore() and redo the edits

### Adding a user

Assume Bob joins the project. Bob runs `./x '(yesod:install-keypair)'`, then
`./x '(yesod:print-pubkey)'` to print Bob's public key and PubKeyShortHash.
Bob (or an admin) saves the public key in $ROOT/.yesod/pubkeys/bob.pub and
adds Bob to config.json:

    // $ROOT/.yesod/config.json
    {
      ...
      "users": {
        ...
        "bob": {
          "group": "dev",
          "pubkeyshorthash": "b70e4d29a1f6c358"
        }
      }
    }

Then, Bob sends both public key and PubKeyShortHash to the admin and the admin
will see that PubKeyShortHash in a prompt when locking the store with new
secrets and can approve each secret for Bob's PubKeyShortHash

### Resolving secrets in your project configurations

Assume you have a file `$ROOT/infraconfig.yaml` that has a connection string
for your DB. With Yesod, your file can be written like this:

    // $ROOT/infraconfig.yaml
    ...
    ...
    DBConnString: {{FROMYESOD__MY_AWESOME_DB_CONNSTRING}}

Assume you wanna save your DB connection string, which is a very secret value,
in your YesodSecrets store and use it in a Yesod command. You can do so like
this

    import * as yesod from "yesod"
    import * as log from "yesod/log"
    import * as secrets from "yesod/secrets"

    const logger = log.createDefaultLogger("MYPROJECT")

    await yesod.main({
        commands: {
          "migrate-db": {
            description: "Run the DB migrations",
            action: async () => {
                // Asks for your keypair's passphrase if there's no live session
                await secrets.loadOrStartSession(logger)
                // => "postgres://app:supersecretpassword@localhost/mydb"
                const dbUrl = await secrets.resolveSecrets(
                    "postgres://app:{{FROMYESOD__DB_PASSWORD}}@localhost/mydb",
                )
                // Use dbUrl
            },
          },
        },
    })

`loadOrStartSession()` needs a TTY. It saves the session in the OSX keychain
for an hour, so you're not asked for the passphrase on every run

`resolveSecrets()` throws if:
- There's no live session
- The secret is not in config.json
- The secret is in config.json but has no value yet
- You have no access to the secret

### On users with no access

Now assume Victor runs unlockStore(). He has no access to any secrets, so
he'll get an yesodstore.unlocked.json that looks like:

    // /tmp/yesodstore.unlocked.json
    {
      "secrets": {},
      "pleaseignorethis": {
        "checksums": {},
        "decryptedAtUnixMillis": 1660161120000,
        "decryptedOnCommitHash": "36aa18b..."
      }
    }

Victor cannot modify DB_PASSWORD (or any secrets actually at this point)

Victor, Alice and Bob can, however, add new secrets by modifying
config.json, running unlockStore(), adding the secret to the
yesodstore.unlocked.json, then running lockStore()

Assume someone modifies config.json to add API_KEY as a new secret like
this:

    // $ROOT/.yesod/config.json
    {
      "name": "myproject",
      "users": {
        "alice": {
          "group": "admin",
          "pubkeyshorthash": "3f9a1c07d2b84e65"
        },
        "bob": {
          "group": "dev",
          "pubkeyshorthash": "b70e4d29a1f6c358"
        },
        "victor": {
          "group": "datascience",
          "pubkeyshorthash": "51c8e0a96f2d7b34"
          }
      },
      "secrets": {
        "DB_PASSWORD": {
          "allowedGroups": ["admin"],
          "allowedUsers": ["bob"]
        },
        "API_KEY": {
          "allowedGroups": ["admin", "dev"],
          "allowedUsers": ["victor"]
        }
      }
    }

At this point, depending on who runs unlockStore(), the yesodstore.unlocked.json
will look different. Assume Alice or Bob runs unlockStore(), they'll get:

    // /tmp/yesodstore.unlocked.json
    {
      "secrets": {
        "DB_PASSWORD": "supersecretpassword",
        "API_KEY": ""
      },
      "pleaseignorethis": {
        "checksums": {
          "DB_PASSWORD": "blake2b512checksum",
          "API_KEY": ""
        },
        "decryptedAtUnixMillis": 1660161120000,
        "decryptedOnCommitHash": "36aa18b..."
      }
    }

API_KEY is empty (because it is in config.json but has no file in
$ROOT/.yesod/API_KEY.age yet). Alice or Bob can add API_KEY to the
yesodstore.unlocked.json, then run lockStore() to create it

If Victor runs unlockStore(), he'll get:

    // /tmp/yesodstore.unlocked.json
    {
      "secrets": {
        "API_KEY": ""
      },
      "pleaseignorethis": {
        "checksums": {
          "API_KEY": ""
        },
        "decryptedAtUnixMillis": 1660161120000,
        "decryptedOnCommitHash": "36aa18b..."
      }
    }

Victor can still add API_KEY to the yesodstore.unlocked.json, then run lockStore()
to create it

### On users with no access adding a new secret

There is a funny case here: assume Victor wants to add a new secret
NO_VICTORS_ALLOWED_SECRET where Victor has no access to the secret like so

    // $ROOT/.yesod/config.json
    {
      "name": "myproject",
      "users": {
        "alice": {
          "group": "admin",
          "pubkeyshorthash": "3f9a1c07d2b84e65"
        },
        "bob": {
          "group": "dev",
          "pubkeyshorthash": "b70e4d29a1f6c358"
        },
        "victor": {
          "group": "datascience",
          "pubkeyshorthash": "51c8e0a96f2d7b34"
          }
      },
      "secrets": {
        "DB_PASSWORD": {
          "allowedGroups": ["admin"],
          "allowedUsers": ["bob"]
        },
        "API_KEY": {
          "allowedGroups": ["admin", "dev"],
          "allowedUsers": ["victor"]
        },
        "NO_VICTORS_ALLOWED_SECRET": {
          "allowedGroups": ["admin"],
          "allowedUsers": []
        }
      }
    }

If Bob (who has no access to NO_VICTORS_ALLOWED_SECRET) or Victor (who also
has no access to NO_VICTORS_ALLOWED_SECRET) runs unlockStore(), they'll get
an yesodstore.unlocked.json that looks like:

    // For Bob, he'll get:
    // /tmp/yesodstore.unlocked.json
    {
      "secrets": {
        "DB_PASSWORD": "supersecretpassword",
        "API_KEY": "whatever"
      },
      "pleaseignorethis": {
        "checksums": {
          "DB_PASSWORD": "blake2b512(DB_PASSWORD)",
          "API_KEY": "blake2b512(API_KEY)"
        },
        "decryptedAtUnixMillis": 1660161120000,
        "decryptedOnCommitHash": "36aa18b..."
      }
    }

    // For Victor, he'll get:
    // /tmp/yesodstore.unlocked.json
    {
      "secrets": {
        "API_KEY": "whatever"
      },
      "pleaseignorethis": {
        "checksums": {
          "API_KEY": "blake2b512(API_KEY)"
        },
        "decryptedAtUnixMillis": 1660161120000,
        "decryptedOnCommitHash": "36aa18b..."
      }
    }

As you can see, in both cases, NO_VICTORS_ALLOWED_SECRET is not present in
the yesodstore.unlocked.json because both Bob and Victor have no access to it:
only Alice has access to it, so only Alice can run unlockStore() and see it
in her yesodstore.unlocked.json and add a value for it

### On users with no access modifying a secret they have no access to

Even if Victor changed config.json to make himself god-level admin, the
AGE-encrypted files are still encrypted with the proper public keys, so
Victor cannot read secrets he doesn't have access to, even if he modifies
config.json to give himself access. The only way for him to get access is to
be extra nice, ask an admin to change config.json to give him access, the
admin runs unlockStore(), changes nothing in the yesodstore.unlocked.json, then
runs lockStore() to re-encrypt the secrets with Victor's public key included
in the recipients list for the secret(s) he now has access to

### Secret revocation
- Revoking a user still means the user can read old versions of the secret:
  the secret must be rotated

### On deleting secrets, revocations and rotations

To delete a secret, simply remove it from config.json and nuke the .age file.
There's no need to run lockStore()

To revoke a user's access to a secret, an admin should:
- Edit config.json so that neither allowedUsers nor allowedGroups gives the user
  access to the secret. Be mindful that users in the admin group can access all
  secrets
- Run unlockStore() and change nothing in the yesodstore.unlocked.json
- Run lockStore() to re-encrypt the secret without that user's public key in the
  recipients list

Be mindful though that the user can still read the secret from old versions of
the store until it is rotated

To remove a user completely, an admin should remove them from the users list in
config.json, then run unlockStore() and lockStore() the same way to re-encrypt
all secrets without that user's public key in the recipients list

It should be an admin in both cases since lockStore() skips the secrets that
whoever runs it has no access to

### Command Reference

- `(yesod:install-keypair)`
    - Generates a keypair in your home directory for this Git repo
    - You can print your public key and `PubKeyShortHash`, which your admin
      would use to approve new secrets for you, with `(yesod:print-pubkey)`
- `(yesod:install-store)`
    - Installs the YesodSecret store in your Git repo
- `(yesod:login)`
    - Starts a session that lasts an hour, or extends the live one to a full
      hour, so `resolveSecrets()` works without unlocking the store
- `(yesod:unlock-store outpath:/tmp/unlockedstore.json)`
    - Unlocks the YesodSecret store and dumps it to `outpath` with your
      installed keypair from `(yesod:install-keypair)`
- `(yesod:lock-store inpath:/tmp/unlockedstore.json)`
    - Locks the YesodSecret store at `inpath`
- `(yesod:print-pubkey)`
    - Prints your public key, which goes in
      $ROOT/.yesod/pubkeys/${username}.pub, and its `PubKeyShortHash` (i.e.,
      think of it as a shortened version of your public key), which goes in
      config.json. The `PubKeyShortHash` is used by your admin to approve new
      secrets

## Development

    // Check syntax
    yarn check

    // Run tests
    yarn test

## Etymology

- Yesod is Hebrew word for "Foundation"
- It is the 9th Sephira (read: channel) in which the divine energy passes
  before manifesting in the physical world: Makuth, the 10th Sephira
- It essentially receives abstract intention from above and transmits it
  downward into concrete form
- I am also a big fan of the name and I'm very happy other [fantastic
  projects](https://www.yesodweb.com/) found resonance in the same idea
