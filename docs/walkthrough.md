# A background review over HTTP

A user asks LUCA to review a release schedule, keeps chatting, and leaves before the review is ready. The client needs to recover two different things.

| What the client needs | What to save | How to recover it |
| --- | --- | --- |
| The rest of a chat response | The generation ID and last processed SSE event ID | Resume `GET /chat/stream` within the 24-hour replay window. |
| The result of a background task | The task ID if already known | Fetch `GET /inbox` and acknowledge the result after display. |

The examples below come from a local run of the [gateway fixture](../src/tests/gatewayFixture.ts) with PostgreSQL, Redis, BullMQ, and the [worker](../src/workers/runner.ts). The model used scripted responses, and the memory provider returned no records. The worker started after the second chat turn so the pending state was observable. JSON has been formatted for readability.

For a local simulation, run the [offline demo](../README.md#offline-demo). To send the requests below to a running service, complete the [quick start](../README.md#quick-start) and use the same `LUCA_TOKEN` throughout. Live requests can incur charges. The model's words, tool choices, IDs, and timing will vary. If you already sent the first request in the quick start, use its response and proceed to step 2.

## 1. Submit a schedule

```sh
curl -N http://127.0.0.1:3000/chat/stream \
  -H "Authorization: Bearer $LUCA_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"scope":{"scopeType":"main"},"text":"Review this schedule in the background. Identify the scheduling conflict, count the lines, and return a JSON object with finding and lines.\n09:00  Publish the release\n10:00  Approve the release"}'
```

The first event identifies the conversation and the generation. The `delta` contains the assistant's reply.

```text
event: ready
data: {"generationId":"1069c114-2f0b-4e5f-bf43-3c0e67d46fc0","sessionId":"3b85a193-54e3-4813-9d26-deee76aa56bb"}

event: delta
data: {"text":"I've queued the review."}
id: 1797679356635-0

event: done
data: {"generationId":"1069c114-2f0b-4e5f-bf43-3c0e67d46fc0","status":"done"}
id: 1797679356645-0
```

Here `done` ends the chat response. At this point `GET /tasks` still returned `pending` for the review.

## 2. Resume a response

Suppose the client processed the first `delta` and missed `done`. Set `GENERATION_ID` to the value from `ready` and `LAST_EVENT_ID` to the ID of that `delta`. Reconnect with a GET request. Repeating the POST could dispatch another review.

```sh
curl -N "http://127.0.0.1:3000/chat/stream?generationId=$GENERATION_ID" \
  -H "Authorization: Bearer $LUCA_TOKEN" \
  -H "Last-Event-ID: $LAST_EVENT_ID"
```

The gateway repeated `ready` and delivered only the event after the cursor.

```text
event: ready
data: {"generationId":"1069c114-2f0b-4e5f-bf43-3c0e67d46fc0","sessionId":"3b85a193-54e3-4813-9d26-deee76aa56bb"}

event: done
data: {"generationId":"1069c114-2f0b-4e5f-bf43-3c0e67d46fc0","status":"done"}
id: 1797679356645-0
```

## 3. Continue the conversation

```sh
curl -N http://127.0.0.1:3000/chat/stream \
  -H "Authorization: Bearer $LUCA_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"scope":{"scopeType":"main"},"text":"Can we keep talking?"}'
```

The second turn used the same `sessionId` and a new `generationId`. The client received “Yes, we can keep talking while the review runs.” in two text fragments. Both chat streams were closed when the worker finished the review.

## 4. Retrieve the review on return

```sh
curl -fsS http://127.0.0.1:3000/inbox \
  -H "Authorization: Bearer $LUCA_TOKEN"
```

```json
{
  "events": [
    {
      "id": "13ffa05c-ca53-444e-ae52-e37f43d0349c",
      "sourceSessionId": "3b85a193-54e3-4813-9d26-deee76aa56bb",
      "title": "Release schedule",
      "taskType": "run_skill",
      "status": "completed",
      "resultSummary": "{\"finding\":\"Publication precedes approval by one hour.\",\"lines\":2}",
      "updatedAt": "2026-12-19T11:22:36.821Z"
    }
  ],
  "messages": []
}
```

The event ID here is the task ID. Use `sourceSessionId` to display the result in the correct conversation. The `resultSummary` field is a string. This task requested a JSON deliverable, so the client can parse it to read `finding` and `lines`. Other tasks can return plain text.

## 5. Acknowledge the displayed result

Set `TASK_ID` to the `id` of the displayed task event. If the same event arrived over `GET /events`, use the ID to avoid displaying it twice.

```sh
curl -fsS http://127.0.0.1:3000/inbox/ack \
  -H "Authorization: Bearer $LUCA_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"taskIds\":[\"$TASK_ID\"]}"
```

```json
{"acknowledged":["13ffa05c-ca53-444e-ae52-e37f43d0349c"]}
```

A second `GET /inbox` returned `{"events":[],"messages":[]}`. Acknowledgment is idempotent. The [task delivery guide](runtime.md#task-delivery) explains retries, worker leases, and how to acknowledge proactive messages.
