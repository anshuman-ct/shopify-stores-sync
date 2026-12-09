// Turns metaobject and metafield definitions into diffable entries, so schema
// changes (fields added/removed, type, validations, access, capabilities) show
// in the same red/green diff as values. Pure, so it can be unit-tested.
import type { Entry } from "./metaobject-diff.ts";

type Enabled = { enabled: boolean } | null;
type Validation = { name: string; value: string | null };

export type MetaobjectDefinitionNode = {
  id: string;
  type: string;
  name: string;
  description: string | null;
  displayNameKey: string | null;
  access: { admin: string; storefront: string };
  capabilities: Record<string, Enabled>;
  fieldDefinitions: {
    key: string;
    name: string;
    description: string | null;
    required: boolean;
    type: { name: string };
    validations: Validation[];
  }[];
};

export type MetafieldDefinitionNode = {
  namespace: string;
  key: string;
  name: string;
  description: string | null;
  ownerType: string;
  type: { name: string };
  validations: Validation[];
  pinnedPosition: number | null;
  access: { admin: string; storefront: string; customerAccount: string };
  capabilities: Record<string, Enabled>;
};

// Reference validations (e.g. metaobject_definition_id) hold store-specific GIDs; compare by type instead.
function mapDefinitionIds(value: string | null, idToType: Map<string, string>) {
  return value?.replace(
    /gid:\/\/shopify\/MetaobjectDefinition\/\d+/g,
    (gid) => `MetaobjectDefinition:${idToType.get(gid) ?? gid}`,
  ) ?? null;
}

function addCommon(
  fields: Record<string, string | null>,
  access: Record<string, string>,
  capabilities: Record<string, Enabled>,
) {
  for (const [k, v] of Object.entries(access)) fields[`access.${k}`] = v;
  for (const [k, v] of Object.entries(capabilities)) {
    if (v) fields[`capability.${k}`] = String(v.enabled);
  }
}

export function definitionEntries(
  metaobjects: MetaobjectDefinitionNode[],
  metafields: MetafieldDefinitionNode[],
): Entry[] {
  const idToType = new Map(metaobjects.map((d) => [d.id, d.type]));
  const entries: Entry[] = [];

  for (const d of metaobjects) {
    const fields: Record<string, string | null> = {
      name: d.name,
      description: d.description,
      displayNameKey: d.displayNameKey,
      fieldOrder: JSON.stringify(d.fieldDefinitions.map((f) => f.key)),
    };
    addCommon(fields, d.access, d.capabilities);
    for (const f of d.fieldDefinitions) {
      fields[`field.${f.key}.name`] = f.name;
      fields[`field.${f.key}.description`] = f.description;
      fields[`field.${f.key}.type`] = f.type.name;
      fields[`field.${f.key}.required`] = String(f.required);
      for (const v of f.validations) {
        fields[`field.${f.key}.validation.${v.name}`] = mapDefinitionIds(v.value, idToType);
      }
    }
    const key = `metaobject definition · ${d.type}`;
    entries.push({ key, handle: key, fields });
  }

  for (const d of metafields) {
    const fields: Record<string, string | null> = {
      name: d.name,
      description: d.description,
      type: d.type.name,
      // Pinned or not, not the position: positions depend on every other pin, and the API can only pin or unpin.
      pinned: String(d.pinnedPosition != null),
    };
    addCommon(fields, d.access, d.capabilities);
    for (const v of d.validations) fields[`validation.${v.name}`] = mapDefinitionIds(v.value, idToType);
    const key = `metafield definition · ${d.ownerType} · ${d.namespace}.${d.key}`;
    entries.push({ key, handle: key, fields });
  }

  return entries;
}
