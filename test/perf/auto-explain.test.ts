import { expect, it } from 'vitest';
import { autoExplainPlans } from './plans.js';

it('T02.5 reads nested auto_explain JSON plans, including braces in SQL and CONTEXT after the plan', () => {
  const one = {
    'Query Text': 'DELETE FROM ONLY public.notes WHERE body = \'{"x": "}"}\'',
    Plan: { 'Node Type': 'ModifyTable', Plans: [{ 'Node Type': 'Index Scan', 'Index Name': 'notes_person_id' }] },
  };
  const two = { 'Query Text': 'DELETE FROM public.people WHERE id = 1', Plan: { 'Node Type': 'ModifyTable' } };
  const log = `2026-11-20 08:00:00 LOG: duration: 2 ms plan:\n${JSON.stringify(one, null, 2)}\nCONTEXT: SQL statement\n2026-11-20 08:00:01 LOG: duration: 1 ms plan:\n${JSON.stringify(two, null, 2)}\n`;
  expect(autoExplainPlans(log)).toEqual([one, two]);
});
