export interface Guardrails {
  input(text: string): boolean | Promise<boolean>;
  output(delta: string, emitted: string): boolean | Promise<boolean>;
}

export const guardrails: Guardrails = {
  input: (text) => !text.includes("\0"),
  output: (delta) => !delta.includes("\0"),
};
