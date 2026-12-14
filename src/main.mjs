#!/usr/bin/env node
import {dispatch, Refusal} from './provider.mjs';
import {compareCatalog, introspectDialect, postgresDivergences} from './catalog.mjs';
import dialects from './dialects.json' with {type:'json'};

function allOperations() {
  const ops = [];
  for (const dialect of ['postgres', 'mysql', 'mariadb', 'sqlite']) {
    for (const op of dialects.operations[dialect] ?? []) {
      if (!ops.includes(op)) ops.push(op);
    }
  }
  return ops;
}

function describe(id) {
  const capabilities = ['storage.postgres','storage.mysql','storage.mariadb','storage.sqlite'];
  for (const [dialect, operations] of Object.entries(dialects.operations)) {
    for (const op of operations) capabilities.push('sql/v1/' + dialect + '/' + op);
  }
  return {id, version:'0.2.0', rules_api:['lekalo/contract-rules/v1'],
    capabilities:capabilities.sort(), operations:['check','describe','sql.dispatch', ...allOperations()]};
}

function sqlDispatch(request) {
  const {dialect, operation, input} = request ?? {};
  if (!request || Object.keys(request).length !== 3 || typeof dialect !== 'string' || !dialect || typeof operation !== 'string' || !operation ||
      !input || typeof input !== 'object' || Array.isArray(input)) throw new Refusal('input-invalid');
  if (!Object.hasOwn(dialects.operations, dialect) || !dialects.operations[dialect].includes(operation)) {
    throw new Refusal('operation-unsupported');
  }
  if (operation === 'storage.compare-types') {
    if (Object.keys(input).length !== 1) throw new Refusal('input-invalid');
    return compareCatalog(dialect,input.types);
  }
  if (operation === 'storage.introspect-dialect') {
    return introspectDialect(dialect, input, false);
  }
  if (operation === 'storage.divergences') {
    return postgresDivergences(input);
  }
  try {
    return dispatch(operation,input);
  } catch (error) {
    if (error instanceof TypeError) throw new Refusal('input-invalid');
    throw error;
  }
}

function handle(id, operation, input) {
  if (operation === 'describe') return describe(id);
  if (operation === 'check') {
    if (input?.rules?.length) throw Error('contract-checks-unsupported');
    return {state:'complete',facts:{}};
  }
  if (operation === 'storage.compare-types') {
    if (!['mysql','mariadb'].includes(input?.engine)) throw Error('input-invalid');
    return compareCatalog(input.engine, input.types, true);
  }
  if (id === 'lekalo-mysql' && operation !== 'sql.dispatch' && !allOperations().includes(operation)) {
    throw Error('operation-unsupported');
  }
  try {
    if (operation === 'sql.dispatch') return {value:sqlDispatch(input)};
    if (operation === 'storage.introspect-dialect') return {value:introspectDialect('', input, true)};
    if (operation === 'storage.divergences') return {value:postgresDivergences(input)};
    return {value:dispatch(operation,input)};
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return {error:{kind:error.kind, detail:error.message}};
  }
}

async function serve(id) {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw Error('request-size');
    chunks.push(chunk);
  }
  const req = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
  if (req?.protocol !== 'lekalo/runtime/v1' || typeof req.request_id !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(req.request_id) || typeof req.operation !== 'string') {
    throw Error('request-envelope');
  }
  const result = handle(id, req.operation, req.input);
  process.stdout.write(JSON.stringify({protocol:req.protocol, request_id:req.request_id, result}));
}
function run(id) {
  serve(id).catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
}
run('lekalo-sql');
