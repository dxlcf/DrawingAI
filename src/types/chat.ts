export type FunctionCall = {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
};
export type AssistantMessage = { role: 'assistant'; content: string | null; tool_calls?: FunctionCall[] };
export type ToolMessage = { role: 'tool'; tool_call_id: string; content: string };

export type ChatTraceEvent =
  | { type: 'turn'; round: number; model: string; input?: { role: 'user'; content: string } }
  | { type: 'assistant'; message: AssistantMessage }
  | { type: 'tool'; message: ToolMessage }
  | { type: 'summary'; text: string }
  | { type: 'local'; text: string }
  | { type: 'compat'; label: string; data: unknown };

export type ChatUpdate = ChatTraceEvent | { type: 'delta'; text: string } | { type: 'status'; message: string };
export type ChatListener = (update: ChatUpdate) => void;

export type ChatEvent<T extends { answer: string }> =
  | ChatUpdate
  | { type: 'result'; result: T }
  | { type: 'error'; message: string };
