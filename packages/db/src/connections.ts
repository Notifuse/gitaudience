export type ConnectionProfile = 'api' | 'worker' | 'migrate' | 'seed';

/** Settings belong to every new connection, since all processes share one role. */
export function connectionOptions(profile: ConnectionProfile, readOnly = false): string {
  const statement = profile === 'api' ? '5s' : profile === 'worker' ? '2min' : '0';
  const idle = profile === 'api' ? '30s' : '5min';
  return `-c statement_timeout=${statement} -c idle_in_transaction_session_timeout=${idle}${readOnly ? ' -c default_transaction_read_only=on' : ''}`;
}

/** pg gives URL options precedence over PoolConfig.options; compose them in the URL itself. */
export function profileConnectionString(value: string, profile: ConnectionProfile, readOnly = false): string {
  const url = new URL(value);
  url.searchParams.set(
    'options',
    `${url.searchParams.get('options') ?? ''} ${connectionOptions(profile, readOnly)}`.trim(),
  );
  return url.toString();
}
