import { observeUsage } from "./model-usage";

// Loaded only in children of the unified live evaluation.
observeUsage(process.env.AGENT_EVAL_OUTPUT!, process.env.AGENT_EVAL_SUITE!);
