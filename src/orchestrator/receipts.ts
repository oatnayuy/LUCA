import type { StreamTextTransform, TextStreamPart, ToolSet } from "ai";

type Delta = Extract<TextStreamPart<ToolSet>, { type: "text-delta" }>;
type Action = "dispatch" | "cancel";

// Buffer possible acknowledgements. Chunks can split any word.
const startClaim = /已|成(?=功|$)|派单|排队|入队|提交|取消|\b(?:I|we|task|queued|submitted|cancelled|canceled|scheduled)\b|\b(?:t|ta|tas|w)$/i;
const submittedAlone = /^(?:已经?(?:为你|帮你)?提交(?:成功|了)?|(?:提交|排队)成功|queued|submitted|scheduled)(?:[，。！？,.!\s]|$)/i;
const sent = /(?:已(?:经)?|成功)[^。！？\n，,；;]{0,42}?(?:派单|派发|重派|入队|排队|排入|加入[^。！？]{0,8}队列|提交到后台|提交至后台|提交了?[^。！？]{0,12}任务|交给后台|启动后台|安排了?后台)|(?:任务|调研|工作)(?:已经?|现已)提交|(?:派单|入队|任务提交)成功|\b(?:(?:I|we)(?:'ve| have)?|task (?:has been|was|is)) (?:just |successfully )?(?:queued|submitted|scheduled)\b/i;
const cancelled = /(?:已(?:经)?|成功)[^。！？\n，,；;]{0,16}取消(?:了|掉|原|旧|该|这|任务|[。！,，]|$)|(?:任务|调研)取消成功|\b(?:(?:I|we)(?:'ve| have)?|task (?:has been|was|is)) (?:just |successfully )?cancell?ed\b/i;
// "Stopped" can describe unrelated events in normal chat. Check it only after a rejected task change.
const claimsStopped = /(?:已经?|成功)(?:为你|帮你)?(?:停止|停掉|终止|停下)(?:了|该|这|原|旧|任务|[，。！？,.!?\s]|$)|\b(?:(?:I|we)(?:'ve| have)?|task (?:has been|was|is)) (?:just |successfully )?stopped\b/i;
// A negative verb ends the preceding claim. Check any later affirmative clause independently.
const negatedAction = /(?:没(?:有)?|未|不|无需|无法|勿)(?:能|会|可|再|要)?(?:做|进行|执行|予以|被)?\s*(?:取消|停止|终止|提交|派单|派发|入队|排队)/gu;
// Only mask a negated subject. A later clause still needs its own receipt.
const negativeSubject = /\b(?:no|neither)(?:\s+(?:actual|real|new|existing|other|background|scheduled|pending|running|such)){0,3}\s+$/i;

// After mixed results even a terse collective acknowledgement needs a real count.
const batchClaim = /(?:都|均|全部|全都|两[个项单]?).{0,20}(?:已|成功|提交|派发|派单|入队|排队|受理|安排|交给后台|搞定)|\b(?:both|all)\b.{0,64}\b(?:submitted|queued|scheduled|accepted|dispatched|succeeded|successful|done)\b/i;

export function taskReceipts(onBlocked?: (action: Action) => void): StreamTextTransform<ToolSet> {
  return () => {
    let submitted = false, stopped = false, denied = false;
    let accepted = 0, unconfirmed = 0;
    let summarized = false;
    let held: Delta | undefined;
    // Negation can precede a buffered claim, including in an earlier delta.
    let preceding = "";
    let suppressed = false;
    return new TransformStream({
      transform(part, controller) {
        function release() {
          if (!held) return;
          // A receipt for one call cannot certify the whole batch. Render counts from local
          // outcomes, including exceptions, without guessing whether a failed attempt committed.
          if (accepted && unconfirmed && (batchClaim.test(held.text) || sent.test(held.text) || submittedAlone.test(held.text))) {
            onBlocked?.("dispatch");
            const text = /\p{Script=Han}/u.test(held.text)
              ? `已确认提交 ${accepted} 次，另有 ${unconfirmed} 次未确认。`
              : `Submission confirmed for ${accepted} of ${accepted + unconfirmed} attempts.`;
            if (!summarized) controller.enqueue({ ...held, text });
            summarized = true;
            held = undefined;
            return;
          }
          const text = held.text.replace(/[*_`]/g, "")
            .replace(/\btask\b/gi, (word, offset, line) =>
              negativeSubject.test(preceding + line.slice(0, offset)) ? " " : word)
            .trim()
            .replace(/成功/g, (word, offset, line) =>
              /(?:没(?:有|能)?|未能?|并非|无法|不能|不算)\s*$/u.test(preceding + line.slice(0, offset)) ? "" : word)
            .replace(negatedAction, "，");
          preceding = "";
          const action = !submitted && (sent.test(text) || submittedAlone.test(text)) ? "dispatch" :
            !stopped && (cancelled.test(text) || (denied && claimsStopped.test(text))) ? "cancel" : undefined;
          if (action) {
            onBlocked?.(action);
            const chinese = /\p{Script=Han}/u.test(text);
            const correction = action === "dispatch"
              ? chinese ? "这次没有确认提交成功。" : "I couldn't confirm submission."
              : chinese ? "这次没有确认取消成功。" : "I couldn't confirm cancellation.";
            controller.enqueue({ ...held, text: correction });
            suppressed = true;
          } else {
            controller.enqueue(held);
          }
          held = undefined;
        }

        if (part.type === "text-delta") {
          if (suppressed) return;
          // After a refusal, do not stream half a sentence before we know whether
          // its conclusion contradicts the receipt. Keep normal chat streaming.
          if (denied || unconfirmed) {
            for (const piece of part.text.split(/(?<=[。！？\n.!?])/u)) {
              if (!piece) continue;
              if (held) held.text += piece;
              else held = { ...part, text: piece };
              if (/[。！？\n.!?]$/u.test(piece) || (!unconfirmed && held.text.length >= 128)) release();
              if (suppressed) break;
            }
            return;
          }
          if (!held) {
            const start = part.text.search(startClaim);
            preceding = (preceding + (start < 0 ? part.text : part.text.slice(0, start))).replace(/[*_`]/g, "").slice(-64);
            if (start === -1) return controller.enqueue(part);
            if (start > 0) controller.enqueue({ ...part, text: part.text.slice(0, start) });
            held = { ...part, text: part.text.slice(start) };
          } else {
            held.text += part.text;
          }
          if (/[。！？\n]|[.!?](?:\s|$)/.test(held.text) || held.text.length >= 128) release();
          return;
        }
        if (part.type === "text-end" || part.type === "finish-step" || part.type === "tool-call") release();
        if (part.type === "start-step") {
          suppressed = false;
          summarized = false;
        }
        if (part.type === "text-start") preceding = "";
        if (part.type === "tool-error" && !part.providerExecuted && part.toolName === "dispatch_async_task") unconfirmed++;
        if (part.type === "tool-result" && !part.providerExecuted && !part.preliminary) {
          const receipt = part.output as { status?: string; taskId?: string; replacedTaskId?: string } | undefined;
          if ((part.toolName === "cancel_async_task" || part.toolName === "dispatch_async_task") &&
              receipt?.status === "not_cancellable") denied = true;
          if (part.toolName === "schedule_follow_up" && receipt?.status === "scheduled") submitted = true;
          if (part.toolName === "cancel_follow_up" && receipt?.status === "cancelled") stopped = true;
          if (part.toolName === "dispatch_async_task") {
            if (receipt?.status === "pending" && receipt.taskId) {
              accepted++;
              submitted = true;
              if (receipt.replacedTaskId) stopped = true;
            } else unconfirmed++;
          }
          if (part.toolName === "cancel_async_task" && receipt?.status === "cancelled") stopped = true;
        }
        controller.enqueue(part);
      },
    });
  };
}
