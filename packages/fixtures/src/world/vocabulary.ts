/**
 * Vocabulary of the fictitious world (fiche 23): invented people,
 * employers, organisations, notes. Names are common first and last names
 * drawn at random, so no row describes a real person; employers and
 * organisations are invented and live under `.example`. No word here names
 * a repository of the catalog or its owner (T23.3).
 */

export type Culture =
  | 'en'
  | 'de'
  | 'fr'
  | 'es'
  | 'pt'
  | 'it'
  | 'nl'
  | 'pl'
  | 'nordic'
  | 'tr'
  | 'in'
  | 'cyrillic'
  | 'arabic'
  | 'zh'
  | 'ja'
  | 'ko';

/** A name in its own script, with the Latin form a login is built from. */
export interface NamePart {
  native: string;
  latin: string;
}

const latin = (names: string[]): NamePart[] =>
  names.map((name) => ({ native: name, latin: name.normalize('NFD').replace(/[̀-ͯ]/g, '') }));

const pairs = (names: [string, string][]): NamePart[] =>
  names.map(([native, latinForm]) => ({ native, latin: latinForm }));

export const names: Readonly<Record<Culture, { first: NamePart[]; last: NamePart[] }>> = {
  en: {
    first: latin([
      'James',
      'Emma',
      'Olivia',
      'Liam',
      'Noah',
      'Ava',
      'Ethan',
      'Mia',
      'Lucas',
      'Harper',
      'Owen',
      'Chloe',
    ]),
    last: latin([
      'Smith',
      'Carter',
      'Hughes',
      'Bennett',
      'Foster',
      'Reed',
      'Brooks',
      'Parker',
      'Ward',
      'Hayes',
      'Price',
    ]),
  },
  de: {
    first: latin(['Lukas', 'Jonas', 'Lena', 'Hannah', 'Felix', 'Marie', 'Paul', 'Jürgen', 'Sophie', 'Maximilian']),
    last: latin(['Müller', 'Schmidt', 'Schneider', 'Fischer', 'Weber', 'Wagner', 'Becker', 'Hoffmann', 'Schäfer']),
  },
  fr: {
    first: latin(['Léa', 'Hugo', 'Chloé', 'Théo', 'Inès', 'Louis', 'Zoé', 'Mathéo', 'Élodie', 'Gaël', 'Anaïs']),
    last: latin(['Martin', 'Bernard', 'Dubois', 'Lefèvre', 'Moreau', 'Girard', 'Faure', 'Rousseau', 'Mercier']),
  },
  es: {
    first: latin(['Lucía', 'Mateo', 'Sofía', 'Álvaro', 'Martina', 'Javier', 'Paula', 'Diego', 'Nerea', 'Iñigo']),
    last: latin(['García', 'Fernández', 'López', 'Martínez', 'Sánchez', 'Pérez', 'Gómez', 'Ruiz', 'Muñoz']),
  },
  pt: {
    first: latin(['João', 'Ana', 'Gabriel', 'Beatriz', 'Rafael', 'Larissa', 'Thiago', 'Camila', 'Leônidas']),
    last: latin(['Silva', 'Santos', 'Oliveira', 'Souza', 'Lima', 'Pereira', 'Araújo', 'Gonçalves', 'Ribeiro']),
  },
  it: {
    first: latin(['Giulia', 'Lorenzo', 'Francesca', 'Matteo', 'Chiara', 'Niccolò', 'Elena', 'Riccardo']),
    last: latin(['Rossi', 'Russo', 'Ferrari', 'Esposito', 'Bianchi', 'Romano', 'Colombo', 'Ricci']),
  },
  nl: {
    first: latin(['Daan', 'Sanne', 'Bram', 'Fleur', 'Jesse', 'Lotte', 'Thijs', 'Femke']),
    last: latin(['de Vries', 'Jansen', 'Bakker', 'Visser', 'Smit', 'Meijer', 'de Boer', 'Mulder']),
  },
  pl: {
    first: latin(['Jakub', 'Zofia', 'Mikołaj', 'Agnieszka', 'Paweł', 'Małgorzata', 'Łukasz', 'Katarzyna']),
    last: latin(['Kowalski', 'Nowak', 'Wiśniewski', 'Wójcik', 'Kamiński', 'Lewandowska', 'Zieliński']),
  },
  nordic: {
    first: latin(['Astrid', 'Søren', 'Ingrid', 'Björn', 'Freja', 'Mikael', 'Sigrid', 'Elias']),
    last: latin(['Andersson', 'Johansson', 'Nielsen', 'Hansen', 'Lindqvist', 'Berg', 'Virtanen', 'Øster']),
  },
  tr: {
    first: latin(['Elif', 'Mehmet', 'Zeynep', 'Emre', 'Ayşe', 'Burak', 'Selin', 'Oğuz']),
    last: latin(['Yılmaz', 'Kaya', 'Demir', 'Şahin', 'Çelik', 'Yıldız', 'Aydın', 'Öztürk']),
  },
  in: {
    first: latin(['Aarav', 'Priya', 'Rohan', 'Ananya', 'Vikram', 'Sneha', 'Arjun', 'Kavya', 'Rahul', 'Divya']),
    last: latin(['Sharma', 'Patel', 'Iyer', 'Reddy', 'Nair', 'Gupta', 'Menon', 'Kulkarni', 'Rao']),
  },
  cyrillic: {
    first: pairs([
      ['Анна', 'anna'],
      ['Дмитрий', 'dmitry'],
      ['Ольга', 'olga'],
      ['Сергей', 'sergey'],
      ['Ирина', 'irina'],
      ['Андрій', 'andriy'],
      ['Мария', 'maria'],
      ['Никита', 'nikita'],
    ]),
    last: pairs([
      ['Иванова', 'ivanova'],
      ['Смирнов', 'smirnov'],
      ['Кузнецова', 'kuznetsova'],
      ['Попов', 'popov'],
      ['Шевченко', 'shevchenko'],
      ['Волкова', 'volkova'],
      ['Морозов', 'morozov'],
    ]),
  },
  arabic: {
    first: pairs([
      ['يوسف', 'youssef'],
      ['مريم', 'mariam'],
      ['أحمد', 'ahmed'],
      ['ليلى', 'layla'],
      ['عمر', 'omar'],
      ['سارة', 'sara'],
      ['خالد', 'khaled'],
    ]),
    last: pairs([
      ['الحسن', 'alhassan'],
      ['المنصور', 'almansour'],
      ['السيد', 'elsayed'],
      ['بن علي', 'benali'],
      ['حداد', 'haddad'],
      ['العمري', 'alomari'],
    ]),
  },
  zh: {
    first: pairs([
      ['伟', 'wei'],
      ['芳', 'fang'],
      ['静', 'jing'],
      ['磊', 'lei'],
      ['洋', 'yang'],
      ['婷', 'ting'],
      ['浩', 'hao'],
    ]),
    last: pairs([
      ['王', 'wang'],
      ['李', 'li'],
      ['张', 'zhang'],
      ['刘', 'liu'],
      ['陈', 'chen'],
      ['赵', 'zhao'],
      ['周', 'zhou'],
    ]),
  },
  ja: {
    first: pairs([
      ['翔太', 'shota'],
      ['さくら', 'sakura'],
      ['健', 'ken'],
      ['美咲', 'misaki'],
      ['大輔', 'daisuke'],
      ['葵', 'aoi'],
    ]),
    last: pairs([
      ['佐藤', 'sato'],
      ['鈴木', 'suzuki'],
      ['高橋', 'takahashi'],
      ['田中', 'tanaka'],
      ['渡辺', 'watanabe'],
      ['伊藤', 'ito'],
    ]),
  },
  ko: {
    first: pairs([
      ['민준', 'minjun'],
      ['서연', 'seoyeon'],
      ['지호', 'jiho'],
      ['하은', 'haeun'],
      ['도윤', 'doyun'],
    ]),
    last: pairs([
      ['김', 'kim'],
      ['이', 'lee'],
      ['박', 'park'],
      ['최', 'choi'],
      ['정', 'jung'],
    ]),
  },
};

/** Cultures whose names are written in their own script, and in Chinese, Japanese and Korean order (family name first). */
export const familyNameFirst: ReadonlySet<Culture> = new Set(['zh', 'ja', 'ko']);

export interface Country {
  code: string;
  name: string;
  cultures: Culture[];
  cities: string[];
}

export const countries: readonly Country[] = [
  {
    code: 'US',
    name: 'USA',
    cultures: ['en', 'en', 'en', 'in', 'es', 'zh'],
    cities: ['San Francisco', 'New York', 'Austin', 'Seattle', 'Chicago', 'Denver', 'Boston'],
  },
  {
    code: 'DE',
    name: 'Germany',
    cultures: ['de', 'de', 'de', 'tr'],
    cities: ['Berlin', 'Munich', 'Hamburg', 'Cologne', 'Leipzig'],
  },
  {
    code: 'IN',
    name: 'India',
    cultures: ['in'],
    cities: ['Bengaluru', 'Pune', 'Hyderabad', 'Chennai', 'Mumbai', 'Delhi'],
  },
  {
    code: 'BR',
    name: 'Brazil',
    cultures: ['pt'],
    cities: ['São Paulo', 'Rio de Janeiro', 'Belo Horizonte', 'Curitiba', 'Recife'],
  },
  {
    code: 'FR',
    name: 'France',
    cultures: ['fr', 'fr', 'fr', 'arabic'],
    cities: ['Paris', 'Lyon', 'Nantes', 'Bordeaux', 'Lille', 'Toulouse'],
  },
  {
    code: 'GB',
    name: 'United Kingdom',
    cultures: ['en', 'en', 'in'],
    cities: ['London', 'Manchester', 'Edinburgh', 'Bristol', 'Leeds'],
  },
  { code: 'NL', name: 'Netherlands', cultures: ['nl'], cities: ['Amsterdam', 'Rotterdam', 'Utrecht', 'Eindhoven'] },
  { code: 'ES', name: 'Spain', cultures: ['es'], cities: ['Madrid', 'Barcelona', 'Valencia', 'Bilbao', 'Sevilla'] },
  { code: 'CA', name: 'Canada', cultures: ['en', 'fr', 'zh'], cities: ['Toronto', 'Montréal', 'Vancouver', 'Ottawa'] },
  { code: 'PL', name: 'Poland', cultures: ['pl'], cities: ['Warsaw', 'Kraków', 'Wrocław', 'Gdańsk'] },
  { code: 'IT', name: 'Italy', cultures: ['it'], cities: ['Milan', 'Rome', 'Turin', 'Bologna'] },
  { code: 'SE', name: 'Sweden', cultures: ['nordic'], cities: ['Stockholm', 'Gothenburg', 'Malmö'] },
  { code: 'CH', name: 'Switzerland', cultures: ['de', 'fr', 'it'], cities: ['Zurich', 'Geneva', 'Lausanne'] },
  { code: 'AT', name: 'Austria', cultures: ['de'], cities: ['Vienna', 'Graz', 'Linz'] },
  { code: 'BE', name: 'Belgium', cultures: ['nl', 'fr'], cities: ['Brussels', 'Ghent', 'Antwerp'] },
  { code: 'PT', name: 'Portugal', cultures: ['pt'], cities: ['Lisbon', 'Porto', 'Braga'] },
  { code: 'IE', name: 'Ireland', cultures: ['en'], cities: ['Dublin', 'Cork', 'Galway'] },
  { code: 'DK', name: 'Denmark', cultures: ['nordic'], cities: ['Copenhagen', 'Aarhus'] },
  { code: 'NO', name: 'Norway', cultures: ['nordic'], cities: ['Oslo', 'Bergen', 'Trondheim'] },
  { code: 'FI', name: 'Finland', cultures: ['nordic'], cities: ['Helsinki', 'Tampere', 'Oulu'] },
  { code: 'CZ', name: 'Czechia', cultures: ['pl'], cities: ['Prague', 'Brno'] },
  { code: 'RO', name: 'Romania', cultures: ['it'], cities: ['Bucharest', 'Cluj-Napoca', 'Iași'] },
  { code: 'UA', name: 'Ukraine', cultures: ['cyrillic'], cities: ['Kyiv', 'Lviv', 'Kharkiv', 'Odesa'] },
  { code: 'RU', name: 'Russia', cultures: ['cyrillic'], cities: ['Moscow', 'Saint Petersburg', 'Novosibirsk'] },
  { code: 'TR', name: 'Türkiye', cultures: ['tr'], cities: ['Istanbul', 'Ankara', 'Izmir'] },
  { code: 'IL', name: 'Israel', cultures: ['en'], cities: ['Tel Aviv', 'Haifa', 'Jerusalem'] },
  { code: 'AE', name: 'United Arab Emirates', cultures: ['arabic', 'in'], cities: ['Dubai', 'Abu Dhabi'] },
  { code: 'SA', name: 'Saudi Arabia', cultures: ['arabic'], cities: ['Riyadh', 'Jeddah'] },
  { code: 'EG', name: 'Egypt', cultures: ['arabic'], cities: ['Cairo', 'Alexandria'] },
  { code: 'MA', name: 'Morocco', cultures: ['arabic', 'fr'], cities: ['Casablanca', 'Rabat', 'Marrakesh'] },
  { code: 'NG', name: 'Nigeria', cultures: ['en'], cities: ['Lagos', 'Abuja', 'Ibadan'] },
  { code: 'KE', name: 'Kenya', cultures: ['en'], cities: ['Nairobi', 'Mombasa'] },
  { code: 'ZA', name: 'South Africa', cultures: ['en'], cities: ['Cape Town', 'Johannesburg', 'Durban'] },
  { code: 'MX', name: 'Mexico', cultures: ['es'], cities: ['Mexico City', 'Guadalajara', 'Monterrey'] },
  { code: 'AR', name: 'Argentina', cultures: ['es', 'it'], cities: ['Buenos Aires', 'Córdoba', 'Rosario'] },
  { code: 'CO', name: 'Colombia', cultures: ['es'], cities: ['Bogotá', 'Medellín', 'Cali'] },
  { code: 'CL', name: 'Chile', cultures: ['es'], cities: ['Santiago', 'Valparaíso'] },
  { code: 'PE', name: 'Peru', cultures: ['es'], cities: ['Lima', 'Arequipa'] },
  { code: 'JP', name: 'Japan', cultures: ['ja'], cities: ['Tokyo', 'Osaka', 'Fukuoka', 'Kyoto'] },
  { code: 'CN', name: 'China', cultures: ['zh'], cities: ['Shanghai', 'Beijing', 'Shenzhen', 'Hangzhou'] },
  { code: 'KR', name: 'South Korea', cultures: ['ko'], cities: ['Seoul', 'Busan', 'Pangyo'] },
  { code: 'TW', name: 'Taiwan', cultures: ['zh'], cities: ['Taipei', 'Hsinchu'] },
  { code: 'SG', name: 'Singapore', cultures: ['zh', 'in', 'en'], cities: ['Singapore'] },
  { code: 'VN', name: 'Vietnam', cultures: ['zh'], cities: ['Ho Chi Minh City', 'Hanoi', 'Da Nang'] },
  { code: 'ID', name: 'Indonesia', cultures: ['en'], cities: ['Jakarta', 'Bandung', 'Yogyakarta'] },
  { code: 'PH', name: 'Philippines', cultures: ['es', 'en'], cities: ['Manila', 'Cebu'] },
  { code: 'TH', name: 'Thailand', cultures: ['en'], cities: ['Bangkok', 'Chiang Mai'] },
  { code: 'MY', name: 'Malaysia', cultures: ['zh', 'en'], cities: ['Kuala Lumpur', 'Penang'] },
  { code: 'PK', name: 'Pakistan', cultures: ['in'], cities: ['Lahore', 'Karachi', 'Islamabad'] },
  { code: 'BD', name: 'Bangladesh', cultures: ['in'], cities: ['Dhaka', 'Chittagong'] },
  { code: 'AU', name: 'Australia', cultures: ['en'], cities: ['Sydney', 'Melbourne', 'Brisbane', 'Perth'] },
  { code: 'NZ', name: 'New Zealand', cultures: ['en'], cities: ['Auckland', 'Wellington'] },
  { code: 'GR', name: 'Greece', cultures: ['it'], cities: ['Athens', 'Thessaloniki'] },
  { code: 'HU', name: 'Hungary', cultures: ['pl'], cities: ['Budapest', 'Debrecen'] },
];

/** Cultures used when the location is empty. */
export const defaultCultures: readonly Culture[] = ['en', 'en', 'in', 'de', 'pt', 'fr', 'es', 'zh', 'cyrillic'];

/** Words for logins and handles (lower case, a to z). */
export const loginWords: readonly string[] = [
  'pixel',
  'byte',
  'cloud',
  'delta',
  'echo',
  'flux',
  'grid',
  'hex',
  'iron',
  'jolt',
  'kilo',
  'lambda',
  'mono',
  'nova',
  'orbit',
  'pulse',
  'quark',
  'rust',
  'sigma',
  'tango',
  'ultra',
  'vector',
  'wave',
  'xeno',
  'yarn',
  'zen',
  'cedar',
  'maple',
  'river',
  'stone',
  'amber',
  'cobalt',
  'coral',
  'ember',
  'frost',
  'harbor',
  'indigo',
  'juniper',
  'lumen',
];

/** The roles of the configuration (model §4.8): starting tags, plus automation and growth (fiche 23). */
export const roleTags: readonly { key: string; label: string }[] = [
  { key: 'founder', label: 'Founder' },
  { key: 'cto', label: 'CTO' },
  { key: 'backend', label: 'Backend developer' },
  { key: 'fullstack', label: 'Full-stack developer' },
  { key: 'devops', label: 'DevOps' },
  { key: 'data', label: 'Data' },
  { key: 'marketing', label: 'Marketing' },
  { key: 'agency', label: 'Agency' },
  { key: 'student', label: 'Student' },
  { key: 'automation', label: 'Automation' },
  { key: 'growth', label: 'Growth' },
];

/** The signals of the configuration (model §4.8, the four suggested signals, #86). */
export const signals: readonly { key: string; label: string; description: string }[] = [
  { key: 'decision_maker', label: 'Decision maker', description: 'Can choose or buy a tool for the team.' },
  {
    key: 'expressed_need',
    label: 'Expressed need',
    description: 'Wrote publicly about the problem the product solves.',
  },
  { key: 'alternative_star', label: 'Recent star on an alternative', description: 'Recently starred a similar tool.' },
  { key: 'blog_or_talks', label: 'Blog or talks', description: 'Writes a blog or gives talks.' },
];

export const roleTitles: Readonly<Record<string, string>> = {
  founder: 'Founder',
  cto: 'CTO',
  backend: 'Backend engineer',
  fullstack: 'Full-stack developer',
  devops: 'DevOps engineer',
  data: 'Data engineer',
  marketing: 'Marketing lead',
  agency: 'Agency developer',
  student: 'CS student',
  automation: 'Automation engineer',
  growth: 'Growth engineer',
  unknown: 'Developer',
};

export const stacks: Readonly<Record<string, string[]>> = {
  founder: ['TypeScript', 'Postgres', 'payments API', 'React'],
  cto: ['Go', 'Kubernetes', 'Postgres', 'Terraform'],
  backend: ['Go', 'Python', 'Postgres', 'Redis', 'gRPC'],
  fullstack: ['TypeScript', 'React', 'Postgres', 'GraphQL'],
  devops: ['Kubernetes', 'Terraform', 'Ansible', 'Prometheus'],
  data: ['Python', 'SQL', 'DuckDB', 'Spark'],
  marketing: ['SQL', 'analytics', 'CMS'],
  agency: ['PHP', 'Vue', 'CSS'],
  student: ['Python', 'Java', 'C'],
  automation: ['Python', 'REST APIs', 'webhooks', 'cron', 'Bash'],
  growth: ['SQL', 'Python', 'A/B testing', 'analytics'],
  unknown: ['JavaScript'],
};

export const githubLanguages: readonly string[] = [
  'TypeScript',
  'JavaScript',
  'Python',
  'Go',
  'Rust',
  'Java',
  'Ruby',
  'PHP',
  'C#',
  'Kotlin',
  'Swift',
  'Elixir',
  'Shell',
  'HCL',
  'Scala',
  'Dart',
  'C++',
];

/** Bios: `{title}` and `{stack}` are filled in; some carry an emoji. */
export const bioTemplates: readonly string[] = [
  '{title}. Building things with {stack}.',
  '{title} | {stack} | coffee ☕',
  '{title}, mostly {stack}. Opinions are my own.',
  'I automate boring things. {title}. 🛠️',
  '{title} — open source enthusiast 🚀',
  '{title}. Shipping small tools with {stack}.',
  'Développeur passionné, {stack}. 🇫🇷',
  '{title} · {stack} · 🌍 remote',
  'Entwickler aus Leidenschaft. {stack}.',
  'Desarrollador, {stack}. 🌱',
  'Desenvolvedor, {stack} e muito café.',
];

/** Fictitious members of the instance (fiche 23: two members, `en` and `fr`). */
export const memberNames: readonly { name: string; email: string; locale: 'en' | 'fr' }[] = [
  { name: 'Jordan Ellis', email: 'jordan.ellis@example.com', locale: 'en' },
  { name: 'Camille Laurent', email: 'camille.laurent@example.com', locale: 'fr' },
];

export const noteBodies: readonly string[] = [
  'Met at a meetup, interested in a trial for the ops team.',
  'Asked about self-hosting on the forum. Follow up next month.',
  'Wrote a long post about their workflow, worth reading: https://notes.example/workflow',
  'Contact for the partnership: partner.desk@example.com',
  'Already a customer of the paid plan, happy so far.',
  'Not a fit for now, small side project.',
  'À relancer après leur levée de fonds.',
];

export const labels: readonly string[] = ['hot-lead', 'follow-up', 'customer', 'partner', 'not-now'];

export const filterNames: readonly string[] = [
  'Decision makers in SaaS',
  'Automation people in Europe',
  'Large companies',
  'Students (old tag)',
  'Established companies',
];

export const pageTitles: readonly string[] = ['about', 'team', 'blog', 'talks', 'cv', 'now'];
