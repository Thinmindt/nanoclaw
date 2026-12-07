/**
 * Calendar event tool. The property that matters most: no input can produce a
 * request that adds a guest. The planner refuses guest-like fields outright,
 * the body it builds has no attendees key, and the gateway call always sends
 * sendUpdates=none.
 */
import { describe, expect, it } from 'vitest';

import {
  CREATED_BY,
  MAX_DESCRIPTION,
  calendarRequestArgs,
  createCalendarEvent,
  planCalendarEvent,
  readCalendarToolConfig,
  type CalendarToolConfig,
} from './calendar-tool.js';

const NOW = new Date('2026-10-17T12:00:00Z');
const TZ = 'America/Los_Angeles';

function plan(input: Record<string, unknown>) {
  return planCalendarEvent(input, NOW, TZ);
}

describe('planCalendarEvent', () => {
  it('builds a timed event from local wall-clock times', () => {
    const p = plan({
      title: 'Vet appointment',
      start: '2026-10-20T15:00',
      end: '2026-10-20T15:30',
      location: 'Clinic',
    });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.body.start).toEqual({ dateTime: '2026-10-20T15:00:00', timeZone: TZ });
    expect(p.body.end).toEqual({ dateTime: '2026-10-20T15:30:00', timeZone: TZ });
    expect(p.body.location).toBe('Clinic');
    expect(p.body.extendedProperties.private.createdBy).toBe(CREATED_BY);
  });

  it('defaults a timed event to one hour', () => {
    const p = plan({ title: 'Call', start: '2026-10-20T15:00-07:00' });
    expect(p.ok && p.body.end).toEqual({ dateTime: '2026-10-20T23:00:00.000Z', timeZone: TZ });
  });

  it('regression: an all-day --end is the last day, inclusive (Google gets the day after)', () => {
    const p = plan({ title: 'Trip', start: '2026-11-01', end: '2026-11-03', 'all-day': true });
    expect(p.ok && p.body).toMatchObject({ start: { date: '2026-11-01' }, end: { date: '2026-11-04' } });
    const single = plan({ title: 'Holiday', start: '2026-11-26', 'all-day': 'true' });
    expect(single.ok && single.body).toMatchObject({ start: { date: '2026-11-26' }, end: { date: '2026-11-27' } });
    const sameDay = plan({ title: 'Holiday', start: '2026-11-26', end: '2026-11-26', 'all-day': true });
    expect(sameDay.ok && sameDay.body).toMatchObject({ end: { date: '2026-11-27' } });
  });

  it('carries an all-day event across a month and year end', () => {
    const p = plan({ title: 'Break', start: '2026-12-30', end: '2027-01-01', 'all-day': true });
    expect(p.ok && p.body).toMatchObject({ start: { date: '2026-12-30' }, end: { date: '2027-01-02' } });
  });

  it('refuses an all-day --end before --start', () => {
    expect(plan({ title: 'x', start: '2026-11-03', end: '2026-11-01', 'all-day': true })).toEqual({
      ok: false,
      error: '--end must not be before --start',
    });
  });

  it('keeps local wall-clock times across daylight-saving changes', () => {
    // 2026-11-01 01:30 happens twice in Los Angeles; 2027-03-14 02:30 never happens. The body passes the
    // wall-clock time and zone through unchanged and Google resolves it, so the planner must not reject or
    // shift either one.
    for (const start of ['2026-11-01T01:30', '2027-03-14T02:30']) {
      const p = plan({ title: 'x', start });
      expect(p.ok).toBe(true);
      if (!p.ok) return;
      expect(p.body.start).toEqual({ dateTime: `${start}:00`, timeZone: TZ });
    }
  });

  it('accepts the flag spelling CLI dispatch produces (all_day)', () => {
    const p = plan({ title: 'Trip', start: '2026-11-01', end: '2026-11-03', all_day: true });
    expect(p.ok && p.body.end).toEqual({ date: '2026-11-04' });
  });

  it('refuses a __proto__ key instead of letting it shape the input', () => {
    const p = plan(JSON.parse('{"title":"x","start":"2026-10-20T09:00","__proto__":{"attendees":"a@b.c"}}'));
    expect(p).toEqual({ ok: false, error: expect.stringMatching(/unknown field/) });
  });

  it('turns reminders into popup overrides', () => {
    const p = plan({ title: 'x', start: '2026-10-20T09:00', reminders: '60, 1440' });
    expect(p.ok && p.body.reminders).toEqual({
      useDefault: false,
      overrides: [
        { method: 'popup', minutes: 60 },
        { method: 'popup', minutes: 1440 },
      ],
    });
  });

  it('refuses guest-like fields with a clear reason', () => {
    for (const key of ['attendees', 'guests', 'invite', 'attendee']) {
      const p = plan({ title: 'x', start: '2026-10-20T09:00', [key]: 'someone@example.com' });
      expect(p).toEqual({ ok: false, error: expect.stringMatching(/cannot add guests/) });
    }
  });

  it('refuses any other unknown field', () => {
    const p = plan({ title: 'x', start: '2026-10-20T09:00', conferenceData: '{}' });
    expect(p).toEqual({ ok: false, error: expect.stringMatching(/unknown field --conferenceData/) });
  });

  it('never puts attendees or conference data in the body', () => {
    const p = plan({ title: 'x', start: '2026-10-20T09:00', description: 'attendees: a@b.c' });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(Object.keys(p.body)).not.toContain('attendees');
    expect(Object.keys(p.body)).not.toContain('conferenceData');
    expect(p.body.guestsCanInviteOthers).toBe(false);
  });

  it('requires a title and a start', () => {
    expect(plan({ start: '2026-10-20T09:00' })).toEqual({ ok: false, error: '--title is required' });
    expect(plan({ title: '   ', start: '2026-10-20T09:00' })).toEqual({ ok: false, error: '--title is required' });
    expect(plan({ title: 'x' })).toEqual({ ok: false, error: '--start is required' });
  });

  it('rejects malformed and impossible times', () => {
    expect(plan({ title: 'x', start: 'tomorrow 3pm' }).ok).toBe(false);
    expect(plan({ title: 'x', start: '2026-02-30', 'all-day': true }).ok).toBe(false);
    expect(plan({ title: 'x', start: '2026-10-20T10:00', end: '2026-10-20T09:00' })).toEqual({
      ok: false,
      error: '--end must be after --start',
    });
  });

  it('bounds duration, the past, and how far ahead', () => {
    expect(plan({ title: 'x', start: '2026-11-01', end: '2026-11-14', 'all-day': true }).ok).toBe(true);
    expect(plan({ title: 'x', start: '2026-11-01', end: '2026-11-15', 'all-day': true }).ok).toBe(false);
    expect(plan({ title: 'x', start: '2026-10-10T09:00' })).toEqual({ ok: false, error: '--start is in the past' });
    expect(plan({ title: 'x', start: '2027-12-01T09:00' }).ok).toBe(false);
  });

  it('caps text lengths', () => {
    expect(plan({ title: 'x'.repeat(201), start: '2026-10-20T09:00' }).ok).toBe(false);
    expect(plan({ title: 'x', start: '2026-10-20T09:00', description: 'd'.repeat(MAX_DESCRIPTION + 1) }).ok).toBe(
      false,
    );
  });

  it('caps reminders', () => {
    expect(plan({ title: 'x', start: '2026-10-20T09:00', reminders: '1,2,3,4,5,6' }).ok).toBe(false);
    expect(plan({ title: 'x', start: '2026-10-20T09:00', reminders: '-5' }).ok).toBe(false);
  });
});

describe('planCalendarEvent --recurrence', () => {
  it('adds the rule to the body and changes nothing else', () => {
    // 2026-12-09 is a Wednesday.
    const input = { title: 'Game night', start: '2026-12-09T19:00' };
    const single = {
      summary: 'Game night',
      start: { dateTime: '2026-12-09T19:00:00', timeZone: TZ },
      end: { dateTime: '2026-12-10T04:00:00.000Z', timeZone: TZ },
      guestsCanInviteOthers: false,
      guestsCanSeeOtherGuests: false,
      extendedProperties: { private: { createdBy: CREATED_BY } },
    };
    expect(plan(input)).toEqual({ ok: true, body: single });
    expect(plan({ ...input, recurrence: 'FREQ=WEEKLY;BYDAY=WE;COUNT=8' })).toEqual({
      ok: true,
      body: { ...single, recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=8'] },
    });
  });

  it.each([
    ['DAILY, COUNT at its cap', { start: '2026-12-09T19:00', recurrence: 'FREQ=DAILY;INTERVAL=2;COUNT=183' }],
    ['WEEKLY on two days', { start: '2026-12-09T19:00', recurrence: 'FREQ=WEEKLY;INTERVAL=12;BYDAY=WE,FR;COUNT=4' }],
    [
      'MONTHLY by day of month',
      { start: '2026-12-09T19:00', recurrence: 'FREQ=MONTHLY;BYMONTHDAY=9;UNTIL=20271209T000000Z' },
    ],
    // An all-day start's weekday is its date's, whatever the time zone (midnight UTC is Tuesday in Los Angeles).
    ['all-day WEEKLY on BYDAY', { start: '2026-12-09', all_day: true, recurrence: 'FREQ=WEEKLY;BYDAY=WE;COUNT=8' }],
    ['YEARLY, UNTIL at the horizon', { start: '2026-12-09', all_day: true, recurrence: 'FREQ=YEARLY;UNTIL=20271210' }],
    // A one-day all-day event lasts exactly 24 hours, the most a DAILY rule allows.
    ['DAILY on a one-day all-day event', { start: '2026-12-09', all_day: true, recurrence: 'FREQ=DAILY;COUNT=7' }],
  ])('accepts %s', (_name, input) => {
    expect(plan({ title: 'x', ...input }).ok).toBe(true);
  });

  it.each([
    ['no COUNT or UNTIL', 'FREQ=WEEKLY', /exactly one of COUNT or UNTIL/],
    ['both COUNT and UNTIL', 'FREQ=WEEKLY;COUNT=2;UNTIL=20270101T000000Z', /exactly one of COUNT or UNTIL/],
    ['HOURLY', 'FREQ=HOURLY;COUNT=2', /FREQ must be one of/],
    ['an unknown key', 'FREQ=WEEKLY;BYSETPOS=1;COUNT=2', /cannot use BYSETPOS/],
    ['a repeated key', 'FREQ=WEEKLY;COUNT=2;COUNT=3', /names COUNT more than once/],
    // The example is quoted: a shell would end the command at the first unquoted `;`.
    ['a malformed part', 'freq=weekly;count=2', /must look like "FREQ=WEEKLY;BYDAY=WE;COUNT=8"/],
    ['INTERVAL over 12', 'FREQ=WEEKLY;INTERVAL=13;COUNT=2', /INTERVAL must be a whole number from 1 to 12/],
    ['an ordinal BYDAY', 'FREQ=WEEKLY;BYDAY=1WE;COUNT=2', /BYDAY takes day codes/],
    ['BYDAY off WEEKLY', 'FREQ=DAILY;BYDAY=WE;COUNT=2', /BYDAY goes with FREQ=WEEKLY only/],
    ['a BYMONTHDAY of 0', 'FREQ=MONTHLY;BYMONTHDAY=0;UNTIL=20270101T000000Z', /BYMONTHDAY must be/],
    ['BYMONTHDAY off MONTHLY', 'FREQ=YEARLY;BYMONTHDAY=9;UNTIL=20270101T000000Z', /BYMONTHDAY goes with FREQ=MONTHLY/],
    ['COUNT on MONTHLY', 'FREQ=MONTHLY;COUNT=2', /FREQ=MONTHLY takes UNTIL, not COUNT/],
    ['COUNT on YEARLY', 'FREQ=YEARLY;COUNT=5', /FREQ=YEARLY takes UNTIL, not COUNT/],
    ['a DAILY COUNT past the horizon', 'FREQ=DAILY;INTERVAL=2;COUNT=184', /COUNT must be a whole number from 1 to 183/],
    ['a WEEKLY COUNT past the horizon', 'FREQ=WEEKLY;COUNT=53', /COUNT must be a whole number from 1 to 52/],
    ['an UNTIL past the horizon', 'FREQ=WEEKLY;UNTIL=20271211T040000Z', /UNTIL is more than 366 days after --start/],
    ['a date UNTIL on a timed event', 'FREQ=WEEKLY;UNTIL=20270101', /UNTIL must be a UTC time/],
    ['an UNTIL that is not a real time', 'FREQ=WEEKLY;UNTIL=20270230T000000Z', /UNTIL is not a real time/],
    ['a start off BYDAY', 'FREQ=WEEKLY;BYDAY=TH;COUNT=2', /--start falls on WE, which --recurrence BYDAY leaves out/],
    ['an overlong rule', `FREQ=WEEKLY;BYDAY=${'WE,'.repeat(70)}WE;COUNT=2`, /--recurrence is longer than 200/],
  ])('refuses %s before building a body', (_name, recurrence, error) => {
    expect(plan({ title: 'x', start: '2026-12-09T19:00', recurrence })).toEqual({
      ok: false,
      error: expect.stringMatching(error),
    });
  });

  it('refuses a timed UNTIL on an all-day event', () => {
    expect(
      plan({ title: 'x', start: '2026-12-09', all_day: true, recurrence: 'FREQ=WEEKLY;UNTIL=20270101T000000Z' }),
    ).toEqual({
      ok: false,
      error: expect.stringMatching(/UNTIL must be a date like 20270101 for an all-day event/),
    });
  });

  it('refuses a DAILY rule on an event longer than a day', () => {
    expect(
      plan({ title: 'x', start: '2026-12-09', end: '2026-12-10', all_day: true, recurrence: 'FREQ=DAILY;COUNT=2' }),
    ).toEqual({ ok: false, error: expect.stringMatching(/FREQ=DAILY needs an event of one day or less/) });
  });
});

describe('readCalendarToolConfig', () => {
  const full = {
    CALENDAR_TOOL_CALENDAR_ID: 'abc@group.calendar.google.com',
    CALENDAR_TOOL_CONNECTION_ID: 'conn-1',
    CALENDAR_TOOL_GATEWAY_AGENT: 'calendar-event-tool',
    CALENDAR_TOOL_AGENT_GROUPS: 'ag-1, ag-2',
  };

  it('reads a complete configuration', () => {
    const c = readCalendarToolConfig(full);
    expect(c?.agentGroups).toEqual(new Set(['ag-1', 'ag-2']));
  });

  it('is unconfigured when any required key is missing', () => {
    for (const key of Object.keys(full)) {
      expect(readCalendarToolConfig({ ...full, [key]: '' })).toBeNull();
    }
  });
});

const CONFIG: CalendarToolConfig = {
  calendarId: 'abc@group.calendar.google.com',
  connectionId: 'conn-1',
  gatewayAgent: 'calendar-event-tool',
  agentGroups: new Set(['ag-1']),
  onecliBin: '/usr/local/bin/onecli',
};

describe('calendarRequestArgs', () => {
  it('posts to the one configured calendar with sendUpdates=none under the tool identity', () => {
    const { args, url } = calendarRequestArgs(CONFIG);
    expect(url).toBe(
      'https://www.googleapis.com/calendar/v3/calendars/abc%40group.calendar.google.com/events?sendUpdates=none&conferenceDataVersion=0',
    );
    expect(args.slice(0, 3)).toEqual(['run', '--agent', 'calendar-event-tool']);
    expect(args).toContain('x-onecli-connection-id: conn-1');
    expect(args.at(-1)).toBe(url);
  });
});

describe('createCalendarEvent', () => {
  const body = (() => {
    const p = plan({ title: 'x', start: '2026-10-20T09:00' });
    if (!p.ok) throw new Error(p.error);
    return p.body;
  })();

  it('sends the planned body on stdin and returns the created event', async () => {
    let sent = '';
    const run = async (_bin: string, _args: string[], stdin: string) => {
      sent = stdin;
      return '{"id":"evt1","htmlLink":"https://calendar.google.com/e/1","summary":"x","start":{},"end":{}}\n200';
    };
    const event = await createCalendarEvent(body, CONFIG, run);
    expect(event).toMatchObject({ id: 'evt1', htmlLink: 'https://calendar.google.com/e/1' });
    expect(JSON.parse(sent)).toEqual(body);
  });

  it('surfaces a gateway block or Google error', async () => {
    const run = async () => '{"error":"blocked_by_policy","message":"Blocked by OneCLI policy rule"}\n403';
    await expect(createCalendarEvent(body, CONFIG, run)).rejects.toThrow(/HTTP 403.*Blocked by OneCLI/);
  });
});
