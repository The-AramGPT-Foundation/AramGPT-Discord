export const MAX_MESSAGE_LENGTH = 2000;

const EMPTY_MESSAGE = "[EMPTY MESSAGE]";

function mentionPattern(clientId) {
  if (!clientId) return null;
  return new RegExp(`<@!?${clientId}>`, "g");
}

/** melbow's promptfilter(), adapted for Discord's raw message payloads. */
export function promptFilter(content, displayName, clientId, mentionedUsers = []) {
  let finale = content ?? "";
  const pattern = mentionPattern(clientId);

  if (pattern) {
    const stripped = finale.replaceAll(pattern, "").trim();
    if (stripped === "") {
      finale = EMPTY_MESSAGE;
    }
  }

  finale = `User ${displayName}: ${finale}`;

  if (pattern) {
    finale = finale.replaceAll(pattern, "(Mentioned you)");
  }

  // Melbow 1.2 turns remaining user mentions into readable names. The raw
  // gateway has no user cache, so use the mentions attached to the message.
  finale = finale.replace(/<@!?(\d+)>/g, (_match, id) => {
    const user = mentionedUsers.find((entry) => entry && String(entry.id) === id);
    const name = user?.global_name ?? user?.username;

    return name ? `[User ${name}]` : "Unknown User";
  });

  return finale;
}

export function pickLoadingMessage(loadingMessages) {
  if (!Array.isArray(loadingMessages) || loadingMessages.length === 0) {
    return "Response loading...";
  }

  const index = Math.floor(Math.random() * loadingMessages.length);
  return loadingMessages[index];
}

export function clamp(text) {
  const value = String(text ?? "");

  if (value.length <= MAX_MESSAGE_LENGTH) {
    return value;
  }

  return `${value.slice(0, MAX_MESSAGE_LENGTH - 20)}\n\n...too long`;
}
