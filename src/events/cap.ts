/**
 * Discord's event form has no RSVP limit field, so hosts put it in the description.
 * Accepted (any line, case-insensitive): "Limit: 10", "Cap 10", "Max: 10", "Spots: 10", "10 spots", "10 people max".
 * The settings site (build step 6) will set the cap directly; until then this is the way.
 */
export function parseCap(description: string | null | undefined): number | null {
  if (!description) return null;
  const patterns = [
    /^\s*(?:rsvp\s*)?(?:limit|cap|max|spots|capacity)\s*[:=-]?\s*(\d{1,4})\b/im,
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
