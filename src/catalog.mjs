import dialects from './dialects.json' with {type:'json'};
import {Refusal} from './provider.mjs';

const postgresNames = new Map(Object.entries(dialects.postgresTypes).flatMap(
  ([name, aliases]) => [name, ...aliases].map(alias => [alias, name])
));

function mysqlParameter(value) {
  const text = value.trim();
  if (/^\+?[0-9]+$/.test(text)) {
    const n = BigInt(text);
    if (n < 2n ** 64n) return n;
  }
  return text;
}

// The v0.4.0 catalog policy compares display parameters only if present on both sides.
function mysqlParts(type) {
  const open = type.indexOf('(');
  const close = type.lastIndexOf(')');
  const family = (open < 0 ? type : type.slice(0, open)).split(' ', 1)[0];
  const parameters = open >= 0 && close > open
    ? type.slice(open + 1, close).split(',').map(mysqlParameter) : null;
  return {family, parameters};
}
function mysqlEqual(a, b) {
  const left = mysqlParts(a), right = mysqlParts(b);
  return left.family === right.family && (!left.parameters || !right.parameters ||
    (left.parameters.length === right.parameters.length && left.parameters.every((p,i) => p === right.parameters[i])));
}

function sqliteAffinity(type) {
  const name = type.replace(/[a-z]/g, c => c.toUpperCase());
  if (name.includes('INT')) return 'INTEGER';
  if (/CHAR|CLOB|TEXT/.test(name)) return 'TEXT';
  if (name === '' || name.includes('BLOB')) return 'BLOB';
  if (/REAL|FLOA|DOUB/.test(name)) return 'REAL';
  return 'NUMERIC';
}

function postgresType(type) {
  if (/[^\x00-\x7f]/.test(type)) return null;
  const text = type.trim().toLowerCase().replace(/\s+/g,' ').replace(/\( | \)|, | ,/g, s => s.trim());
  const match = /^([a-z][a-z0-9]*(?: [a-z]+)*)(?:\(([0-9]+(?:,[0-9]+)?)\))?( (?:with|without) time zone)?((?:\[\])*)$/.exec(text);
  if (!match) return null;
  const [, base, parameters, zone = '', arrays] = match;
  const name = postgresNames.get(base + zone);
  if (!name) return null;
  let modifier = '';
  if (parameters) {
    if (name !== 'numeric' && (!['bit','bit varying','character','character varying','time with time zone',
      'time without time zone','timestamp with time zone','timestamp without time zone','interval'].includes(name) ||
      parameters.includes(','))) return null;
    modifier = '(' + parameters.split(',').map(p => p.replace(/^0+(?=[0-9])/, '')).join(',') + ')';
  }
  return name + modifier + arrays;
}

export function compareCatalog(dialect, types, legacy = false) {
  if (!Array.isArray(types) || types.length > 512*256) throw new Refusal('input-invalid');
  const equal = types.map(pair => {
    if (!legacy && (!pair || typeof pair !== 'object' || Object.keys(pair).length !== 2)) throw new Refusal('type-invalid');
    const a = pair?.declared, b = pair?.observed;
    if ([a,b].some(t => typeof t !== 'string' || (legacy ? Buffer.byteLength(t) > 64 : t.length > 512 || !t.isWellFormed() || [...t].length > 256) || (dialect !== 'sqlite' && !t))) {
      throw new Refusal('type-invalid');
    }
    switch (dialect) {
      case 'mysql':
      case 'mariadb': return mysqlEqual(a,b);
      case 'sqlite': return sqliteAffinity(a) === sqliteAffinity(b);
      case 'postgres': {
        if (a === b) return true;
        const left = postgresType(a);
        return left !== null && left === postgresType(b);
      }
      default: throw new Refusal('operation-unsupported');
    }
  });
  return {equal};
}

function parseUint32(part) {
  if (typeof part !== 'string' || !/^[0-9]+$/.test(part)) return null;
  const n = BigInt(part);
  return n <= 0xffffffffn ? Number(n) : null;
}

function versionInLine(version, dialect) {
  const parts = version.split('.');
  if (parts.length < 2) return false;
  const major = parseUint32(parts[0]);
  const minor = parseUint32(parts[1]);
  if (major === null || minor === null) return false;
  if (dialect === 'mysql') return major === 8 && minor === 0;
  if (dialect === 'mariadb') return (major === 10 && minor >= 3) || major === 11;
  return false;
}

export function introspectDialect(dialect, input, direct = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Refusal('input-invalid');
  const expectedKeys = direct ? 5 : 4;
  if (Object.keys(input).length !== expectedKeys) throw new Refusal('input-invalid');
  if (direct) {
    if (typeof input.dialect !== 'string') throw new Refusal('input-invalid');
    dialect = input.dialect;
  }
  if (dialect !== 'mysql' && dialect !== 'mariadb') throw new Refusal('operation-unsupported');
  const {engine, version, sqlMode, tableEngines} = input;
  if (typeof engine !== 'string' || typeof version !== 'string' ||
      !Array.isArray(sqlMode) || sqlMode.length > 256 || sqlMode.some(s => typeof s !== 'string') ||
      !Array.isArray(tableEngines) || tableEngines.length > 512 * 256 || tableEngines.some(s => typeof s !== 'string')) {
    throw new Refusal('input-invalid');
  }
  const {requiredSqlMode, requiredTableEngine} = dialects.mysqlIntrospection;
  return {
    engineMismatch: engine !== dialect,
    sqlModeMismatch: requiredSqlMode.some(token => !sqlMode.includes(token)),
    versionMismatch: !versionInLine(version, dialect),
    tableEngineMismatches: tableEngines.map(e => e !== requiredTableEngine),
  };
}

export function postgresDivergences(input) {
  if (input === undefined || input === null) return {divergences: dialects.postgresDivergences};
  if (typeof input !== 'object' || Array.isArray(input)) throw new Refusal('input-invalid');
  const keys = Object.keys(input);
  if (keys.length === 0) return {divergences: dialects.postgresDivergences};
  if (keys.length !== 2 || typeof input.source !== 'string' || typeof input.target !== 'string') {
    throw new Refusal('input-invalid');
  }
  if (input.source !== 'postgres' || (input.target !== 'mysql' && input.target !== 'mariadb')) {
    throw new Refusal('divergence-pair-unsupported');
  }
  return {divergences: dialects.postgresDivergences};
}
