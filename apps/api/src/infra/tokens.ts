/** Injection tokens of the infrastructure (explicit tokens: no decorator metadata). */
export const ENV = Symbol('ENV');
export const PROCESS_KIND = Symbol('PROCESS_KIND');
export const CLOCK = Symbol('CLOCK');
export const DB_POOL = Symbol('DB_POOL');
export const DB = Symbol('DB');
export const JOB_BOSS = Symbol('JOB_BOSS');
export const SECRET_KEY = Symbol('SECRET_KEY');
export const CHECK_ENDPOINT = Symbol('CHECK_ENDPOINT');
export const DEMO_MODE = Symbol('DEMO_MODE');

/** The two long-running processes built from the same sources (fiche 00). */
export type ProcessKind = 'api' | 'worker';

/** The delay of the requests to GitHub, in ms (#90 (8)); 60 s by default, shorter in the tests. */
export const GITHUB_REQUEST_TIMEOUT_MS = Symbol('GITHUB_REQUEST_TIMEOUT_MS');
