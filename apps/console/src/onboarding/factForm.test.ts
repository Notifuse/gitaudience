import { describe, expect, it } from 'vitest';
import { factFormState } from './factForm.js';

const facts = [{ key: 'roles', label: 'Roles' }];

describe('the window of a fact signals an invalid name or value at once (revue du lot 4, point 15)', () => {
  it('an empty name leaves « Ajouter » active and shows its error once tried or cleared', () => {
    const fresh = factFormState({ label: '', nameTouched: false, factKey: null, facts, type: 'bool', values: [] });
    expect(fresh).toMatchObject({ nameEmpty: true, saveDisabled: false, nameInvalid: false, nameMissing: false });
    const cleared = factFormState({ label: '  ', nameTouched: true, factKey: null, facts, type: 'bool', values: [] });
    expect(cleared).toMatchObject({ nameEmpty: true, saveDisabled: false, nameInvalid: true, nameMissing: true });
    const duplicate = factFormState({
      label: 'roles',
      nameTouched: true,
      factKey: null,
      facts,
      type: 'bool',
      values: [],
    });
    expect(duplicate).toMatchObject({ nameEmpty: false, saveDisabled: true, nameInvalid: true, nameMissing: false });
    const named = factFormState({ label: 'Hiring', nameTouched: true, factKey: null, facts, type: 'bool', values: [] });
    expect(named).toMatchObject({ nameEmpty: false, saveDisabled: false, nameInvalid: false });
  });

  it('an empty value and a duplicate value are outlined in red, and disable « Enregistrer »', () => {
    const state = factFormState({
      label: 'Size',
      nameTouched: false,
      factKey: 'size',
      facts,
      type: 'choice',
      values: [{ label: 'Small' }, { label: '' }, { label: 'small' }],
    });
    expect(state.valueInvalid).toEqual([false, true, true]);
    expect(state.saveDisabled).toBe(true);
    const none = factFormState({
      label: 'Size',
      nameTouched: false,
      factKey: 'size',
      facts,
      type: 'choice',
      values: [],
    });
    expect(none).toMatchObject({ noValue: true, saveDisabled: true });
    const bool = factFormState({
      label: 'Size',
      nameTouched: false,
      factKey: 'size',
      facts,
      type: 'bool',
      values: [{ label: '' }],
    });
    expect(bool.saveDisabled).toBe(false);
  });
});
