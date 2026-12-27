type OrderedSection = { section_number: string; sort_order: number };

function parseSectionNumber(sectionNumber: string): number[] | null {
  return /^\d+(\.\d+)*$/.test(sectionNumber) ? sectionNumber.split(".").map(Number) : null;
}

/**
 * Reading order of a plan's sections. sort_order alone can't give it: each
 * generation step (1-4, 5, 6-9) numbers its own rows from 0. Older rows may
 * hold a section number that isn't dotted digits; those go last.
 */
export function compareSections(a: OrderedSection, b: OrderedSection): number {
  const partsA = parseSectionNumber(a.section_number);
  const partsB = parseSectionNumber(b.section_number);
  if (partsA && !partsB) return -1;
  if (!partsA && partsB) return 1;

  if (partsA && partsB) {
    for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
      const difference = (partsA[i] ?? -1) - (partsB[i] ?? -1);
      if (difference !== 0) return difference;
    }
  }
  return a.sort_order - b.sort_order;
}
