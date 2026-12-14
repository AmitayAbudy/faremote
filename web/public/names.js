// Turns an Android package name into something a person recognizes.
const KNOWN = {
  'com.sony.dtv.tvx': 'live TV',
  'com.google.android.youtube.tv': 'YouTube',
  'com.netflix.ninja': 'Netflix',
};
const GENERIC = new Set(['com', 'org', 'net', 'il', 'co', 'tv', 'android', 'app', 'apps', 'mobile',
  'one', 'plus', 'free', 'pro', 'lite', 'player', 'atv', 'androidtv', 'leanback', 'main']);

export function friendlyApp(pkg) {
  if (!pkg) return 'an unknown app';
  if (KNOWN[pkg]) return KNOWN[pkg];
  if (/launcher|tvhome|\.home$/i.test(pkg)) return 'the home screen';
  const parts = pkg.split('.').slice(1).filter(p => !GENERIC.has(p.toLowerCase()));
  const word = parts.at(-1) || pkg;
  return word.charAt(0).toUpperCase() + word.slice(1);
}
