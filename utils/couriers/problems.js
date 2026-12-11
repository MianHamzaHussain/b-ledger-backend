/**
 * Helpers for the problem lists a receipt / statement reader returns. A refusal is read by a person, so
 * each line uses the paper's own words, and a long run of one kind of line is shortened.
 */

/** The paper's wording for a field key (a key never reaches a person). */
export const paperWords = (labels, key) => labels[key] ?? key.replace(/Paisa$/, '');

const PER_PARCEL = /^(Parcel|Row) /;

/**
 * More than `max` lines about single parcels would bury the totals, so keep the first `keep` and say how
 * many more there are. Lines that are not about one parcel (totals, counts) always stay.
 */
export const limitProblems = (problems, { max = 6, keep = 5 } = {}) => {
  const perParcel = problems.filter(p => PER_PARCEL.test(p));
  if (perParcel.length <= max) return problems;
  const shown = new Set(perParcel.slice(0, keep));
  const hidden = perParcel.length - keep;
  const out = [];
  let noted = false;
  for (const p of problems) {
    if (!PER_PARCEL.test(p)) out.push(p);
    else if (shown.has(p)) out.push(p);
    else if (!noted) {
      out.push(`…and ${hidden} more parcels`);
      noted = true;
    }
  }
  return out;
};
