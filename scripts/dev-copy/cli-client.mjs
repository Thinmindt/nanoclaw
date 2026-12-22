/**
 * The dev-copy check's terminal: one connection to the host's CLI channel socket
 * (src/channels/cli.ts), held for the whole run, since the channel delivers only to the
 * connected client. Each line appended to <outbox> is sent as a message; each text the
 * host delivers is appended to <inbox>.
 *
 *   node cli-client.mjs <socket> <outbox> <inbox>
 */
import fs from 'node:fs';
import net from 'node:net';

const [socketPath, outbox, inbox] = process.argv.slice(2);
const socket = net.connect(socketPath);
let sent = 0;
let buffer = '';

socket.on('connect', () => {
  setInterval(() => {
    const lines = fs.readFileSync(outbox, 'utf8').split('\n').filter(Boolean);
    for (const text of lines.slice(sent)) socket.write(JSON.stringify({ text }) + '\n');
    sent = lines.length;
  }, 500);
});

socket.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let end;
  while ((end = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    if (line.trim()) fs.appendFileSync(inbox, JSON.parse(line).text + '\n');
  }
});

socket.on('error', (err) => {
  console.error(`cli-client: ${err.message}`);
  process.exit(2);
});
socket.on('close', () => process.exit(1));
