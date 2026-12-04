/**
 * The normaliser of the declared location of a GitHub profile (fiche 12,
 * model §3: "normaliseur déterministe versionné"), from the PoC on the
 * stargazers of Notifuse (`poc/build_csv.py`): the country (ISO 3166-1
 * alpha-2), the city as written, and the state of the reading
 * (`people.location_state`). Pure: no I/O, no clock, the same answer on
 * every machine. A change of the tables or of the rules raises
 * `LOCATION_NORMALIZER_VERSION`.
 */

export const LOCATION_NORMALIZER_VERSION = 1;

/** `people.location_state`: no location, a country found, or a text that names none. */
export const locationStates = ['empty', 'resolved', 'unresolved'] as const;
export type LocationState = (typeof locationStates)[number];

export interface NormalizedLocation {
  countryCode: string | null;
  city: string | null;
  state: LocationState;
}

/** Country code → names and places that designate it (lower case, accents kept: they are folded below). */
const COUNTRIES: Readonly<Record<string, readonly string[]>> = {
  US: [
    'usa',
    'us',
    'united states',
    'united states of america',
    'america',
    'u.s.',
    'u.s.a.',
    'san francisco',
    'new york',
    'nyc',
    'seattle',
    'austin',
    'boston',
    'chicago',
    'los angeles',
    'la',
    'bay area',
    'silicon valley',
    'sf',
    'denver',
    'portland',
    'atlanta',
    'miami',
    'brooklyn',
    'san jose',
    'palo alto',
    'mountain view',
    'washington dc',
    'dc',
    'philadelphia',
    'dallas',
    'houston',
    'san diego',
    'minneapolis',
    'pittsburgh',
    'raleigh',
    'salt lake city',
    'phoenix',
    'detroit',
    'nashville',
  ],
  CA: [
    'canada',
    'toronto',
    'vancouver',
    'montreal',
    'montréal',
    'ottawa',
    'calgary',
    'quebec',
    'québec',
    'ontario',
    'british columbia',
    'waterloo',
  ],
  MX: ['mexico', 'méxico', 'cdmx', 'guadalajara', 'monterrey'],
  BR: [
    'brazil',
    'brasil',
    'sao paulo',
    'são paulo',
    'rio de janeiro',
    'belo horizonte',
    'curitiba',
    'porto alegre',
    'florianopolis',
    'recife',
    'brasilia',
  ],
  AR: ['argentina', 'buenos aires', 'cordoba', 'rosario'],
  CL: ['chile', 'santiago'],
  CO: ['colombia', 'bogota', 'bogotá', 'medellin', 'medellín'],
  PE: ['peru', 'perú', 'lima'],
  UY: ['uruguay', 'montevideo'],
  VE: ['venezuela', 'caracas'],
  GB: [
    'uk',
    'united kingdom',
    'england',
    'scotland',
    'wales',
    'london',
    'manchester',
    'edinburgh',
    'bristol',
    'cambridge',
    'oxford',
    'leeds',
    'glasgow',
    'birmingham',
    'great britain',
    'gb',
  ],
  IE: ['ireland', 'dublin', 'cork', 'galway'],
  FR: [
    'france',
    'paris',
    'lyon',
    'marseille',
    'toulouse',
    'bordeaux',
    'nantes',
    'lille',
    'grenoble',
    'montpellier',
    'rennes',
    'nice',
    'strasbourg',
  ],
  DE: [
    'germany',
    'deutschland',
    'berlin',
    'munich',
    'münchen',
    'hamburg',
    'frankfurt',
    'cologne',
    'köln',
    'stuttgart',
    'düsseldorf',
    'dusseldorf',
    'leipzig',
    'dresden',
    'karlsruhe',
    'hannover',
    'nuremberg',
    'nürnberg',
  ],
  NL: [
    'netherlands',
    'nederland',
    'the netherlands',
    'holland',
    'amsterdam',
    'rotterdam',
    'utrecht',
    'eindhoven',
    'the hague',
    'den haag',
    'delft',
    'groningen',
  ],
  BE: ['belgium', 'belgique', 'brussels', 'bruxelles', 'antwerp', 'ghent', 'gent', 'liège'],
  CH: ['switzerland', 'suisse', 'schweiz', 'zurich', 'zürich', 'geneva', 'genève', 'lausanne', 'basel', 'bern'],
  AT: ['austria', 'österreich', 'vienna', 'wien', 'graz', 'linz'],
  ES: [
    'spain',
    'españa',
    'espana',
    'madrid',
    'barcelona',
    'valencia',
    'seville',
    'sevilla',
    'bilbao',
    'malaga',
    'málaga',
  ],
  PT: ['portugal', 'lisbon', 'lisboa', 'porto', 'braga'],
  IT: [
    'italy',
    'italia',
    'rome',
    'roma',
    'milan',
    'milano',
    'turin',
    'torino',
    'bologna',
    'florence',
    'firenze',
    'naples',
    'napoli',
  ],
  SE: ['sweden', 'sverige', 'stockholm', 'gothenburg', 'göteborg', 'malmö', 'malmo', 'uppsala'],
  NO: ['norway', 'norge', 'oslo', 'bergen', 'trondheim'],
  DK: ['denmark', 'danmark', 'copenhagen', 'københavn', 'aarhus'],
  FI: ['finland', 'suomi', 'helsinki', 'tampere', 'espoo', 'oulu'],
  IS: ['iceland', 'reykjavik'],
  PL: [
    'poland',
    'polska',
    'warsaw',
    'warszawa',
    'krakow',
    'kraków',
    'wroclaw',
    'wrocław',
    'gdansk',
    'gdańsk',
    'poznan',
    'poznań',
    'lodz',
  ],
  CZ: ['czech republic', 'czechia', 'prague', 'praha', 'brno'],
  SK: ['slovakia', 'bratislava'],
  HU: ['hungary', 'budapest'],
  RO: ['romania', 'bucharest', 'cluj', 'cluj-napoca', 'iasi', 'iași'],
  BG: ['bulgaria', 'sofia'],
  GR: ['greece', 'athens', 'thessaloniki'],
  HR: ['croatia', 'zagreb'],
  RS: ['serbia', 'belgrade', 'novi sad'],
  SI: ['slovenia', 'ljubljana'],
  EE: ['estonia', 'tallinn'],
  LV: ['latvia', 'riga'],
  LT: ['lithuania', 'vilnius', 'kaunas'],
  UA: ['ukraine', 'україна', 'kyiv', 'kiev', 'lviv', 'kharkiv', 'odessa', 'odesa', 'dnipro'],
  BY: ['belarus', 'minsk'],
  RU: ['russia', 'россия', 'moscow', 'москва', 'saint petersburg', 'st. petersburg', 'novosibirsk'],
  LU: ['luxembourg'],
  CY: ['cyprus', 'limassol', 'nicosia'],
  MT: ['malta'],
  TR: ['turkey', 'türkiye', 'turkiye', 'istanbul', 'ankara', 'izmir'],
  IL: ['israel', 'tel aviv', 'jerusalem', 'haifa'],
  AE: ['uae', 'united arab emirates', 'dubai', 'abu dhabi'],
  SA: ['saudi arabia', 'riyadh', 'jeddah'],
  EG: ['egypt', 'cairo', 'alexandria'],
  MA: ['morocco', 'maroc', 'casablanca', 'rabat', 'marrakesh'],
  TN: ['tunisia', 'tunis'],
  DZ: ['algeria', 'algérie', 'algiers'],
  NG: ['nigeria', 'lagos', 'abuja', 'ibadan'],
  KE: ['kenya', 'nairobi', 'mombasa'],
  ZA: ['south africa', 'cape town', 'johannesburg', 'pretoria', 'durban'],
  GH: ['ghana', 'accra'],
  ET: ['ethiopia', 'addis ababa'],
  IR: ['iran', 'tehran'],
  PK: ['pakistan', 'lahore', 'karachi', 'islamabad'],
  BD: ['bangladesh', 'dhaka'],
  LK: ['sri lanka', 'colombo'],
  NP: ['nepal', 'kathmandu'],
  IN: [
    'india',
    'bangalore',
    'bengaluru',
    'mumbai',
    'delhi',
    'new delhi',
    'hyderabad',
    'pune',
    'chennai',
    'kolkata',
    'noida',
    'gurgaon',
    'gurugram',
    'ahmedabad',
    'jaipur',
    'kochi',
    'indore',
    'chandigarh',
    'kerala',
    'tamil nadu',
    'karnataka',
    'maharashtra',
  ],
  CN: [
    'china',
    '中国',
    'beijing',
    'shanghai',
    'shenzhen',
    'hangzhou',
    'guangzhou',
    'chengdu',
    'wuhan',
    'nanjing',
    'xiamen',
    'suzhou',
  ],
  HK: ['hong kong', 'hk'],
  TW: ['taiwan', 'taipei'],
  JP: ['japan', '日本', 'tokyo', 'osaka', 'kyoto', 'fukuoka', 'yokohama'],
  KR: ['south korea', 'korea', 'republic of korea', 'seoul', 'busan'],
  SG: ['singapore'],
  MY: ['malaysia', 'kuala lumpur'],
  ID: ['indonesia', 'jakarta', 'bandung', 'yogyakarta', 'bali', 'surabaya'],
  VN: ['vietnam', 'viet nam', 'hanoi', 'ha noi', 'ho chi minh', 'ho chi minh city', 'saigon', 'da nang'],
  TH: ['thailand', 'bangkok', 'chiang mai'],
  PH: ['philippines', 'manila', 'cebu'],
  AU: ['australia', 'sydney', 'melbourne', 'brisbane', 'perth', 'adelaide', 'canberra'],
  NZ: ['new zealand', 'auckland', 'wellington', 'christchurch'],
};

/** Names and abbreviations of the states of the United States (a part that names one is the US). */
const US_STATES: readonly string[] = [
  'alabama',
  'alaska',
  'arizona',
  'arkansas',
  'california',
  'colorado',
  'connecticut',
  'delaware',
  'florida',
  'georgia',
  'hawaii',
  'idaho',
  'illinois',
  'indiana',
  'iowa',
  'kansas',
  'kentucky',
  'louisiana',
  'maine',
  'maryland',
  'massachusetts',
  'michigan',
  'minnesota',
  'mississippi',
  'missouri',
  'montana',
  'nebraska',
  'nevada',
  'new hampshire',
  'new jersey',
  'new mexico',
  'new york',
  'north carolina',
  'north dakota',
  'ohio',
  'oklahoma',
  'oregon',
  'pennsylvania',
  'rhode island',
  'south carolina',
  'south dakota',
  'tennessee',
  'texas',
  'utah',
  'vermont',
  'virginia',
  'washington',
  'west virginia',
  'wisconsin',
  'wyoming',
  'ca',
  'tx',
  'ny',
  'wa',
  'ma',
  'il',
  'co',
  'or',
  'fl',
  'nc',
  'pa',
  'ga',
  'va',
  'mi',
  'nj',
  'az',
  'mn',
  'ut',
];

/** Texts that name no place. */
const NOWHERE: readonly string[] = [
  'remote',
  'earth',
  'worldwide',
  'internet',
  'anywhere',
  'world',
  'global',
  'everywhere',
  'home',
  'localhost',
  '127.0.0.1',
];

/** Lower case, accents folded (NFKD then the combining marks removed); other scripts are kept. */
function fold(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();
}

const ALIASES: ReadonlyMap<string, string> = new Map(
  Object.entries(COUNTRIES).flatMap(([code, names]) => names.map((name) => [fold(name), code] as const)),
);
const STATES: ReadonlySet<string> = new Set(US_STATES);
/** Long aliases, longest first, searched as whole words in the whole text (the last rule of the PoC). */
const LONG_ALIASES = [...ALIASES.entries()]
  .filter(([alias]) => alias.length > 3)
  .sort(([a], [b]) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));

const SEPARATORS = /[,/|·\-–()]+/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The country of a declared location: the last part (split on `, / | · -
 * – ( )`) that is a known alias, else the last part that names a state of
 * the United States, else the longest alias found as a whole word. The city
 * is the first part of the text as written, when the country was found and
 * the text has a comma and its first part is neither a country nor a state.
 */
export function normalizeLocation(location: string | null): NormalizedLocation {
  if (location === null || location.trim() === '') return { countryCode: null, city: null, state: 'empty' };
  const folded = fold(location);
  if (NOWHERE.includes(folded)) return { countryCode: null, city: null, state: 'unresolved' };
  const parts = folded
    .split(SEPARATORS)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  let code: string | undefined;
  for (const part of [...parts].reverse()) {
    code = ALIASES.get(part);
    if (code !== undefined) break;
  }
  if (code === undefined && [...parts].reverse().some((part) => STATES.has(part))) code = 'US';
  if (code === undefined) {
    for (const [alias, candidate] of LONG_ALIASES) {
      if (new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(alias)}($|[^\\p{L}\\p{N}])`, 'u').test(folded)) {
        code = candidate;
        break;
      }
    }
  }
  if (code === undefined) return { countryCode: null, city: null, state: 'unresolved' };
  const commaParts = location.split(',').map((part) => part.trim());
  const firstRaw = commaParts[0] ?? '';
  const first = fold(firstRaw);
  const city =
    commaParts.length > 1 && firstRaw !== '' && !isCountryName(first) && !(STATES.has(first) && !ALIASES.has(first))
      ? firstRaw
      : null;
  return { countryCode: code, city, state: 'resolved' };
}

/** Whether a folded text is the main name (first alias) of a country. */
function isCountryName(folded: string): boolean {
  return Object.values(COUNTRIES).some((names) => names[0] !== undefined && fold(names[0]) === folded);
}
