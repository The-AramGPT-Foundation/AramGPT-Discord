import {
  addMemory,
  callAPI,
  cancelRequest,
  clearMemory,
  getController,
  releaseController,
  status,
  userConf
} from "./common.js";

const STRING = 3;
const BOOLEAN = 5;
const USER = 6;
const MAX_CHOICES = 25;

function personaChoices(config) {
  return Object.keys(config.personas ?? {})
    .slice(0, MAX_CHOICES)
    .map((name) => ({ name, value: name }));
}

function defaultPersona(config) {
  return config.defaultPersona ?? Object.keys(config.personas ?? {})[0];
}

/**
 * Command registry shared by the Worker and scripts/register-commands.mjs.
 * Each command exposes Discord's raw command JSON and a handler that returns
 * the text to send back.
 */
export function createCommands(config) {
  const personas = config.personas ?? {};

  return {
    ping: {
      data: {
        name: "ping",
        description: "Replies with Pong! Useful to test the bot"
      },
      handler: async () => {
        status("command", "Ping received! Responding...");
        return "Pong!";
      }
    },

    info: {
      data: {
        name: "info",
        description: "Gives version info"
      },
      handler: async () => {
        const version = config.engineVersion ?? "1.0";
        return `This bot is running Melbow engine Public ${version} on Cloudflare Workers, which you can access here: https://github.com/80HD-0/melbow`;
      }
    },

    help: {
      data: {
        name: "help",
        description: "Gives help for the bot. Not a licensed therapist."
      },
      handler: async () =>
        `Melbow help:

**/info** - Gives version info
**/ping** - Replies with Pong! Useful to test the bot
**/sysprompt** - Changes the system prompt to one of a few owner-set presets
**/userprompt** - Adds a second prompt that the AI will try to add to the first one.
**/help** - Displays this message
**/discreet** - Sends a message to the bot, but only you can see the answer.
**/clearmemory** - Clears your memory with the AI.
**/fastmodel** - Toggles the faster AI model.
**/waitmsgs** - Toggles the waiting message under AI responses.
**/authorize** - Authorizes another user to join your memory file.
**/deauthorize** - Revokes a user's access to join your memory file.
**/joinmem** - Join another user's conversation with the bot. Leave the user blank to unjoin.
**/cancelrequest** - Cancels your current message request if you have one.

**Note:** This bot is running the open-source Melbow engine. It is not unique or developed by the bot owner (unless the bot owner is 80HD-0).`
    },

    discreet: {
      data: {
        name: "discreet",
        description:
          "Sends a message to the bot, but only you can see the answer. Works in all servers.",
        options: [
          {
            type: STRING,
            name: "message",
            description: "The message to send to the bot.",
            required: true
          }
        ]
      },
      handler: async ({ storage, userId, options, env }) => {
        status("command", "Discreet AI call requested");
        const controller = getController(userId);
        try {
          return await callAPI({
            storage,
            userId,
            model: config.model,
            message: options.message,
            config,
            env,
            signal: controller.signal
          });
        } finally {
          releaseController(userId, controller);
        }
      }
    },

    clearmemory: {
      data: {
        name: "clearmemory",
        description: "Clears your memory with the AI."
      },
      handler: async ({ storage, userId }) => {
        status("command", `User ${userId} requested to clear their memory file.`);
        await clearMemory(
          storage,
          userId,
          personas[defaultPersona(config)],
          defaultPersona(config)
        );
        return "Your memory file was cleared and set to the default prompt!";
      }
    },

    sysprompt: {
      data: {
        name: "sysprompt",
        description:
          "Clears your memory with the AI and sets the system prompt to a template.",
        options: [
          {
            type: STRING,
            name: "prompt",
            description: "The prompt template to use",
            required: true,
            choices: personaChoices(config)
          }
        ]
      },
      handler: async ({ storage, userId, options }) => {
        const prompt = options.prompt;

        if (!Object.prototype.hasOwnProperty.call(personas, prompt)) {
          return "That prompt template does not exist.";
        }

        status("command", `User ${userId} requested to change their prompt.`);
        await clearMemory(storage, userId, personas[prompt], prompt);
        return `Your memory file was cleared and your prompt was set to ${prompt}!`;
      }
    },

    userprompt: {
      data: {
        name: "userprompt",
        description:
          "Adds a second prompt that the AI will try to add to the first one.",
        options: [
          {
            type: STRING,
            name: "prompt",
            description: "The prompt to add to your memory file.",
            required: true
          }
        ]
      },
      handler: async ({ storage, userId, options }) => {
        status("command", `User ${userId} requested to set a user prompt.`);
        await addMemory(
          storage,
          userId,
          "system",
          "The following is a prompt from your user that modifies your original prompt. Follow both to the best of your ability. If there are multiple of these, follow the last one. Here is the user prompt: " +
            options.prompt
        );
        return "Your custom prompt was set!";
      }
    },

    fastmodel: {
      data: {
        name: "fastmodel",
        description:
          "Allows you to change whether or not to respond using the fast AI. Not available on all bot instances",
        options: [
          {
            type: BOOLEAN,
            name: "fastmodel",
            description: "Whether or not to use the fast model",
            required: true
          }
        ]
      },
      handler: async ({ storage, userId, options }) => {
        status("command", `User ${userId} requested to enable/disable fastmodel.`);
        await userConf(storage, userId, "fastmodel", options.fastmodel);
        return `Fast model has been set to ${Boolean(options.fastmodel)}!`;
      }
    },

    waitmsgs: {
      data: {
        name: "waitmsgs",
        description:
          "Allows you to change whether or not waiting messages appear under AI responses.",
        options: [
          {
            type: BOOLEAN,
            name: "waitmsgs",
            description: "Whether or not to do waiting messages",
            required: true
          }
        ]
      },
      handler: async ({ storage, userId, options }) => {
        status("command", `User ${userId} requested to enable/disable waitmsgs.`);
        await userConf(storage, userId, "waitmsgs", options.waitmsgs, "set");
        return `Waitmessages have been set to ${Boolean(options.waitmsgs)}!`;
      }
    },

    authorize: {
      data: {
        name: "authorize",
        description: "Authorize another user to join into your memory file!",
        options: [
          {
            type: USER,
            name: "user",
            description: "Who to authorize",
            required: true
          }
        ]
      },
      handler: async ({ storage, userId, options }) => {
        const target = String(options.user);
        status(
          "command",
          `User ${userId} authorized ${target} to join their memory file.`
        );
        await userConf(storage, userId, "authorizedusers", target, "join");
        return `Authorized <@${target}> to join your memory file!`;
      }
    },

    deauthorize: {
      data: {
        name: "deauthorize",
        description:
          "Deauthorize another user to prevent them from joining into your memory file!",
        options: [
          {
            type: USER,
            name: "user",
            description: "Who to deauthorize",
            required: true
          }
        ]
      },
      handler: async ({ storage, userId, options }) => {
        const target = String(options.user);
        status(
          "command",
          `User ${userId} deauthorized ${target} from joining their memory file.`
        );
        await userConf(storage, userId, "authorizedusers", target, "unjoin");
        return `Deauthorized <@${target}> from joining your memory file!`;
      }
    },

    joinmem: {
      data: {
        name: "joinmem",
        description:
          "Join another person's conversation with the bot! Requires them to authorize you.",
        options: [
          {
            type: USER,
            name: "user",
            description: "Who to join, leave blank to unjoin",
            required: false
          }
        ]
      },
      handler: async ({ storage, userId, options }) => {
        if (options.user == null) {
          status("command", `User ${userId} unjoined their memory file.`);
          await userConf(storage, userId, "joinedmem", "", "set");
          return "Unjoined your memory file!";
        }

        const target = String(options.user);

        if (target === String(userId)) {
          return "You cannot join your own memory file.";
        }

        status(
          "command",
          `User ${userId} joined ${target}'s memory file.`
        );
        await userConf(storage, userId, "joinedmem", target, "set");
        return `Joined <@${target}>'s memory file! Make sure you are authorized to do so or messages will fail to send.`;
      }
    },

    cancelrequest: {
      data: {
        name: "cancelrequest",
        description: "Cancels your current message request if you have one."
      },
      handler: async ({ userId }) => {
        status(
          "command",
          `User ${userId} requested to cancel their current message request.`
        );
        return cancelRequest(userId);
      }
    }
  };
}
