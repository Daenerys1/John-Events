import { escapeMarkdown } from 'discord.js';
import type { RsvpOutcome } from '../rsvp/service.js';

const b = (s: string) => `**${escapeMarkdown(s)}**`;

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

export function promotedDm(title: string): string {
  return `Hey, a spot opened up! You're off the waitlist and in ${b(title)}.`;
}

/** Under signup confirmations, above the Add to Google / Apple Calendar buttons. */
export const CALENDAR_HINT = '📅 Want it in your calendar? Tap a button below.';

/** Under the Join confirmation when the event has roles to pick (Players / Audience…). */
export const ROLE_HINT = 'Pick your role below. You can also pick or change it later in the event thread.';

/** Top of the pinned roster in posts made by the old event bot. The user's own words (Dec 26): keep them exactly. */
export const OLD_POST_INTRO =
  'Hi I am John Events. the old bot is dead 💀 so its buttons up top dont work anymore. your signup got moved over so youre good. ' +
  'use the buttons here to join, leave or see whos going. You can also add this event to your calendar using these buttons.';
