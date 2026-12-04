import { describe, expect, it } from 'vitest';
import {
  apiEnvSchema,
  demoApiEnvSchema,
  demoWorkerEnvSchema,
  InvalidEnvError,
  isDemoModeEnv,
  loginLinkEnvSchema,
  migrateEnvSchema,
  parseEnv,
  workerEnvSchema,
} from './env.js';

const smtp = {
  SMTP_HOST: 'smtp.example.test',
  SMTP_PORT: '587',
  SMTP_USERNAME: 'user',
  SMTP_PASSWORD: 'pass',
  SMTP_FROM_EMAIL: 'noreply@example.test',
  SMTP_FROM_NAME: 'GitAudience',
  SMTP_USE_TLS: 'true',
};

const api = {
  DATABASE_URL: 'postgres://gitaudience:pw@localhost:5432/gitaudience',
  PUBLIC_URL: 'https://audience.example.test',
  ROOT_EMAIL: 'Owner@Example.test',
  SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
  ...smtp,
};

const worker = {
  DATABASE_URL: 'postgres://gitaudience:pw@localhost:5432/gitaudience',
  PUBLIC_URL: 'https://audience.example.test',
  SECRET_KEY: Buffer.alloc(32, 9).toString('base64'),
  ...smtp,
};

describe('environment schemas', () => {
  it('parses the api variables and lowercases ROOT_EMAIL', () => {
    const env = parseEnv(apiEnvSchema, api);
    expect(env.ROOT_EMAIL).toBe('owner@example.test');
    expect(env.SMTP_PORT).toBe(587);
    expect(env.SMTP_USE_TLS).toBe(true);
    expect(env.TRUST_PROXY).toBe(0);
  });

  it('T00.1/T00.2 API and worker validate the same master key at their boundary', () => {
    expect(parseEnv(apiEnvSchema, api).SECRET_KEY).toBe(api.SECRET_KEY);
    expect(parseEnv(workerEnvSchema, { ...worker, SECRET_KEY: api.SECRET_KEY }).SECRET_KEY).toBe(api.SECRET_KEY);
    expect(() => parseEnv(apiEnvSchema, { ...api, SECRET_KEY: 'leak' })).toThrow(/SECRET_KEY/);
    expect(() => parseEnv(workerEnvSchema, { ...worker, SECRET_KEY: 'leak' })).toThrow(/SECRET_KEY/);
  });

  it('T00.14 encodes structured PostgreSQL credentials and rejects conflicting configuration', () => {
    const password = 'p@:/?#%$ with spaces';
    const settings = {
      PGHOST: 'postgres',
      PGPORT: '5432',
      PGUSER: 'gitaudience',
      PGDATABASE: 'gitaudience',
      POSTGRES_PASSWORD: password,
    };
    const env = parseEnv(apiEnvSchema, { ...api, DATABASE_URL: undefined, ...settings });
    expect(decodeURIComponent(new URL(env.DATABASE_URL).password)).toBe(password);
    expect(env).not.toHaveProperty('POSTGRES_PASSWORD');
    expect(() => parseEnv(apiEnvSchema, { ...api, ...settings })).toThrow(/DATABASE_URL/);
    expect(() => parseEnv(apiEnvSchema, { ...api, DATABASE_URL: undefined, PGHOST: 'postgres' })).toThrow(/PGUSER/);
  });

  it('T22.9 RELEASE_CHECK_ENABLED of the api: true by default (absent or empty), true or false, anything else refused with its name; ignored by worker and demo (#88, #153)', () => {
    expect(parseEnv(apiEnvSchema, api).RELEASE_CHECK_ENABLED).toBe(true);
    expect(parseEnv(apiEnvSchema, { ...api, RELEASE_CHECK_ENABLED: '' }).RELEASE_CHECK_ENABLED).toBe(true);
    expect(parseEnv(apiEnvSchema, { ...api, RELEASE_CHECK_ENABLED: 'true' }).RELEASE_CHECK_ENABLED).toBe(true);
    expect(parseEnv(apiEnvSchema, { ...api, RELEASE_CHECK_ENABLED: 'false' }).RELEASE_CHECK_ENABLED).toBe(false);
    for (const value of ['no', '0', 'off', 'FALSE']) {
      expect(() => parseEnv(apiEnvSchema, { ...api, RELEASE_CHECK_ENABLED: value }), value).toThrow(
        /RELEASE_CHECK_ENABLED/,
      );
    }
    expect('RELEASE_CHECK_ENABLED' in parseEnv(workerEnvSchema, worker)).toBe(false);
  });

  it('names every missing variable without printing values', () => {
    expect(() => parseEnv(apiEnvSchema, { ...api, SECRET_KEY: undefined, SMTP_HOST: '' })).toThrow(
      /SECRET_KEY[\s\S]*SMTP_HOST|SMTP_HOST[\s\S]*SECRET_KEY/,
    );
    const error = (() => {
      try {
        parseEnv(workerEnvSchema, { ...worker, SECRET_KEY: undefined });
        return undefined;
      } catch (caught) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(InvalidEnvError);
    expect(String(error)).toContain('SECRET_KEY');
    expect(String(error)).not.toContain('pw@');
  });

  it('refuses SMTP_USE_TLS values other than true or false', () => {
    expect(() => parseEnv(apiEnvSchema, { ...api, SMTP_USE_TLS: 'yes' })).toThrow(/SMTP_USE_TLS/);
  });

  it.each([
    ['not base64', 'session-secret-not-base64!!'],
    ['31 bytes', Buffer.alloc(31, 3).toString('base64')],
    ['33 bytes', Buffer.alloc(33, 3).toString('base64')],
    ['no padding', Buffer.alloc(32, 3).toString('base64').replace(/=+$/, '')],
    ['url-safe alphabet', Buffer.alloc(32, 255).toString('base64url')],
    [
      'stray character',
      `${Buffer.alloc(32, 3).toString('base64').slice(0, 20)}*${Buffer.alloc(32, 3).toString('base64').slice(20)}`,
    ],
  ])('refuses a SECRET_KEY that is not 32 bytes in base64 (%s), without printing it', (_label, value) => {
    for (const [schema, name, source] of [
      [apiEnvSchema, 'SECRET_KEY', api],
      [workerEnvSchema, 'SECRET_KEY', worker],
    ] as const) {
      let error: unknown;
      try {
        parseEnv(schema, { ...source, [name]: value });
      } catch (caught) {
        error = caught;
      }
      expect(error, name).toBeInstanceOf(InvalidEnvError);
      expect((error as InvalidEnvError).variables).toEqual([name]);
      expect(String(error)).not.toContain(value);
    }
  });

  it('accepts SMTP without authentication and fills the defaults', () => {
    const env = parseEnv(apiEnvSchema, {
      ...api,
      SMTP_USERNAME: undefined,
      SMTP_PASSWORD: '',
      SMTP_FROM_NAME: undefined,
      SMTP_USE_TLS: undefined,
    });
    expect(env.SMTP_USERNAME).toBeUndefined();
    expect(env.SMTP_PASSWORD).toBeUndefined();
    expect(env.SMTP_FROM_NAME).toBe('GitAudience');
    expect(env.SMTP_USE_TLS).toBe(true);
    expect(env.PORT).toBe(3000);
    expect(env.TRUST_PROXY).toBe(0);
  });

  it.each([
    ['SMTP_USERNAME', 'SMTP_PASSWORD'],
    ['SMTP_PASSWORD', 'SMTP_USERNAME'],
  ])('refuses %s without %s, without printing it', (given, missing) => {
    for (const [schema, source] of [
      [apiEnvSchema, api],
      [workerEnvSchema, worker],
    ] as const) {
      let error: unknown;
      try {
        parseEnv(schema, { ...source, [missing]: undefined, [given]: 'only-one-value' });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(InvalidEnvError);
      expect((error as InvalidEnvError).variables).toEqual([missing]);
      expect(String(error)).not.toContain('only-one-value');
    }
  });

  it('migrate only needs DATABASE_URL', () => {
    expect(parseEnv(migrateEnvSchema, { DATABASE_URL: api.DATABASE_URL }).DATABASE_URL).toBe(api.DATABASE_URL);
  });
});

describe('LOG_LEVEL (fiche 00)', () => {
  const processes = [
    ['migrate', migrateEnvSchema, { DATABASE_URL: api.DATABASE_URL }],
    ['api', apiEnvSchema, api],
    ['worker', workerEnvSchema, worker],
  ] as const;
  const levels = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

  it.each(processes)('T00.14 %s: LOG_LEVEL is info when absent or empty', (_name, schema, source) => {
    expect(parseEnv(schema, { ...source }).LOG_LEVEL).toBe('info');
    expect(parseEnv(schema, { ...source, LOG_LEVEL: '' }).LOG_LEVEL).toBe('info');
  });

  it.each(processes)('T00.14 %s: LOG_LEVEL accepts the seven levels, silent included', (_name, schema, source) => {
    for (const level of levels) expect(parseEnv(schema, { ...source, LOG_LEVEL: level }).LOG_LEVEL).toBe(level);
  });

  it.each(processes)('T00.14 %s: any other LOG_LEVEL is refused, named without its value', (_name, schema, source) => {
    for (const value of ['verbose-level-x', 'INFO', 'warning']) {
      let error: unknown;
      try {
        parseEnv(schema, { ...source, LOG_LEVEL: value });
      } catch (caught) {
        error = caught;
      }
      expect(error, value).toBeInstanceOf(InvalidEnvError);
      expect((error as InvalidEnvError).variables).toEqual(['LOG_LEVEL']);
      expect(String(error)).not.toContain(value);
    }
  });
});

describe('PUBLIC_URL (fiche 00, #83)', () => {
  const processes = [
    ['api', apiEnvSchema, api],
    ['worker', workerEnvSchema, worker],
    [
      'login-link',
      loginLinkEnvSchema,
      { DATABASE_URL: api.DATABASE_URL, PUBLIC_URL: api.PUBLIC_URL, SECRET_KEY: api.SECRET_KEY },
    ],
  ] as const;

  it.each(processes)(
    'T00.16 %s: https, and http for localhost or 127.0.0.1 only, with or without a port',
    (_name, schema, source) => {
      for (const value of [
        'https://audience.example.test',
        'https://audience.example.test:8443/',
        'http://localhost',
        'http://localhost:3000',
        'http://127.0.0.1:5173',
      ]) {
        expect(parseEnv(schema, { ...source, PUBLIC_URL: value }).PUBLIC_URL, value).toBe(value);
      }
    },
  );

  it.each(processes)(
    'T00.16 %s: http for any other host is refused, named without its value',
    (_name, schema, source) => {
      for (const value of [
        'http://audience.example.test',
        'http://[::1]:3000',
        'http://192.168.1.20:3000',
        'http://localhost.example.test',
        'ftp://audience.example.test',
      ]) {
        let error: unknown;
        try {
          parseEnv(schema, { ...source, PUBLIC_URL: value });
        } catch (caught) {
          error = caught;
        }
        expect(error, value).toBeInstanceOf(InvalidEnvError);
        // Checked by the line above: the error is an InvalidEnvError.
        const invalid = error as InvalidEnvError;
        expect(invalid.variables).toEqual(['PUBLIC_URL']);
        expect(String(invalid.message)).toContain('PUBLIC_URL');
        expect(String(invalid.message)).toContain('https');
        expect(String(invalid.message)).not.toContain(value.replace(/^\w+:\/\//, ''));
      }
    },
  );
});

describe('GITHUB_URL and GITHUB_API_URL (fiche 00, #85)', () => {
  /** The variable, how its process reads it, and its default. */
  const variables: ReadonlyArray<readonly [string, (source: Record<string, string>) => string, string]> = [
    ['GITHUB_URL', (source) => parseEnv(apiEnvSchema, { ...api, ...source }).GITHUB_URL, 'https://github.com'],
    [
      'GITHUB_API_URL',
      (source) => parseEnv(workerEnvSchema, { ...worker, ...source }).GITHUB_API_URL,
      'https://api.github.com',
    ],
  ];

  it.each(variables)('T00.18 %s: github.com by default', (name, read, fallback) => {
    expect(read({})).toBe(fallback);
    expect(read({ [name]: '' })).toBe(fallback);
  });

  it.each(variables)(
    'T00.18 %s: https to any host, http to localhost, 127.0.0.1, *.localhost, *.test and fake-github, with or without a port',
    (name, read) => {
      for (const value of [
        'https://ghe.example.com',
        'https://ghe.example.com:8443/api/v3',
        'http://localhost',
        'http://localhost:55010',
        'http://127.0.0.1:4010',
        'http://fake.localhost:8080',
        'http://github.test',
        'http://fake-github:4010',
        'http://fake-github',
      ]) {
        expect(read({ [name]: value }), value).toBe(value);
      }
    },
  );

  it.each(variables)(
    'T00.18 %s: http to any other host, credentials and other protocols are refused, named without the value',
    (name, read) => {
      for (const value of [
        'http://github.com',
        'http://127.0.0.1.evil.example',
        'http://[::1]:3000',
        'http://192.168.1.20:3000',
        'http://localhost.evil.example',
        'http://xtest',
        'http://evil.example/.test',
        'http://localhost@evil.example',
        'https://user:pass@ghe.example.com',
        'http://user@localhost:55010',
        'file:///etc/passwd',
        'ftp://github.test',
        'not a url',
      ]) {
        let error: unknown;
        try {
          read({ [name]: value });
        } catch (caught) {
          error = caught;
        }
        expect(error, value).toBeInstanceOf(InvalidEnvError);
        // Checked by the line above: the error is an InvalidEnvError.
        const invalid = error as InvalidEnvError;
        expect(invalid.variables).toEqual([name]);
        expect(invalid.message).toContain(name);
        expect(invalid.message).not.toContain(value.replace(/^\w+:\/\//, ''));
      }
    },
  );
});

describe('check service endpoint is not configurable (fiche 00, fiche 26, #119, #138)', () => {
  const processes = [
    ['api', apiEnvSchema, api],
    ['worker', workerEnvSchema, worker],
    ['demo api', demoApiEnvSchema, { DATABASE_URL: api.DATABASE_URL, PUBLIC_URL: api.PUBLIC_URL, DEMO_MODE: 'true' }],
    [
      'demo worker',
      demoWorkerEnvSchema,
      { DATABASE_URL: worker.DATABASE_URL, PUBLIC_URL: worker.PUBLIC_URL, DEMO_MODE: 'true' },
    ],
  ] as const;

  it.each(processes)(
    'T00.19 %s: no CHECK_TARGET variable exists; any CHECK_TARGET value (dev, a URL) is ignored',
    (_name, schema, source) => {
      for (const value of ['dev', 'prod', 'https://evil.example', 'http://localhost:4020', '']) {
        const env = parseEnv(schema, { ...source, CHECK_TARGET: value });
        expect('CHECK_TARGET' in env, value).toBe(false);
      }
    },
  );

  it.each(processes)(
    'T00.19 %s: CHECK_SERVICE_URL and CHECK_PUBLIC_URL in env are ignored',
    (_name, schema, source) => {
      const env = parseEnv(schema, {
        ...source,
        CHECK_SERVICE_URL: 'https://evil.example',
        CHECK_PUBLIC_URL: 'https://evil.example',
      });
      expect('CHECK_SERVICE_URL' in env).toBe(false);
      expect('CHECK_PUBLIC_URL' in env).toBe(false);
    },
  );
});

describe('DEMO_MODE environment schemas (fiche 00, fiche 23)', () => {
  it('detects DEMO_MODE=true/false and refuses invalid values without printing them', () => {
    expect(isDemoModeEnv({})).toBe(false);
    expect(isDemoModeEnv({ DEMO_MODE: '' })).toBe(false);
    expect(isDemoModeEnv({ DEMO_MODE: 'false' })).toBe(false);
    expect(isDemoModeEnv({ DEMO_MODE: 'true' })).toBe(true);
    expect(() => isDemoModeEnv({ DEMO_MODE: 'yes' })).toThrow(/DEMO_MODE/);
  });

  it('demoApiEnvSchema requires only DATABASE_URL, PUBLIC_URL and DEMO_MODE=true', () => {
    const env = parseEnv(demoApiEnvSchema, {
      DATABASE_URL: api.DATABASE_URL,
      PUBLIC_URL: api.PUBLIC_URL,
      DEMO_MODE: 'true',
    });
    expect(env.DEMO_MODE).toBe(true);
    expect('SECRET_KEY' in env).toBe(false);
    expect(() =>
      parseEnv(demoApiEnvSchema, {
        DATABASE_URL: api.DATABASE_URL,
        PUBLIC_URL: api.PUBLIC_URL,
        DEMO_MODE: 'true',
        SECRET_KEY: api.SECRET_KEY,
      }),
    ).toThrow(/SECRET_KEY/);
  });

  it('demoWorkerEnvSchema defaults DEMO_SEED=1 and DEMO_RESET_CRON and refuses SECRET_KEY', () => {
    const env = parseEnv(demoWorkerEnvSchema, {
      DATABASE_URL: worker.DATABASE_URL,
      PUBLIC_URL: worker.PUBLIC_URL,
      DEMO_MODE: 'true',
    });
    expect(env.DEMO_MODE).toBe(true);
    expect(env.DEMO_SEED).toBe(1);
    expect(env.DEMO_RESET_CRON).toBe('0 4 * * *');
    expect('SECRET_KEY' in env).toBe(false);

    let error: unknown;
    try {
      parseEnv(demoWorkerEnvSchema, {
        DATABASE_URL: worker.DATABASE_URL,
        PUBLIC_URL: worker.PUBLIC_URL,
        DEMO_MODE: 'true',
        SECRET_KEY: worker.SECRET_KEY,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(InvalidEnvError);
    expect((error as InvalidEnvError).variables).toEqual(['SECRET_KEY']);
    expect(String(error)).not.toContain(worker.SECRET_KEY);
  });
});
