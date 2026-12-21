/** What people put on an event's potluck sheet, as shown in the forum post. */
export interface PotluckItem {
  name: string;
  category: string;
  item: string;
  qty: string;
}

/** Sheet rows (Name, Category, Item, Qty) to items; rows without a name or an item are skipped. At most 60. */
export function potluckItems(rows: string[][]): PotluckItem[] {
  const clean = (v: unknown, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  return rows
    .map(([name, category, item, qty]) => ({ name: clean(name, 40), category: clean(category, 30), item: clean(item, 60), qty: clean(qty, 10) }))
    .filter((r) => r.name && (r.item || r.category))
    .slice(0, 60);
}

const CATEGORY_EMOJI: [RegExp, string][] = [
  [/drink|beverage|soda|juice|water|coffee|tea|boba/i, '🥤'],
  [/alcohol|beer|wine|booze|liquor|claw|seltzer|cocktail/i, '🍺'],
  [/dessert|sweet|cake|cookie|pie|treat|candy/i, '🍰'],
  [/snack|chip|appetizer|app\b|dip/i, '🍿'],
  [/side|salad|veg|fruit/i, '🥗'],
  [/main|entree|entrée|dish|meal|food|protein|meat/i, '🍲'],
  [/bread|bun|roll/i, '🥖'],
  [/plate|cup|utensil|napkin|supplies|ice|cutlery|fork/i, '🍴'],
];

export function categoryEmoji(category: string): string {
  return CATEGORY_EMOJI.find(([re]) => re.test(category))?.[1] ?? '🍽️';
}
