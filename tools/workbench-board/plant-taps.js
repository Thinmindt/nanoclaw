/* global document */
// The plant page's taps. Each button posts one fixed tap; the server checks it and stamps the time.
const tapStatus = document.getElementById('tap-status');

for (const button of document.querySelectorAll('button[data-type]')) {
  button.addEventListener('click', async () => {
    const { plant, type, obs } = button.dataset;
    const what = `${button.textContent}, ${button.closest('article')?.querySelector('h3')?.textContent ?? 'house'}`;
    tapStatus.textContent = `Sending: ${what}`;
    try {
      const reply = await fetch('/plants/tap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Under the page's no-referrer policy the Fetch spec sends `Origin: null` on a same-origin POST
        // (Chromium sends the origin anyway). same-origin keeps the page's Origin, which the server requires.
        referrerPolicy: 'same-origin',
        body: JSON.stringify({ plant, type, obs }),
      });
      const answer = await reply.json();
      tapStatus.textContent = reply.ok
        ? `Recorded: ${what}, ${answer.ts.slice(11, 16)}`
        : `Not recorded: ${what} (${answer.error})`;
    } catch {
      // The line may be in the inbox and only the answer lost; a second tap would log the care twice.
      tapStatus.textContent = `No answer: ${what} may have been recorded; check before tapping again`;
    }
  });
}
