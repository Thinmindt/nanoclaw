import { describe, expect, it } from 'vitest';

import { hostsOf, judge, type Hosts } from './rules.js';

const login = (text: string | Buffer) => `Basic ${Buffer.from(text).toString('base64')}`;
const GOOD = login('x:token');

const LISTS = JSON.stringify({
  scout: 'ag-scout',
  seats: { 'ag-pm': ['Listed.EXAMPLE', 'gateway'], 'ag-empty': [], 'ag-scout': 'any' },
});
const PM = hostsOf('ag-pm', LISTS);
const EMPTY = hostsOf('ag-empty', LISTS);
const SCOUT = hostsOf('ag-scout', LISTS);

/** What both modes do with a request: "passed", "passed, logged", or the status it gets. */
function outcomes(address: string, { hosts = PM as Hosts, method = 'CONNECT', logins = [GOOD] } = {}) {
  return [false, true].map((watching) => {
    const verdict = judge({ method, address, logins }, hosts, watching);
    if (!verdict.pass) return verdict.status;
    return verdict.unlisted === undefined ? 'passed' : `passed, logged ${verdict.unlisted}`;
  });
}

describe('the decision table, watching off and on', () => {
  it('a listed host passes on port 80 and 443, in any case', () => {
    expect(outcomes('LISTED.example:443')).toEqual(['passed', 'passed']);
    expect(outcomes('listed.example:80')).toEqual(['passed', 'passed']);
    expect(outcomes('gateway:443')).toEqual(['passed', 'passed']);
    expect(outcomes('http://listed.example/a?b=c', { method: 'GET' })).toEqual(['passed', 'passed']);
    expect(outcomes('https://listed.example', { method: 'GET' })).toEqual(['passed', 'passed']);
  });

  it.each([
    ['another host', 'unlisted.example:443', PM],
    ['a subdomain of a listed host', 'www.listed.example:443', PM],
    ['a listed host on another port', 'listed.example:8443', PM],
    ['any host, for an empty list', 'listed.example:443', EMPTY],
  ])('%s is refused, or passed with a log line', (_, address, hosts) => {
    expect(outcomes(address, { hosts })).toEqual([403, `passed, logged ${address}`]);
  });

  it('logs the port a full address leaves out', () => {
    expect(outcomes('http://unlisted.example/', { method: 'GET' })[1]).toBe('passed, logged unlisted.example:80');
    expect(outcomes('https://unlisted.example/', { method: 'GET' })[1]).toBe('passed, logged unlisted.example:443');
  });

  it.each(['anything.example:443', 'www.local.example:80', 'www.notlocal:443'])('the Scout passes to %s', (address) => {
    expect(outcomes(address, { hosts: SCOUT })).toEqual(['passed', 'passed']);
  });

  it('a Scout with a list is held to it', () => {
    const scout = hostsOf('ag-scout', JSON.stringify({ scout: 'ag-scout', seats: { 'ag-scout': ['listed.example'] } }));
    expect(outcomes('anything.example:443', { hosts: scout })[0]).toBe(403);
  });

  it.each([
    '1.2.3.4:443',
    '127.1:443',
    '1.0x7f:443',
    'anything.127:443',
    'localhost:443',
    'printer.local:443',
    'host.docker.internal:443',
    'anything.example:8443',
  ])('the Scout is refused %s, watching or not', (address) => {
    expect(outcomes(address, { hosts: SCOUT })).toEqual([403, 403]);
  });

  it.each([
    ['CONNECT', 'user@listed.example:443'],
    ['CONNECT', 'listed.example.:443'],
    ['CONNECT', 'list%65d.example:443'],
    ['CONNECT', 'listed.example'],
    ['CONNECT', 'listed.example:0443'],
    ['CONNECT', '[::1]:443'],
    ['CONNECT', 'listed.example:443/'],
    ['CONNECT', 'http://listed.example/'],
    ['GET', 'http://user@listed.example/'],
    ['GET', 'http://listed.example./'],
    ['GET', 'http://list%65d.example/'],
    ['GET', 'http://listed.example\\@unlisted.example/'],
    ['GET', 'http://listed.example/a\tb'],
    ['GET', 'HTTP://listed.example/'],
    ['GET', 'ftp://listed.example/'],
    ['GET', 'listed.example:443'],
    ['GET', '/v1/approvals/pending'],
    ['GET', '/http://listed.example/'],
    ['OPTIONS', '*'],
  ])('%s %s does not fit, and gets 400', (method, address) => {
    expect(outcomes(address, { method })).toEqual([400, 400]);
  });
});

describe('the login', () => {
  it.each([
    ['none', []],
    ['two', [GOOD, GOOD]],
    ['lowercase basic', [GOOD.replace('Basic', 'basic')]],
    ['another scheme', ['Bearer x:token']],
    ['two spaces', [GOOD.replace(' ', '  ')]],
    ['base64 without its padding', [login('x:token1').replace(/=+$/, '')]],
    ['base64 with a stray character', [GOOD.replace('Basic ', 'Basic !')]],
    ['bytes that are not UTF-8', [login(Buffer.from([0x78, 0x3a, 0xff]))]],
    ['an empty login', ['Basic ']],
    ['an empty token', [login(':')]],
  ])('%s gets 407', (_, logins) => {
    expect(outcomes('listed.example:443', { logins })).toEqual([407, 407]);
  });

  it('counts a token with no username, and one given as the username, as the gateway does', () => {
    expect(outcomes('listed.example:443', { logins: [login(':token')] })).toEqual(['passed', 'passed']);
    expect(outcomes('listed.example:443', { logins: [login('token:')] })).toEqual(['passed', 'passed']);
  });

  it('refuses the username "open" to every seat, and only that exact name', () => {
    expect(outcomes('listed.example:443', { logins: [login('open:token')] })).toEqual([403, 403]);
    expect(outcomes('anything.example:443', { logins: [login('open:token')], hosts: SCOUT })).toEqual([403, 403]);
    expect(outcomes('listed.example:443', { logins: [login('Open:token')] })).toEqual(['passed', 'passed']);
    expect(outcomes('listed.example:443', { logins: [login('open-browser:token')] })).toEqual(['passed', 'passed']);
  });
});

describe('the lists file', () => {
  it.each([
    '*.listed.example',
    'listed.example/path',
    'listed.example:443',
    'https://listed.example',
    'listed.example.',
    '1.2.3.4',
    '127.1',
    '',
    null,
  ])('refuses the entry %j, naming it and its seat', (entry) => {
    const lists = JSON.stringify({ seats: { 'ag-pm': ['listed.example'], 'ag-other': ['listed.example', entry] } });
    expect(() => hostsOf('ag-pm', lists)).toThrow(`seat "ag-other": ${JSON.stringify(entry)} is not an exact host`);
  });

  it('refuses "any" to a seat that is not the Scout', () => {
    const lists = JSON.stringify({ scout: 'ag-scout', seats: { 'ag-pm': 'any', 'ag-scout': 'any' } });
    expect(() => hostsOf('ag-scout', lists)).toThrow('seat "ag-pm": "any" is not a list');
  });

  it('refuses a seat that is not in the file', () => {
    expect(() => hostsOf('ag-new', LISTS)).toThrow('seat "ag-new" is not in the lists file');
  });
});
