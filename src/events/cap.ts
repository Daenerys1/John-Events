/**
 * Discord's event form has no RSVP limit field, so hosts put it in the description.
 * Accepted (start of a line or after punctuation, case-insensitive): "Limit: 10", "Cap 10", "Max: 10", "Spots: 10", "10 spots", "10 people max".
 * The settings site can also set the cap directly.
 */
export function parseCap(description: string | null | undefined): number | null {
  if (!description) return null;
  const patterns = [
    /(?:^|[.!?;,(]\s*|\s-\s)\s*(?:rsvp\s*)?(?:limit|cap|max|spots|capacity)\s*[:=-]?\s*(\d{1,4})\b/im,
    /\b(\d{1,4})\s*(?:spots|people\s+max|max\s+people|person\s+limit|people\s+limit)\b/i,
  ];
  for (const p of patterns) {
    const m = description.match(p);
    if (m) {
      const n = Number(m[1]);
      if (n > 0) return n;
    }
  }
  return null;
}
