// An OpenAI-compatible gateway can put its tool protocol in ordinary text,
// especially on the closing turn where no more tools are available.
export const toolMarkup = /<\s*\/?\s*(?:tool[_-]?calls?|function(?:_call)?|parameter|[|]tool_call)[\s=>|]/i;

export function answerStream(emit: (text: string) => void) {
  let pending = '',
    blocked = false;
  return {
    push(text: string) {
      if (blocked) return;
      const value = pending + text;
      pending = '';
      if (toolMarkup.test(value)) {
        blocked = true;
        return;
      }
      // Hold incomplete tags across arbitrary SSE frame boundaries.
      const open = value.lastIndexOf('<');
      if (open > value.lastIndexOf('>')) {
        pending = value.slice(open);
        if (open) emit(value.slice(0, open));
      } else emit(value);
    },
    finish() {
      if (!blocked && pending) emit(pending);
      pending = '';
    },
  };
}
