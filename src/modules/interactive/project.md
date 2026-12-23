## Interactive module

Generic ask_user_question flow. Lives in `src/modules/interactive/`.

The container-side MCP tool `ask_user_question` writes a chat-sdk card to outbound.db and polls inbound.db for a `question_response` system message. The host side of this is split:

- **Inline in `src/delivery.ts`:** the `deliverMessage` path intercepts `content.type === 'ask_question'` messages and writes a row to `pending_questions`. Guarded by `hasTable(db, 'pending_questions')`. It first refuses a card whose `questionId` is not its row's own id in the form the tool makes, so a card can never name a pending approval. After the row is written it refuses a card whose id is already stored for another session or message.
- **This module:** registers a `ResponseHandler` that runs when a button-click arrives via the channel adapter's `onAction`. It looks up the `pending_questions` row, ignores a tap from someone whose typed message would not reach the agent, and writes a `question_response` system message into the session's inbound.db, waking nothing. If the runner has marked the answer's id (`qr-<questionId>`) done in `processing_ack`, nothing waits for it: the module stores nothing and closes the card.

The `pending_questions` table is in the core `001-initial.ts` migration — the module doesn't own the schema, just the behavior. Removing the module disables the button-click response path only; cards are still delivered.

`getAskQuestionRender` in `src/db/sessions.ts` resolves card render metadata for `chat-sdk-bridge.ts`. It reads both `pending_questions` and `pending_approvals` and degrades via `hasTable`. Stays in core.
