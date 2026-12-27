import { describe, expect, it } from 'vitest';
import { cleanAbout } from '../src/events/about.js';

const line = '— Sign up with **Interested** here, or **Join** in <#1551738770922152058>. 6 persons so far.';

describe("the old bot's lines in a description", () => {
  it('drops the signup line and the role counts under it', () => {
    expect(cleanAbout(`Noah’s DnD campaign! Join if you wanna.\n\n${line}\n:kermit_sip: Viewer 0`)).toBe('Noah’s DnD campaign! Join if you wanna.');
    expect(cleanAbout(`${line}\n<:sip:123> Viewer 0\n🎲 Player 3/8`)).toBe('');
  });

  it('keeps the event thread link, before or after', () => {
    const chat = 'Chat about it: https://discord.com/channels/1/2';
    expect(cleanAbout(`Hi\n\n${line}\n:kermit_sip: Viewer 0\n${chat}`)).toBe(`Hi\n\n${chat}`);
    expect(cleanAbout(`Hi\n${chat}\n${line}`)).toBe(`Hi\n${chat}`);
    expect(cleanAbout(`Hi\n${line}\n${chat}`)).toBe(`Hi\n\n${chat}`);
  });

  it("keeps everything the host wrote", () => {
    const own = 'Sign up with Interested here!\n— bring dice\nRoom 4\nLimit: 10';
    expect(cleanAbout(own)).toBe(own);
    expect(cleanAbout(`Table 4\n${line}\n\nMeet at gate 12`)).toBe('Table 4\n\nMeet at gate 12');
  });
});
