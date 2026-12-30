import { escapeMarkdown } from 'discord.js';
import type { EventRow } from '../db/schema.js';
import { orList } from '../events/gate.js';
import { hasRoom } from '../events/roles.js';
import type { Promotion, RolePick, RsvpOutcome, RsvpService } from '../rsvp/service.js';

const b = (s: string) => `**${escapeMarkdown(s)}**`;

/** Starts the 2-week announcement. The one message allowed to ping @everyone (user, Dec 30), so nothing typed by members goes in it. */
export const ANNOUNCEMENT_INTRO = 'Hey @everyone Here are the upcoming events for the next 2 weeks:';

/** Private replies to button presses (Events.txt wording; Discord adds "Only you can see this"). */
export function buttonReply(outcome: RsvpOutcome, title: string): string {
  switch (outcome) {
    case 'going':
      return `You signed up as **Going** to ${b(title)}!`;
    case 'maybe':
      return `You signed up as **Maybe** to ${b(title)}! You won't be added to the forum until you select **Going**.`;
    case 'waitlist':
      return `You signed up for the **Waitlist** to ${b(title)}! You will be added to **Going** if a spot opens up.`;
    case 'already':
      return 'You are already signed up — no change.';
    case 'left':
      return 'You are off the list.';
    case 'not_on_list':
      return "You weren't on the list.";
    case 'signups_closed':
      return `Signups are closed for ${b(title)}.`;
    case 'event_over':
      return `${b(title)} is over or was cancelled.`;
  }
}

const LEAVE_HINT =
  'Marking yourself Interested on Discord signed you up. To leave, use the Leave button on the signup message — un-marking Interested works too.';

/** DM after someone marks Interested on the Discord event. null = send nothing. */
export function interestedDm(outcome: RsvpOutcome, title: string): string | null {
  switch (outcome) {
    case 'going':
      return `You're on the list for ${b(title)}.\n\n${LEAVE_HINT}`;
    case 'waitlist':
      return `${b(title)} is full, so you're on the waitlist. You'll get a DM if a spot opens up.\n\n${LEAVE_HINT}`;
    case 'signups_closed':
      return `Signups are closed for ${b(title)}, so marking Interested didn't add you to the list.`;
    default:
      return null;
  }
}

export function promotedDm(title: string, p?: Pick<Promotion, 'joined' | 'role' | 'from'>): string {
  if (p?.role) {
    if (p.joined) return `Hey, a spot opened up! You're off the waitlist and in ${b(title)} as ${b(p.role)}.`;
    if (p.from) return `Hey, a ${b(p.role)} spot opened up in ${b(title)}! You're now ${b(p.role)} instead of ${b(p.from)}.`;
    return `Hey, a ${b(p.role)} spot opened up in ${b(title)}, and it's yours!`;
  }
  return `Hey, a spot opened up! You're off the waitlist and in ${b(title)}.`;
}

/** Under signup confirmations, above the Add to Google / Apple Calendar buttons. */
export const CALENDAR_HINT = '📅 Want it in your calendar? Tap a button below.';

/** Under the Join confirmation when the event has roles to pick (Players / Audience…). */
export const ROLE_HINT = 'Pick your role below. You can also pick or change it later in the event thread.';

/** Same, for someone who's on the event's waitlist and hasn't said which role they're waiting for. */
export const ROLE_WAIT_HINT =
  'Pick the role you want below. If it still has room, you’re in right away. If it’s full, you go on its waitlist.';

/** "You're #2 on the waitlist for **Player**." plus what they can do meanwhile. Empty when they aren't waiting for a role. */
export function waitingLine(rsvp: RsvpService, event: EventRow, userId: string): string {
  const w = rsvp.waitingFor(event, userId);
  if (!w) return '';
  const roles = rsvp.countingRoles(event);
  const mine = roles.find((r) => r.userIds.includes(userId));
  const open = roles.filter(hasRoom).map((r) => b(r.name));
  return (
    `You're #${w.place} on the waitlist for ${b(w.role.name)}. You'll get a DM if a spot opens up.` +
    (mine
      ? ` Until then you're still ${b(mine.name)}.`
      : open.length
        ? ` ${orList(open)} still ${open.length === 1 ? 'has' : 'have'} room: you can pick that for now and keep your place on the waitlist.`
        : '')
  );
}

/** Private reply after picking a role in the menu. */
export function rolePickReply(rsvp: RsvpService, event: EventRow, userId: string, roleId: number, pick: RolePick): string {
  const role = rsvp.roles.list(event.id).find((r) => r.id === roleId)!;
  const name = b(role.name);
  const waiting = waitingLine(rsvp, event, userId);
  const signedUp = pick.rsvp.outcome === 'going' ? ` ${buttonReply('going', event.title)}` : '';
  switch (pick.result) {
    case 'signups_closed':
    case 'event_over':
      return buttonReply(pick.result, event.title);
    case 'taken':
    case 'switched':
      return [
        pick.from ? `You switched from ${b(pick.from)} to ${name}.${signedUp}` : `You're ${name}!${signedUp}`,
        role.countsTowardGoing ? waiting : '',
      ]
        .filter(Boolean)
        .join('\n');
    case 'waiting': {
      const full = `${name} is full (${role.userIds.length}/${role.cap}). `;
      const line = role.countsTowardGoing
        ? waiting
        : `You're #${role.waitingIds.indexOf(userId) + 1} on the waitlist for it. You'll get a DM if a spot opens up.`;
      return full + line + (pick.movedFrom ? ` You're no longer on the waitlist for ${b(pick.movedFrom)}.` : '');
    }
    case 'unwaited':
      return pick.rsvp.outcome === 'left'
        ? `You're off the waitlist for ${name}, and off the list for ${b(event.title)}. Press **Join** or pick a role to get back on.`
        : `You're off the waitlist for ${name}.`;
    case 'dropped': {
      const going = role.countsTowardGoing && rsvp.roster(event).going.some((r) => r.userId === userId);
      return `You dropped ${name}.${going ? ' You’re still **Going**: pick another role, or press **Leave** if you can’t make it.' : ''}`;
    }
  }
}

/** Top of the pinned roster in posts made by the old event bot. The user's own words (Dec 26): keep them exactly. */
export const OLD_POST_INTRO =
  'Hi I am John Events. the old bot is dead 💀 so its buttons up top dont work anymore. your signup got moved over so youre good. ' +
  'use the buttons here to join, leave or see whos going. You can also add this event to your calendar using these buttons.';
