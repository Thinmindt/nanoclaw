/* global document */
// The taps of the plant pages, the board's own and the plant site's. Each button posts one fixed tap; the server
// checks it and stamps the time. On the plant site the script also marks the card a tap belongs to, lists the recent
// taps and offers Undo. It sets names only; the site's stylesheet gives them their look.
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

/** The messages shown. A new one drops the finished ones only, so a tap still sending shows how it ended. */
let messages = [];

function show(next) {
  messages = next;
  tapStatus.textContent = messages.map((message) => message.text).join(' · ');
}

function say(message) {
  show([...messages.filter((other) => other.sending), message]);
  return message;
}

/** The place for the list of recent taps, or null. */
const recent = document.getElementById('recent-taps');

/** Each card with its tap buttons. A card is a button's nearest `li`; the board's own page has none. */
const cards = new Map();
for (const button of document.querySelectorAll('button[data-type]')) {
  button.addEventListener('click', () => press(button));
  const card = button.closest('li');
  if (card) cards.set(card, [...(cards.get(card) ?? []), button]);
}
const showsTaps = cards.size > 0 || recent !== null;

/** The taps this page knows, by `ts`: the server's list, and with `fresh` those recorded since the page loaded. */
const taps = new Map();

/** Taps up to this time are already in the page. NaN when the page does not say, and then no listed tap marks a card. */
const { foldedThrough } = document.body.dataset;
const foldedTime = foldedThrough === '' ? -Infinity : Date.parse(foldedThrough);

/** Whether the page still lacks this tap, so that its card should show it. */
const isWaiting = (tap) => tap.fresh || Date.parse(tap.ts) > foldedTime;

/** A tap in words, by its reading or its type; a done names its job by the id, all the server knows of it. */
const LABELS = {
  water: 'Watered',
  bone_dry: 'Bone dry',
  dry: 'Dry',
  slightly_dry: 'Slightly dry',
  moist: 'Moist',
  wet: 'Still wet',
  feed: 'Fertilized',
  refresh: 'Jars refreshed',
  photos: 'Photos sent',
  done: 'Done',
};
const label = (tap) => LABELS[tap.obs ?? tap.type] + (tap.item ? ` (${tap.item})` : '');
const inWords = (tap) => `${label(tap)}, ${tap.name}`;

/** The day and time in a stamp, as the server's clock had them. */
function dayAndTime(ts) {
  const day = new Date(`${ts.slice(0, 10)}T00:00`);
  return `${day.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}, ${ts.slice(11, 16)}`;
}

/** Whether a button does the job of this tap; a check with another reading does. */
const isFor = ({ dataset }, tap) =>
  dataset.plant === tap.plant && dataset.type === tap.type && dataset.item === tap.item;

function draw() {
  const newestFirst = [...taps.values()].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  const counting = newestFirst.filter((tap) => !tap.undone && isWaiting(tap));
  for (const [card, buttons] of cards) {
    const tap = counting.find((one) => buttons.some((button) => isFor(button, one)));
    markCard(card, buttons, tap);
  }
  if (recent && newestFirst.length > 0) {
    const list = document.createElement('ul');
    list.append(...newestFirst.map(recentLine));
    recent.replaceChildren(list);
  }
}

/** Shows one tap on a card, or none: the card's type, the chosen button, and Undo. */
function markCard(card, buttons, tap) {
  card.querySelector('[data-undo]')?.remove();
  delete card.dataset.tapped;
  for (const button of buttons) button.removeAttribute('aria-pressed');
  if (!tap) return;
  card.dataset.tapped = tap.type;
  const chosen = buttons.find((button) => isFor(button, tap) && button.dataset.obs === tap.obs);
  chosen?.setAttribute('aria-pressed', 'true');
  const row = card.querySelector('.taps');
  if (row) row.append(undoButton(tap));
  else buttons.at(-1).after(undoButton(tap));
}

function recentLine(tap) {
  const line = document.createElement('li');
  line.append(`${tap.name}: ${label(tap)}, ${dayAndTime(tap.ts)} `);
  line.append(tap.undone ? '(undone)' : undoButton(tap));
  return line;
}

function undoButton(tap) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.undo = tap.ts;
  button.setAttribute('aria-label', `Undo: ${inWords(tap)}`);
  button.textContent = 'Undo';
  button.addEventListener('click', () => undo(tap));
  return button;
}

/** Posts a tap or an undo and says how it went. Returns the server's answer and the message, or null if not recorded. */
async function send(body, what) {
  const message = say({ text: `Sending: ${what}`, sending: true });
  let answer = null;
  try {
    const reply = await fetch('/plants/tap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const sent = await reply.json();
    if (reply.ok) answer = sent;
    else message.text = `Not recorded: ${what} (${sent.error})`;
  } catch {
    // The line may be in the inbox and only the answer lost; a second tap would log the care twice.
    const next = showsTaps ? 'reload the page to see' : 'check before tapping again';
    message.text = `No answer: ${what} may have been recorded; ${next}`;
  }
  message.sending = false;
  show(messages);
  return answer && { answer, message };
}

async function press(button) {
  const { plant, type, obs, item } = button.dataset;
  if (button.getAttribute('aria-pressed') === 'true') {
    const { undo: ts } = button.closest('li').querySelector('[data-undo]').dataset;
    say({
      text: `Already recorded: ${inWords(taps.get(ts))}, ${dayAndTime(ts)}. Undo takes it back; to log a new one, reload the page`,
    });
    return;
  }
  const heading = button.closest('article')?.querySelector('h3')?.textContent;
  const sent = await send({ plant, type, obs, item }, `${button.textContent}, ${heading ?? plant}`);
  if (!sent) return;
  const { answer, message } = sent;
  taps.set(answer.ts, { ...answer, plant, type, obs, item, fresh: true });
  draw();
  message.text = `Recorded: ${button.textContent}, ${answer.name}, ${answer.ts.slice(11, 16)}`;
  show(messages);
  setTimeout(() => show(messages.filter((other) => other !== message)), 5000);
}

async function undo(tap) {
  const sent = await send({ plant: tap.plant, type: 'undo', of: tap.ts }, `Undo: ${inWords(tap)}`);
  if (!sent) return;
  taps.set(tap.ts, { ...tap, undone: sent.answer.ts });
  draw();
  let next = 'The card comes back the next time the page is updated';
  if (isWaiting(tap)) next = 'A reload may show it done until the page is next updated';
  else if (Number.isNaN(foldedTime)) next = 'The page catches up the next time it is updated';
  sent.message.text = `Undone: ${inWords(tap)}. ${next}`;
  show(messages);
}

async function loadTaps() {
  try {
    const reply = await fetch('/plants/taps');
    // Merged, not replaced: a tap or an undo made here while the list was on its way stays.
    for (const tap of await reply.json()) taps.set(tap.ts, { ...tap, ...taps.get(tap.ts) });
  } catch {
    show([...messages, { text: "Recent taps couldn't be loaded" }]);
    return;
  }
  draw();
}

if (showsTaps) void loadTaps();
