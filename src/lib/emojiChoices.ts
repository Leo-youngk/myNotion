/** Shared emoji palettes for page icons and AI assistant avatars. */
export const PAGE_EMOJI_CHOICES = [
  '📄', '📝', '📖', '📚', '🌿', '🧘', '📐', '🌱', '🎙️', '📓',
  '🗂️', '🪶', '💡', '✦', '🧭', '📌', '⚡', '🎯', '🔖', '🛠️',
] as const;

export const AGENT_EMOJI_CHOICES = [
  ...PAGE_EMOJI_CHOICES,
  '💬', '🤖', '🧠', '✨', '🌟', '🪄', '🐱', '🦊', '🦉', '🔮',
] as const;
