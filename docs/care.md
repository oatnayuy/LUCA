# Optional personal check-ins

Apply migration 0006 (bun run db:migrate) before upgrading the API and worker together.
Use the same PROACTIVE_CONFIG on both. Previously configured discovery modes keep their own policies.
To select Main care instead, for example:

```json
{"timeZone":"Asia/Shanghai","discovery":{"mode":"care","policy":"Follow up on personally meaningful events and brief feelings only.","scopes":["main"],"window":{"start":"09:00","end":"20:00","preferred":"10:00"}}}
```

The authenticated account must opt in separately. GET /care reports deployment availability and personal consent.
POST /care with {"enabled":true} opts in to future Main turns. POST /care with {"enabled":false}
clears queued care turns, preferences and candidate details, including during inference. It does not erase
chat history, delivery receipts, ordinary memory or explicit reminders. A request to stop in Main is
interpreted by the discovery model after batching. Use the API for immediate, deterministic revocation.

The worker waits for the existing memory queue to screen Main input.
For opted-in Main turns missing a decision after five seconds, the gateway retries normal
ingestion from the existing discovery reference. The message ID deduplicates queue writes.
Recovery uses the user message only, without assistant context or page requests.
Explicit memory tasks retain their own recovery path. A decision is final for that reference.
If still unresolved after an hour, discovery discards the prefix through that gap without
model input, retires affected check-ins and considers later turns in a separate batch.
Revoking consent removes outstanding references. A restricted or deferred
turn suppresses that batch and retires open care checks conservatively, leaving explicit reminders alone.
A restricted live turn can still switch care off or pause an already approved topic through
a control-only decision. It cannot supply a new topic or quote. No pause can be saved for an
unidentifiable topic without earlier permission. Custom memory providers must wire screenCare or no candidates will run. The worker uses only
queued Main user statements for new proposals. It checks verbatim spans, drops the
queue references after classification, and never searches old chat for new care. A batch containing a
no-retention request cannot create or move a candidate. A scoped stop may retain a short topic and a
cutoff to suppress new checks. An event needs an estimated finish within 30 days. Review begins at least
one hour after the finish, or 12 hours after an undated short-term feeling. Both expire after 36 hours
from finish or statement. Quiet windows and busy chats only delay. At most one per local day and at
least 24 hours apart. Optional discovered.review rechecks the dated Main evidence. Retrieved shared facts
can veto a check but never enter composition. Model interpretation, time estimates and retrieval are
fallible. A missing turn blocks delivery. A failed lookup cannot authorize sending.

Check-ins close after one message. Clients can receive source=discovered in the originating chat stream
or request GET /inbox?sessionId=<Main session UUID> and acknowledge the message normally. Account-wide
events and unfiltered inbox queries omit care. No device push is implied. Existing reminders retain
source=user and independent scheduling. Receipt acknowledgment does not count as a chat response.
