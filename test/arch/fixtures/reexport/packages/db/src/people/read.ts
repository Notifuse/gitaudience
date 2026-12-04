// A read.ts that re-exports a write: would let any module write people.
export { peopleWrite } from './write.js';
