// Study end (exclusive), shared by acquire, acquire_x and the strategy windows.
// Rolls to today's UTC midnight so a weekly refresh extends the out of sample tail.
// FC_END=YYYY-MM-DD pins it (reruns of an old experiment, tests).
const DAY = 86_400_000;
export function studyEnd(env = process.env, now = Date.now()) {
  if (env.FC_END) {
    const t = Date.parse(`${env.FC_END}T00:00:00Z`);
    if (!Number.isFinite(t)) throw new Error(`FC_END must be YYYY-MM-DD, got ${env.FC_END}`);
    return t;
  }
  return Math.floor(now / DAY) * DAY;
}
export const STUDY_END = studyEnd();
