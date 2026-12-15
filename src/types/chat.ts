export type ChatUpdate = { type: 'delta'; text: string } | { type: 'status'; message: string };
export type ChatListener = (update: ChatUpdate) => void;

export type ChatEvent<T extends { answer: string }> =
  | ChatUpdate
  | { type: 'result'; result: T }
  | { type: 'error'; message: string };
