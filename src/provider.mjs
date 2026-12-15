// PostgreSQL policy and deterministic DDL implementation. Inputs contain only
// declared data; this module never connects to a database or evaluates SQL.
import matrix from './matrix.json' with {type:'json'};
export {matrix};
export class Refusal extends Error {
  constructor(detail, kind = 'mapping') { super(detail); this.kind = kind; }
}
const refuse = (detail, kind) => { throw new Refusal(detail, kind); };
export function name(value, detail = 'identifier') {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value)) refuse(detail);
  return value;
}
export const quote = value => `"${name(value)}"`;
const literal = value => {
  switch (value?.kind) {
    case 'boolean': if (typeof value.value !== 'boolean') refuse('literal'); return value.value ? 'TRUE' : 'FALSE';
    // Integers cross the wire as decimal text, preserving the full i64 range.
    case 'integer': if (!/^-?\d+$/.test(value.value)) refuse('literal'); return value.value;
    case 'decimal': if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value.value)) refuse('literal'); return value.value;
    case 'text': if (typeof value.value !== 'string') refuse('literal'); return `'${value.value.replaceAll("'", "''")}'`;
    default: return refuse('literal');
  }
};
export function mapType(type, policies, depth = 0) {
  if (depth > 32) refuse('type-depth');
  switch (type?.name) {
    case 'boolean': return 'boolean';
    case 'integer': return 'bigint';
    case 'decimal': if (!Number.isInteger(type.precision) || !Number.isInteger(type.scale)) refuse('decimal-type'); return `numeric(${type.precision},${type.scale})`;
    case 'string': if (!Number.isInteger(type.length) || type.length <= 0) refuse('string-type'); return `varchar(${type.length})`;
    case 'text': return 'text';
    case 'uuid': return 'uuid';
    case 'date': return 'date';
    case 'timestamp': return 'timestamptz';
    case 'binary': return 'bytea';
    case 'json': if (!['json','jsonb'].includes(policies.json)) refuse('json-policy'); return policies.json;
    case 'enum': if (policies.enum === 'native_enum') refuse('native-enum','render'); if (policies.enum !== 'check') refuse('enum-policy'); return 'varchar(64)';
    case 'array':
      if (policies.array === 'unsupported') refuse('array-unsupported','render');
      if (policies.array === 'json') return 'jsonb';
      if (policies.array !== 'native') refuse('array-policy');
      return `${mapType(type.element, policies, depth + 1)}[]`;
    default: return refuse('domain-type');
  }
}
export const sequenceDefault = (table, column) => `nextval('${name(`seq_${name(table)}_${name(column)}`, 'sequence-name')}')`;
export function renderDefault(value, table) {
  switch (value?.kind) {
    case 'literal': return literal(value.value);
    case 'now': return 'now()';
    case 'uuid_generate': return 'gen_random_uuid()';
    case 'sequence': return sequenceDefault(table, value.ref);
    default: return refuse('default-kind');
  }
}
export const indexName = (table, index) => name(`idx_${name(table)}_${index.columns.map(c=>name(c)).join('_')}${index.unique ? '_uq' : ''}`, 'index-name');
function predicates(rows) {
  return rows.map(row => {
    const column = quote(row.column);
    if (row.op === 'is-null') return `${column} IS NULL`;
    if (row.op === 'is-not-null') return `${column} IS NOT NULL`;
    if (!['eq','ne'].includes(row.op)) refuse('predicate');
    if (row.value === null || row.value === undefined) return `${column} IS NOT NULL`;
    return `${column} ${row.op === 'eq' ? '=' : '<>'} ${literal(row.value)}`;
  }).join(' AND ');
}
export function columnType(profile, column) {
  if (column.sourceType) return mapType(column.sourceType, profile.policies);
  if (typeof column.type !== 'string' || column.type.length > 512 || /[;\n\r\0]/.test(column.type)) refuse('storage-type');
  return column.type;
}
export function createTable(profile, table) {
  const enums = table.enumMembers ?? {};
  if (Object.keys(enums).length && profile.policies.enum === 'native_enum') refuse('native-enum','render');
  const lines = table.columns.map(column => {
    let line = `${quote(column.name)} ${columnType(profile,column)}`;
    if (column.generated === 'identity') line += ' GENERATED ALWAYS AS IDENTITY';
    else if (column.generated === 'computed') refuse('computed-column','render');
    else if (column.generated === 'sequence') line += ` DEFAULT ${sequenceDefault(table.table,column.name)}`;
    else if (column.default) line += ` DEFAULT ${renderDefault(column.default,table.table)}`;
    if (!column.nullable) line += ' NOT NULL';
    return line;
  });
  lines.push(`CONSTRAINT "pk_${name(table.table)}" PRIMARY KEY (${table.primaryKey.map(c=>quote(c)).join(', ')})`);
  for (const check of table.checks ?? []) lines.push(`CONSTRAINT ${quote(check.name)} CHECK (${predicates(check.predicates)})`);
  for (const column of table.columns) {
    const members = enums[column.name];
    if (!members) continue;
    const constraint = name(`chk_${table.table}_${column.name}`, 'check-name');
    lines.push(`CONSTRAINT ${quote(constraint)} CHECK (${quote(column.name)} IN (${members.map(v=>literal({kind:'text',value:v})).join(', ')}))`);
  }
  return `CREATE TABLE ${quote(table.table)} (${lines.join(', ')});`;
}
export function createJoin(join) {
  const lines = join.columns.map(c=>`${quote(c.name)} ${columnType({policies:{}},c)} NOT NULL`);
  if (join.uniquePair) lines.push(`CONSTRAINT "pk_${name(join.table)}" PRIMARY KEY (${join.columns.map(c=>quote(c.name)).join(', ')})`);
  return `CREATE TABLE ${quote(join.table)} (${lines.join(', ')});`;
}
export function renderDdl(profile, projection) {
  if (!matrix.rows.some(row => row.major === Number(profile.engineVersion?.split('.')[0]))) refuse('major-unpublished');
  const statements = [], owners = [];
  for (const extension of profile.extensions ?? []) if (extension.required || extension.state === 'required') statements.push(`CREATE EXTENSION IF NOT EXISTS ${quote(extension.name)};`);
  for (const table of projection.tables) for (const column of table.columns) {
    if (column.generated !== 'sequence') continue;
    const sequence = name(`seq_${table.table}_${column.name}`, 'sequence-name');
    statements.push(`CREATE SEQUENCE ${quote(sequence)};`);
    owners.push([sequence,`${quote(table.table)}.${quote(column.name)}`]);
  }
  for (const table of projection.tables) statements.push(createTable(profile,table));
  for (const join of projection.joins) statements.push(createJoin(join));
  const keys = new Map(projection.tables.map(t=>[t.table,t.primaryKey[0]]));
  const foreignKey = (table,column,target,key,action) => {
    if (!key) refuse('referenced-key-absent');
    if (!['CASCADE','RESTRICT','SET NULL','NO ACTION','SET DEFAULT'].includes(action)) refuse('delete-action');
    return `ALTER TABLE ${quote(table)} ADD CONSTRAINT ${quote(name(`fk_${table}_${column}`, 'foreign-key-name'))} FOREIGN KEY (${quote(column)}) REFERENCES ${quote(target)}(${quote(key)}) ON DELETE ${action};`;
  };
  for (const table of projection.tables) for (const fk of table.foreignKeys ?? []) statements.push(foreignKey(table.table,fk.column,fk.referencesTable,keys.get(fk.referencesTable),fk.onDelete));
  for (const join of projection.joins) for (const [i,action] of [join.onOwnerDelete,join.onTargetDelete].entries()) {
    const ref = join.references?.[i]; if (!ref) refuse('join-reference-unresolved');
    statements.push(foreignKey(join.table,join.columns[i].name,ref.table,ref.column,action));
  }
  for (const table of projection.tables) for (const index of table.indexes ?? []) {
    const where = index.where ? ` WHERE ${predicates(index.where)}` : '';
    statements.push(`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${quote(index.name ?? indexName(table.table,index))} ON ${quote(table.table)} (${index.columns.map(c=>quote(c)).join(', ')})${where};`);
  }
  for (const [sequence,owner] of owners) statements.push(`ALTER SEQUENCE ${quote(sequence)} OWNED BY ${owner};`);
  if (profile.tenancy?.enforcement === 'rls') {
    const rls = profile.tenancy.rls; if (!rls) refuse('rls-policy-missing');
    if (typeof rls.sessionVariable !== 'string' || rls.sessionVariable.length < 3 || rls.sessionVariable.length > 63 || !/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/.test(rls.sessionVariable)) refuse('rls-session-variable');
    for (const table of projection.tables) {
      const tenant = table.columns.find(c=>c.origin === 'tenant_key'); if (!tenant) continue;
      statements.push(`ALTER TABLE ${quote(table.table)} ENABLE ROW LEVEL SECURITY;`);
      if (rls.force) statements.push(`ALTER TABLE ${quote(table.table)} FORCE ROW LEVEL SECURITY;`);
      statements.push(`CREATE POLICY ${quote(name(`pol_${table.table}_tenant`, 'policy-name'))} ON ${quote(table.table)} USING (${quote(tenant.name)} = current_setting('${rls.sessionVariable}')::${tenant.type});`);
    }
  }
  return {engineVersion:profile.engineVersion,statements:statements.map((statement,i)=>({id:i+1,statement}))};
}
// PostgreSQL rewrite policy for ALTER COLUMN TYPE without a USING clause.
function assignmentCast(from, to) {
  if (typeof from !== 'string' || typeof to !== 'string') refuse('input-invalid');
  if (from === to) return true;
  const numeric = ['smallint', 'integer', 'bigint', 'real', 'double precision'];
  const rank = numeric.indexOf(from);
  if (rank !== -1) return numeric.indexOf(to) >= rank || to.startsWith('numeric(');

  const integer = value => {
    const match = /^([+-]?)0*([0-9]{1,19})$/.exec(value);
    if (!match) return null;
    const number = BigInt(match[1] + match[2]);
    return number >= -(2n ** 63n) && number < 2n ** 63n ? number : null;
  };
  if (from.startsWith('numeric(') && to.startsWith('numeric(')) {
    const size = value => {
      if (!value.endsWith(')')) return [];
      const parts = value.slice(8, -1).split(',');
      return parts.length === 2 ? parts.map(part => integer(part.trim())) : [];
    };
    const source = size(from), target = size(to);
    return source.length === 2 && target.length === 2 &&
      source.every((n, i) => n !== null && target[i] !== null && target[i] >= n);
  }
  const source = from.startsWith('varchar('), target = to.startsWith('varchar(');
  if (source && target) {
    const length = value => value.endsWith(')') ? integer(value.slice(8, -1)) : null;
    const a = length(from), b = length(to);
    return a !== null && b !== null && b >= a;
  }
  return (source && to === 'text') || (from === 'text' && target) ||
    (from === 'json' && to === 'jsonb') || (from === 'jsonb' && to === 'json');
}

const quoteAs = (value, detail) => `"${name(value, detail)}"`;
function nonEmptyStorageType(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[;\n\r\0]/.test(value)) refuse('storage-type');
  return value;
}
function checkSessionVariable(value) {
  if (typeof value !== 'string' || value.length < 3 || value.length > 63 || !/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/.test(value)) {
    refuse('rls-session-variable');
  }
  return value;
}
function backfillZeroLiteral(storageType) {
  switch (storageType) {
    case 'boolean': return 'FALSE';
    case 'bigint':
    case 'smallint':
    case 'integer':
    case 'real':
    case 'numeric':
    case 'double precision': return '0';
    case 'text':
    case 'varchar':
    case 'json':
    case 'jsonb': return "''";
    default: return refuse('backfill-literal', 'render');
  }
}
function reqString(item, key) {
  const value = item[key];
  if (typeof value !== 'string') refuse('input-invalid');
  return value;
}
function optString(item, key) {
  const value = item[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') refuse('input-invalid');
  return value;
}
function reqBool(item, key) {
  const value = item[key];
  if (typeof value !== 'boolean') refuse('input-invalid');
  return value;
}
function reqStringSlice(item, key, emptyDetail = 'input-invalid') {
  const value = item[key];
  if (!Array.isArray(value) || value.length === 0 || value.some(v => typeof v !== 'string')) refuse(emptyDetail);
  return value;
}
function optObject(item, key) {
  const value = item[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) refuse('input-invalid');
  return value;
}
function checkPredicates(rows) {
  if (!Array.isArray(rows) || rows.length === 0 || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    refuse('predicate');
  }
  return predicates(rows);
}

function renderStatement(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.op !== 'string') refuse('input-invalid');
  switch (item.op) {
    case 'create-extension': {
      const ext = quoteAs(reqString(item, 'name'), 'extension-name');
      return {forward: `CREATE EXTENSION IF NOT EXISTS ${ext};`, inverse: null};
    }
    case 'create-sequence': {
      const seq = quoteAs(reqString(item, 'name'), 'sequence-name');
      return {forward: `CREATE SEQUENCE ${seq};`, inverse: null};
    }
    case 'drop-sequence': {
      const seq = quoteAs(reqString(item, 'name'), 'sequence-name');
      return {forward: `DROP SEQUENCE ${seq};`, inverse: null};
    }
    case 'sequence-owner': {
      const seq = quoteAs(reqString(item, 'name'), 'sequence-name');
      const table = quote(reqString(item, 'table'));
      const column = quote(reqString(item, 'column'));
      return {
        forward: `ALTER SEQUENCE ${seq} OWNED BY ${table}.${column};`,
        inverse: `ALTER SEQUENCE ${seq} OWNED BY NONE;`,
      };
    }
    case 'drop-table': {
      const table = quote(reqString(item, 'table'));
      return {forward: `DROP TABLE ${table};`, inverse: null};
    }
    case 'rename-relation': {
      const family = reqString(item, 'family');
      if (!['TABLE', 'INDEX', 'SEQUENCE'].includes(family)) refuse('rename-family');
      const from = quote(reqString(item, 'from'));
      const to = quote(reqString(item, 'to'));
      return {
        forward: `ALTER ${family} ${from} RENAME TO ${to};`,
        inverse: `ALTER ${family} ${to} RENAME TO ${from};`,
      };
    }
    case 'rename-member': {
      const table = quote(reqString(item, 'table'));
      const family = reqString(item, 'family');
      if (!['COLUMN', 'CONSTRAINT'].includes(family)) refuse('rename-family');
      const from = quote(reqString(item, 'from'));
      const to = quote(reqString(item, 'to'));
      return {
        forward: `ALTER TABLE ${table} RENAME ${family} ${from} TO ${to};`,
        inverse: `ALTER TABLE ${table} RENAME ${family} ${to} TO ${from};`,
      };
    }
    case 'drop-index': {
      const idx = quoteAs(reqString(item, 'name'), 'index-name');
      return {forward: `DROP INDEX ${idx};`, inverse: null};
    }
    case 'create-index': {
      const tableName = name(reqString(item, 'table'));
      const explicitName = optString(item, 'name');
      const unique = reqBool(item, 'unique');
      const columns = reqStringSlice(item, 'columns', 'input-invalid');
      const quotedCols = columns.map(c => quote(c)).join(', ');
      const idxName = explicitName !== null
        ? name(explicitName, 'index-name')
        : indexName(tableName, {columns, unique});
      let whereClause = '';
      if (item.where !== undefined && item.where !== null) {
        whereClause = ` WHERE ${checkPredicates(item.where)}`;
      }
      const quotedIdx = `"${idxName}"`;
      return {
        forward: `CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${quotedIdx} ON "${tableName}" (${quotedCols})${whereClause};`,
        inverse: `DROP INDEX ${quotedIdx};`,
      };
    }
    case 'drop-constraint': {
      const table = quote(reqString(item, 'table'));
      const constraint = quote(reqString(item, 'name'));
      return {forward: `ALTER TABLE ${table} DROP CONSTRAINT ${constraint};`, inverse: null};
    }
    case 'add-foreign-key': {
      const tableName = name(reqString(item, 'table'));
      const explicitName = optString(item, 'name');
      const columnName = name(reqString(item, 'column'));
      const targetTable = quote(reqString(item, 'targetTable'));
      const targetColumnRaw = reqString(item, 'targetColumn');
      if (!targetColumnRaw) refuse('referenced-key-absent');
      const targetColumn = quote(targetColumnRaw);
      const onDelete = reqString(item, 'onDelete');
      if (!['CASCADE', 'RESTRICT', 'SET NULL', 'NO ACTION', 'SET DEFAULT'].includes(onDelete)) refuse('delete-action');
      const fkName = explicitName !== null
        ? name(explicitName, 'foreign-key-name')
        : name(`fk_${tableName}_${columnName}`, 'foreign-key-name');
      const quotedTable = `"${tableName}"`;
      const quotedFk = `"${fkName}"`;
      return {
        forward: `ALTER TABLE ${quotedTable} ADD CONSTRAINT ${quotedFk} FOREIGN KEY ("${columnName}") REFERENCES ${targetTable}(${targetColumn}) ON DELETE ${onDelete};`,
        inverse: `ALTER TABLE ${quotedTable} DROP CONSTRAINT ${quotedFk};`,
      };
    }
    case 'add-primary-key': {
      const table = quote(reqString(item, 'table'));
      const pk = quoteAs(reqString(item, 'name'), 'primary-key-name');
      const columns = reqStringSlice(item, 'columns', 'input-invalid').map(c => quote(c)).join(', ');
      return {
        forward: `ALTER TABLE ${table} ADD CONSTRAINT ${pk} PRIMARY KEY (${columns});`,
        inverse: `ALTER TABLE ${table} DROP CONSTRAINT ${pk};`,
      };
    }
    case 'add-check': {
      const table = quote(reqString(item, 'table'));
      const checkName = quoteAs(reqString(item, 'name'), 'check-name');
      const rendered = checkPredicates(item.predicates);
      return {
        forward: `ALTER TABLE ${table} ADD CONSTRAINT ${checkName} CHECK (${rendered});`,
        inverse: `ALTER TABLE ${table} DROP CONSTRAINT ${checkName};`,
      };
    }
    case 'add-enum-check': {
      const tableName = name(reqString(item, 'table'));
      const explicitName = optString(item, 'name');
      const columnName = name(reqString(item, 'column'));
      const members = reqStringSlice(item, 'members', 'enum-members');
      const checkName = explicitName !== null
        ? name(explicitName, 'check-name')
        : name(`chk_${tableName}_${columnName}`, 'check-name');
      const values = members.map(v => literal({kind: 'text', value: v})).join(', ');
      const quotedTable = `"${tableName}"`;
      const quotedCheck = `"${checkName}"`;
      return {
        forward: `ALTER TABLE ${quotedTable} ADD CONSTRAINT ${quotedCheck} CHECK ("${columnName}" IN (${values}));`,
        inverse: `ALTER TABLE ${quotedTable} DROP CONSTRAINT ${quotedCheck};`,
      };
    }
    case 'create-policy': {
      const table = quote(reqString(item, 'table'));
      const policy = quoteAs(reqString(item, 'name'), 'policy-name');
      const column = quote(reqString(item, 'column'));
      const sessionVar = checkSessionVariable(reqString(item, 'sessionVariable'));
      const castType = nonEmptyStorageType(reqString(item, 'castType'));
      return {
        forward: `CREATE POLICY ${policy} ON ${table} USING (${column} = current_setting('${sessionVar}')::${castType});`,
        inverse: `DROP POLICY ${policy} ON ${table};`,
      };
    }
    case 'drop-policy': {
      const table = quote(reqString(item, 'table'));
      const policy = quoteAs(reqString(item, 'name'), 'policy-name');
      return {forward: `DROP POLICY ${policy} ON ${table};`, inverse: null};
    }
    case 'row-security': {
      const table = quote(reqString(item, 'table'));
      const forwardAction = reqString(item, 'forward');
      const reverseAction = reqString(item, 'reverse');
      const actions = ['ENABLE', 'DISABLE', 'FORCE', 'NO FORCE'];
      if (!actions.includes(forwardAction) || !actions.includes(reverseAction)) refuse('row-security-action');
      return {
        forward: `ALTER TABLE ${table} ${forwardAction} ROW LEVEL SECURITY;`,
        inverse: `ALTER TABLE ${table} ${reverseAction} ROW LEVEL SECURITY;`,
      };
    }
    case 'add-column': {
      const tableName = name(reqString(item, 'table'));
      const columnName = name(reqString(item, 'column'));
      const storageType = nonEmptyStorageType(reqString(item, 'storageType'));
      const generated = optString(item, 'generated');
      const def = optObject(item, 'default');
      const nullable = reqBool(item, 'nullable');
      let sql = `ALTER TABLE "${tableName}" ADD COLUMN "${columnName}" ${storageType}`;
      if (generated === 'identity') sql += ' GENERATED ALWAYS AS IDENTITY';
      else if (generated === 'computed') refuse('computed-column', 'render');
      else if (generated === 'sequence') sql += ` DEFAULT ${sequenceDefault(tableName, columnName)}`;
      else if (generated !== null && generated !== '') refuse('generated-kind');
      else if (def !== null) sql += ` DEFAULT ${renderDefault(def, tableName)}`;
      if (!nullable) sql += ' NOT NULL';
      return {forward: `${sql};`, inverse: null};
    }
    case 'drop-column': {
      const table = quote(reqString(item, 'table'));
      const column = quote(reqString(item, 'column'));
      return {forward: `ALTER TABLE ${table} DROP COLUMN ${column};`, inverse: null};
    }
    case 'backfill-column': {
      const tableName = name(reqString(item, 'table'));
      const columnName = name(reqString(item, 'column'));
      const def = optObject(item, 'default');
      const lit = optObject(item, 'literal');
      const storageType = optString(item, 'storageType');
      if (def !== null && lit !== null) refuse('input-invalid');
      let rendered;
      if (def !== null) rendered = renderDefault(def, tableName);
      else if (lit !== null) rendered = literal(lit);
      else if (storageType !== null) rendered = backfillZeroLiteral(storageType);
      else refuse('input-invalid');
      return {
        forward: `UPDATE "${tableName}" SET "${columnName}" = ${rendered} WHERE "${columnName}" IS NULL;`,
        inverse: null,
      };
    }
    case 'alter-column-type': {
      const table = quote(reqString(item, 'table'));
      const column = quote(reqString(item, 'column'));
      const storageType = nonEmptyStorageType(reqString(item, 'storageType'));
      return {forward: `ALTER TABLE ${table} ALTER COLUMN ${column} TYPE ${storageType};`, inverse: null};
    }
    case 'alter-column-default': {
      const tableName = name(reqString(item, 'table'));
      const column = quote(reqString(item, 'column'));
      const def = optObject(item, 'default');
      const action = def !== null ? `SET DEFAULT ${renderDefault(def, tableName)}` : 'DROP DEFAULT';
      return {forward: `ALTER TABLE "${tableName}" ALTER COLUMN ${column} ${action};`, inverse: null};
    }
    case 'alter-column-nullable': {
      const table = quote(reqString(item, 'table'));
      const column = quote(reqString(item, 'column'));
      const nullable = reqBool(item, 'nullable');
      const prefix = `ALTER TABLE ${table} ALTER COLUMN ${column}`;
      return {
        forward: `${prefix} ${nullable ? 'DROP' : 'SET'} NOT NULL;`,
        inverse: `${prefix} ${nullable ? 'SET' : 'DROP'} NOT NULL;`,
      };
    }
    case 'create-table': {
      const profile = optObject(item, 'profile');
      const table = optObject(item, 'table');
      if (profile === null || table === null) refuse('input-invalid');
      return {forward: createTable(profile, table), inverse: null};
    }
    case 'create-join': {
      const join = optObject(item, 'join');
      if (join === null) refuse('input-invalid');
      return {forward: createJoin(join), inverse: null};
    }
    default:
      return refuse('statement-unsupported');
  }
}

export function renderStatements(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 ||
      !Array.isArray(input.statements) || input.statements.length > 512 * 256) {
    refuse('input-invalid');
  }
  return {statements: input.statements.map(renderStatement)};
}

export function normalizeDefaults(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 ||
      !Array.isArray(input.expressions) || input.expressions.length > 512 * 256) {
    refuse('input-invalid');
  }
  const expressions = input.expressions.map(expr => {
    if (typeof expr !== 'string') refuse('input-invalid');
    return expr.trim().replaceAll('::regclass', '');
  });
  return {expressions};
}

export function runBatch(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 ||
      !Array.isArray(input.requests) || input.requests.length > 512 * 256) {
    refuse('input-invalid');
  }
  const results = [];
  for (const entry of input.requests) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).length !== 2 ||
        typeof entry.operation !== 'string' || !entry.operation || entry.operation === 'storage.batch' ||
        !entry.input || typeof entry.input !== 'object' || Array.isArray(entry.input)) {
      refuse('input-invalid');
    }
    try {
      results.push({value: dispatch(entry.operation, entry.input)});
    } catch (error) {
      if (error instanceof Refusal) {
        results.push({error: {kind: error.kind, detail: error.message}});
      } else if (error instanceof TypeError) {
        results.push({error: {kind: 'mapping', detail: 'input-invalid'}});
      } else {
        throw error;
      }
    }
  }
  return {results};
}

export function dispatch(operation, input) {
  switch (operation) {
    case 'storage.matrix': return matrix;
    case 'storage.assignment-cast': return assignmentCast(input?.from, input?.to);
    case 'storage.type': return mapType(input.type,input.policies);
    case 'storage.ddl': return renderDdl(input.profile,input.projection);
    case 'storage.table': return createTable(input.profile,input.table);
    case 'storage.join': return createJoin(input.join);
    case 'storage.default': return renderDefault(input.value,input.table);
    case 'storage.sequence': return sequenceDefault(input.table,input.column);
    case 'storage.index-name': return indexName(input.table,input.index);
    case 'storage.render-statements': return renderStatements(input);
    case 'storage.normalize-default': return normalizeDefaults(input);
    case 'storage.batch': return runBatch(input);
    default: return refuse('operation-unsupported');
  }
}
