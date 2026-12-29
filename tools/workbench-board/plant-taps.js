/* global document */
// The taps of the plant pages, the board's own and the plant site's. Each button posts one fixed tap; the server
// checks it and stamps the time.
const tapStatus = document.getElementById('tap-status') ?? addStatus();

/** For a page with no `#tap-status`: a line that stays at the bottom of the screen. */
function addStatus() {
  const line = document.createElement('p');
  line.role = 'status';
  // Set one by one: the plant site's policy refuses a style attribute.
  line.style.position = 'fixed';
  line.style.insetInline = '0';
  line.style.bottom = '0';
  line.style.margin = '0';
  line.style.background = 'Canvas';
  line.style.color = 'CanvasText';
  document.body.append(line);
  return line;
}

/** The taps shown. A new tap drops the finished ones only, so one still sending shows how it ended. */
let taps = [];

function show(next) {
  taps = next;
  tapStatus.textContent = taps.map((tap) => tap.text).join(' · ');
}

for (const button of document.querySelectorAll('button[data-type]')) {
  button.addEventListener('click', async () => {
    const { plant, type, obs } = button.dataset;
    const what = `${button.textContent}, ${button.closest('article')?.querySelector('h3')?.textContent ?? plant}`;
    const tap = { text: `Sending: ${what}`, sending: true };
    show([...taps.filter((other) => other.sending), tap]);
    try {
      const reply = await fetch('/plants/tap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plant, type, obs }),
      });
      const answer = await reply.json();
      tap.text = reply.ok ? `Recorded: ${what}, ${answer.ts.slice(11, 16)}` : `Not recorded: ${what} (${answer.error})`;
      if (reply.ok) setTimeout(() => show(taps.filter((other) => other !== tap)), 5000);
    } catch {
      // The line may be in the inbox and only the answer lost; a second tap would log the care twice.
      tap.text = `No answer: ${what} may have been recorded; check before tapping again`;
    }
    tap.sending = false;
    show(taps);
  });
}
