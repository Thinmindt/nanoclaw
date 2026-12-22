/**
 * The dev-copy check's stand-in for the model: an Anthropic Messages endpoint on this
 * machine that answers by fixed rules, so a test agent's turn is predictable. It records
 * the credential header of every request, so the driver can check that the key the
 * gateway holds is the one that arrived.
 *
 *   node stub-model.mjs <port> <request-log>
 *
 * Each rule reads the newest user turn. A message to a test agent arrives as
 * `<message from="NAME" ...>TEXT</message>`; the agent answers with `<message to="NAME">`
 * blocks, and in a task run, where final output is not delivered, with a send_message call.
 */
import fs from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const say = (to, text) => ({ text: `<message to="${to}">${text}</message>` });

/** The reply to one request: `{ text }` ends the turn, `{ tool }` calls a tool. */
export function decide(body) {
  const turn = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user');
  const blocks = typeof turn?.content === 'string' ? [{ type: 'text', text: turn.content }] : (turn?.content ?? []);
  if (blocks.some((b) => b.type === 'tool_result')) return { text: '<internal>sent</internal>' };
  const user = blocks.map((b) => b.text ?? '').join('\n');
  // The newest inbound message; instructions around it may quote `from="name"` too.
  const [, from, text = ''] = [...user.matchAll(/<message [^>]*from="([^"]+)"[^>]*>([^<]*)<\/message>/g)].at(-1) ?? [];
  let m;
  if ((m = text.match(/^dev-copy answer (\w+) reply=([\w.-]+)$/))) return say(m[2], `dev-copy relayed ${m[1]}`);
  if ((m = text.match(/^dev-copy question (\w+) reply=([\w.-]+)$/))) return say(from, `dev-copy answer ${m[1]} reply=${m[2]}`);
  if ((m = text.match(/^dev-copy ask ([\w.-]+) (\w+)$/))) return say(m[1], `dev-copy question ${m[2]} reply=${from}`);
  if ((m = text.match(/^dev-copy ping (\w+)$/))) return say(from, `dev-copy pong ${m[1]}`);
  if ((m = user.match(/dev-copy task (\w+) to=([\w.-]+)/))) {
    return { tool: { name: 'mcp__nanoclaw__send_message', input: { to: m[2], text: `dev-copy task fired ${m[1]}` } } };
  }
  return { text: '<internal>no rule matched</internal>' };
}

/** A streamed Messages response carrying one text or tool_use block. */
export function sse(reply) {
  const block = reply.tool
    ? { type: 'tool_use', id: 'toolu_stub', name: reply.tool.name, input: {} }
    : { type: 'text', text: '' };
  const delta = reply.tool
    ? { type: 'input_json_delta', partial_json: JSON.stringify(reply.tool.input) }
    : { type: 'text_delta', text: reply.text };
  const message = {
    id: 'msg_stub',
    type: 'message',
    role: 'assistant',
    model: 'claude-stub',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const events = [
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: reply.tool ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ];
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [port, requestLog] = process.argv.slice(2);
  http
    .createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        const record = { path: req.url, authorization: req.headers.authorization };
        if (req.method !== 'POST' || new URL(req.url, 'http://stub').pathname !== '/v1/messages') {
          fs.appendFileSync(requestLog, JSON.stringify(record) + '\n');
          res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
          return;
        }
        const body = JSON.parse(raw);
        const reply = decide(body);
        const asked = JSON.stringify(body.messages?.at(-1)?.content).slice(-400);
        fs.appendFileSync(requestLog, JSON.stringify({ ...record, asked, reply }) + '\n');
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse(reply));
      });
    })
    .listen(Number(port), '0.0.0.0');
}
