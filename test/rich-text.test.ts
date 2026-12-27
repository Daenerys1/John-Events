import { describe, expect, it } from 'vitest';
import { linkParts } from '../web/src/richText.js';

const thread = 'https://discord.com/channels/1/2';

describe('links in descriptions', () => {
  it.each([
    [`Bring snacks\n\nChat about it: ${thread}`, 'Bring snacks\n\n'],
    [`💬 Chat about it here: ${thread}`, '💬 '],
    [`**Chat about it:** <${thread}>`, '**'],
    [`Chat about it:\n${thread}`, ''],
    ['Chat about it in <#2>', ''],
    [`[Chat about it](${thread})`, ''],
    ['Bring snacks\nchat about it:', 'Bring snacks\n'],
  ])('%j becomes an Event thread link', (text, before) => {
    expect(linkParts(text, thread)).toEqual([...(before ? [{ text: before }] : []), { text: 'Event thread', href: thread }]);
  });

  it('leaves the words alone inside a sentence', () => {
    const text = "Let's chat about it later. We can chat about it";
    expect(linkParts(text, thread)).toEqual([{ text }]);
  });

  it('links other addresses, without the punctuation after them', () => {
    expect(linkParts('Tickets (https://a.com/x?y=1), ok', null)).toEqual([
      { text: 'Tickets (' },
      { text: 'https://a.com/x?y=1', href: 'https://a.com/x?y=1' },
      { text: '),' },
      { text: ' ok' },
    ]);
  });

  it('never links anything but web addresses', () => {
    expect(linkParts('[x](javascript:alert(1)) <b>hi</b>', null)).toEqual([{ text: '[x](javascript:alert(1)) <b>hi</b>' }]);
  });
});
