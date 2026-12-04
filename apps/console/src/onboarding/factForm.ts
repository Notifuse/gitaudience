import { type FactType, hasOptions, labelForm } from '@gitaudience/shared';

export function factFormState(input: {
  label: string;
  nameTouched: boolean;
  factKey: string | null;
  facts: readonly { key: string; label: string }[];
  type: FactType;
  values: readonly { label: string }[];
}): {
  nameEmpty: boolean;
  nameMissing: boolean;
  nameInvalid: boolean;
  duplicateLabel: boolean;
  valueInvalid: boolean[];
  noValue: boolean;
  saveDisabled: boolean;
} {
  const nameEmpty = input.label.trim() === '';
  const form = labelForm(input.label);
  const duplicateLabel =
    form !== '' && input.facts.some((fact) => fact.key !== input.factKey && labelForm(fact.label) === form);
  const choice = hasOptions(input.type);
  const forms = input.values.map((value) => labelForm(value.label));
  const valueInvalid = forms.map((value, index) => value === '' || forms.indexOf(value) < index);
  const noValue = choice && input.values.length === 0;
  const nameMissing = nameEmpty && input.nameTouched;
  return {
    nameEmpty,
    nameMissing,
    nameInvalid: nameMissing || duplicateLabel,
    duplicateLabel,
    valueInvalid: choice ? valueInvalid : valueInvalid.map(() => false),
    noValue,
    saveDisabled: duplicateLabel || (choice && (noValue || valueInvalid.some(Boolean))),
  };
}
