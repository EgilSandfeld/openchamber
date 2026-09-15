# OpenChamber Control Service

## Purpose

This module owns the typed control contract shared by the OpenChamber CLI and
the managed OpenCode `openchamber` tool. Both adapters delegate to
`createOpenChamberControlService()`; neither adapter may call or spawn the
other.

## Boundaries

- `service.js` validates and executes the fixed project, model, session, and
  scheduled-task action allowlist. `actions.js` marks CLI-only actions with
  `agentExposed: false` (currently `schedule.status`); the agent tool consumes
  the filtered `OPENCHAMBER_AGENT_TOOL_*` exports. `schedule.toggle` requires
  the `disabled` boolean and replaces separate enable/disable actions;
  `schedule.list` also returns scheduler status as `scheduler`.
- `routes.js` is the authenticated CLI HTTP adapter. It forwards one action,
  preserves service status and partial-result details, and propagates request
  cancellation.
- `../agent-tool/runtime.js` is the managed-tool adapter. It wraps service
  results in the versioned native-tool envelope and uses a separate ephemeral
  loopback credential.
- `../openchamber-sessions/routes.js` and `../scheduled-tasks/service.js` own
  their domain operations and are composed into this service.

## Invariants

- Session status and messages come from official directory-scoped OpenCode
  APIs. Message output includes only ordered `text` parts.
- Wait never treats an initial idle response as completion after dispatch. It
  requires observed activity or a newly completed assistant message.
- Timeout and cancellation are failures, never authoritative idle results.
- Validation that protects side effects runs before session creation or
  dispatch. An explicitly requested model, agent, or variant is checked against
  the directory's own OpenCode agent and provider lists before any session,
  worktree, or goal is created, because `prompt_async` accepts an unusable
  selection and then fails only on the event stream. A failed or empty lookup
  never turns a valid selection into a rejection.
- `promptDispatched` reports an observed dispatch, never an accepted request.
  After `prompt_async` the service confirms a new user message reached the
  session; when it does not, the result reports `promptDispatched: false` with
  `promptError` instead of claiming success.
- Send and fork dispatches without an explicit model/agent/variant reuse the
  target session's last user-message selection before falling back to the
  configured defaults; only session creation resolves defaults directly.
- Default agents resolve from the owning project before global settings and
  OpenCode defaults. Directory-based requests identify the project before
  creating a worktree; existing linked worktrees resolve through Git's primary
  worktree root. Send/fork fallback uses that same owner. Configured model IDs
  and effort preferences survive missing catalog entries rather than silently
  dispatching with a different model.
- Usage errors name the missing or conflicting input so CLI and agent-tool
  callers can correct an invalid request without an upfront usage manual.
- Explicit `projectId` or `directory` scope takes precedence over the managed
  tool's current-session directory fallback; the fallback never creates a
  conflicting second scope.
- One failed directory status lookup produces `unknown` for only that
  directory and does not erase other session results.
- Destructive session/worktree deletion and project-path registration are not
  part of the action contract.
- `browser.capture` writes its image on the server, into
  `.openchamber/screenshots/` under the scoped project directory, and returns
  the project-relative path rather than the image bytes. The client that took
  the picture may be on a different machine than the repository, and a path is
  what an answer, a commit, or a review can use; base64 in a tool result cannot
  be any of those. The agent's label is reduced to a filename fragment, never
  used as a path. The result also states how to present the image, because chat
  renders the image paths written in a finished answer below that message —
  saving the file is not what shows it to anyone.

## Keyed slash-command handoffs

`POST /api/openchamber/sessions` retains the version-2 request fingerprint.
The `x-openchamber-handoff-from-session-id` header is one `ses_` ID,
at most 128 ASCII characters. Duplicate or malformed headers fail. It is not
a body field and does not alter the fingerprint. When supplied, it is captured
in the first durable claim and session-create metadata. Every retry must supply
the same lineage, including concurrent and previously successful requests.
Historical missing lineage remains missing; a normal retry cannot adopt it.
Fresh `notion-loop:v1:` keys require the sender before any claim, lock or receiver
creation. Other keys retain optional-header compatibility. Existing legacy
claims are read without backfilling lineage.

Keyed slash commands require successful, unique command discovery. They never
fall back to sending the slash text as a prompt. The claim reserves `messageID`,
resolved selection, and `dispatching` before the one native `session.command`
invocation. The command promise continues after the HTTP response. Only the
exact user message ID in the exact receiver, with matching model, agent and
variant in native `info.model.variant`, plus a non-empty recorded command text
part with matching message/session IDs, proves acceptance. Synthetic, ignored,
empty, unrelated and non-text parts do not count. Message metadata alone is not
acceptance because OpenCode saves it before the command parts. Observation has a five-second deadline, including
hung SDK reads. SDK error objects, rejections, unrelated reminders, and failed
reads are not acceptance.

Success includes `sessionId`, canonical `directory` and `requestedDirectory`,
`model`, `agent`, `variant`, `messageID`, `handoffFromSessionId`, and `lineageSource`.
The sender comes from the immutable durable claim or reserved recovery binding.
For a validated Windows request differing only in path casing/separators from
the internal resolved directory, the response preserves the normalized wire
path's casing in both directory fields. Internal dispatch, claim directory and
fingerprint calculation still use the resolved directory.
`promptDispatched` means recorded acceptance, not completion of the agent turn.
A later turn error does not undo recorded acceptance. Timeout returns HTTP 409,
`partialAction: dispatch-unknown`, and the receiver ID. Identical retries only
reconcile the reserved message. They never resend, even if a crash occurred
between reservation and invocation. Claim records contain no raw title or prompt.

Before returning an old result, normal create verifies global key uniqueness,
directory, fingerprint, lineage and archive state. Archived receivers return a
conflict. Normal create never restores them or reports cached startup success.
Unkeyed commands and ordinary non-command prompts retain their existing behavior.

## Explicit handoff recovery

`POST /api/openchamber/sessions/recover` is the authenticated HTTP operation.
It does not extend the managed-tool action allowlist or use `/send` as a bypass.
Send the original sender header and this body:

```json
{
  "original": { "directory": "<original directory>", "idempotencyKey": "<original key>", "prompt": "<original slash command>", "title": "<original title>", "model": "<original provider/model>", "agent": "<original agent>", "variant": "<original variant>" },
  "recovery": {
    "sessionId": "<original receiver>",
    "requestFingerprint": "<original fingerprint>",
    "transcriptCheckpoint": "<sha256 of JSON.stringify of the complete SDK session.messages data array>",
    "admission": {
      "admitted": true,
      "fromSessionID": "<original sender>",
      "receiverSessionID": "<original receiver>",
      "receiptRefs": ["<real parent admission receipt reference>"]
    }
  }
}
```

Preserve omitted original fields as omitted. The original payload must reproduce
the original fingerprint exactly, including Unicode. Do not alter an infinity
symbol or normalize a title to force a match. Receipts are supplied attestations,
not evidence invented or independently certified by this service.

Recovery requires the existing claim, exactly one matching receiver, matching
directory/fingerprint, an archived receiver, an unchanged full transcript and
authoritative idle status. OpenCode 1.18.29 omits idle entries from its complete
directory status map. Only successful map reads establish that absence; missing
or failed responses are unknown. Busy or changed preflight state causes no
upstream mutation.

For a legacy claim with missing lineage, also supply
`recovery.lineageMigration: { "fromSessionID": "<original sender>",
"originalSenderEvidenceRef": "<real original sender evidence reference>" }`.
The claim records this audit separately, without backfilling historical metadata.
Its response uses `lineageSource: explicit-migration` rather than `captured`.

Under the original key lock, recovery durably reserves one attempt and a new
message ID before any mutation. It restores the same receiver using native
`session.update` with `time.archived: 0`, requires native readback, rechecks idle
and transcript, then invokes the same native command and selection. A persisted
original selection takes precedence over changed defaults. Only the new exact
message can prove recovery acceptance. Retries use the same immutable attestation
and checkpoint and perform observation only. A reservation consumes the attempt
even if the process crashes before restore or command dispatch. Uncertain
outcomes remain conflicts; do not delete claims or send a replacement prompt.

The key lock coordinates this service, not external writers. OpenCode exposes
no atomic idle/checkpoint-and-command transaction. The parent must quiesce
reminders and other writers before live recovery. A race after restore may leave
the receiver restored with an unknown outcome; the consumed attempt prevents
automatic replay. This repair has targeted mock tests, not live session proof.

Unarchive also has a five-second wait deadline. It does not abort the native
update: on timeout recovery returns `recovery-unknown`, releases the key lock,
and leaves the attempt consumed. No command is sent after that timeout, and an
identical retry cannot issue another update or command even if the original
update is still pending.
