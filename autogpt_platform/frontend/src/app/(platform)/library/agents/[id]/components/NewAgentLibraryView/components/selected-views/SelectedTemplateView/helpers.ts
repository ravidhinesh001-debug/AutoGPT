import type { LibraryAgent } from "@/app/api/__generated__/models/libraryAgent";
import {
  type CredentialFieldSchema,
  type StepInputs,
  findOwnCredentialProvider,
  getStepCredentialChoice,
  toCredentialsInput,
} from "@/components/contextual/CredentialsInput/components/CredentialsGroupedView/node-credentials";
import type { CredentialsMetaInput } from "@/lib/autogpt-server-api/types";
import type { CredentialsProvidersContextType } from "@/providers/agent-credentials/credentials-provider";

// An absent field may inherit a step key. A provider choice can pick its
// only key, while an explicit undefined means the user chose no key.
export type CredentialDraft = Record<
  string,
  CredentialsMetaInput | { provider: string } | undefined
>;

export function getTemplateFields(
  schema: LibraryAgent["credentials_input_schema"] | undefined,
  draft: CredentialDraft,
) {
  const fields = (schema?.properties ?? {}) as Record<
    string,
    CredentialFieldSchema & { default?: CredentialsMetaInput }
  >;
  const required = (schema?.required as string[] | undefined) ?? [];
  // The server validates removed keys on single-provider fields.
  const requiredChoices = required.filter(
    (key) => (fields[key]?.credentials_provider?.length ?? 0) > 1,
  );
  const awaitingStepKeys = requiredChoices.filter(
    (key) => !Object.hasOwn(draft, key) && !fields[key]?.default,
  );
  return { fields, required, requiredChoices, awaitingStepKeys };
}

type Args = ReturnType<typeof getTemplateFields> & {
  draft: CredentialDraft;
  stored?: Record<string, CredentialsMetaInput>;
  nodeCredentials: CredentialsMetaInput[];
  stepInputs?: StepInputs;
  providers: CredentialsProvidersContextType | null;
};

export function fallbackProviderFor(
  choice: CredentialDraft[string],
  field: CredentialFieldSchema,
  providers: Args["providers"],
  waitForChoice: boolean,
) {
  if (choice) return choice.provider;
  // Mounting the picker can immediately select its only key.
  if (waitForChoice) return undefined;
  return field && findOwnCredentialProvider(field, providers);
}

function templateStepChoice(
  field: CredentialFieldSchema,
  bindings: ReturnType<StepInputs["get"]>,
  providers: Args["providers"],
  nodeCredentials: CredentialsMetaInput[],
) {
  // Older graph responses don't identify which steps belong to this field.
  // Never infer a shared override from a flat list of saved keys.
  if (!bindings) return nodeCredentials.length ? "incomplete" : undefined;
  const required = bindings.filter((input) => input.required);
  if (!required.length) return "incomplete";
  const keys: CredentialsMetaInput[] = [];
  for (const { credential } of required) {
    if (!credential || !getStepCredentialChoice(field, [credential], providers))
      return bindings.some((input) => input.credential)
        ? "incomplete"
        : undefined;
    keys.push(credential);
  }
  // A field-wide override would also fill optional inputs.
  return required.length === bindings.length
    ? getStepCredentialChoice(field, keys, providers)
    : "per-step";
}

export function getTemplateCredentials({
  draft,
  stored,
  fields,
  required,
  requiredChoices,
  awaitingStepKeys,
  nodeCredentials,
  stepInputs,
  providers,
}: Args) {
  const credentials: Record<string, CredentialsMetaInput> = {};
  const unfilled: Record<string, undefined> = {};
  const clearedFields = new Set<string>();
  for (const [key, value] of Object.entries(draft)) {
    if (value && "id" in value) {
      credentials[key] = value;
    } else {
      unfilled[key] = undefined;
      if (value === undefined) clearedFields.add(key);
    }
  }

  // Display and run with a shared step key without saving it to the preset.
  const runCredentials = { ...credentials };
  const usesStepKeys = new Set<string>();
  const incompleteFields = new Set<string>();
  for (const key of awaitingStepKeys) {
    const saved = templateStepChoice(
      fields[key],
      stepInputs?.get(key),
      providers,
      nodeCredentials,
    );
    // An override would replace every step's key.
    if (saved === "per-step") usesStepKeys.add(key);
    else if (saved === "incomplete") incompleteFields.add(key);
    else if (saved) runCredentials[key] = toCredentialsInput(saved);
  }

  // Execution merges overrides into the stored preset. Omitting a cleared
  // optional key would silently reuse it until the clear is saved.
  const needsCredentialSave = Object.keys(unfilled).some(
    (key) => !!stored?.[key] && !required.includes(key),
  );
  const displayedCredentials = { ...runCredentials, ...unfilled };
  const stepKeysChanged = [...usesStepKeys].some((key) => !!stored?.[key]);
  const canStart =
    !stepKeysChanged &&
    !needsCredentialSave &&
    requiredChoices.every((key) => {
      if (usesStepKeys.has(key)) return true;
      const field = fields[key];
      const value = Object.hasOwn(displayedCredentials, key)
        ? displayedCredentials[key]
        : field.default;
      return (
        !!value?.id && field.credentials_provider?.includes(value.provider)
      );
    });

  return {
    credentials,
    runCredentials,
    displayedCredentials,
    clearedFields,
    usesStepKeys,
    stepKeysChanged,
    incompleteFields,
    needsCredentialSave,
    canStart,
  };
}
