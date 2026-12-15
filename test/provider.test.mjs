import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {basename} from 'node:path';
import {dispatch,renderDdl,mapType,renderDefault,sequenceDefault,indexName,matrix} from '../src/provider.mjs';
const read = name => JSON.parse(readFileSync(new URL(name,import.meta.url)));
// This fixture is the external provider DTO, assembled from the existing host
// goldens. No runtime or host implementation is imported into the package.
function fixture() {
  const {projection}=read('engine-input.json'), attachment=read('attachment.json'), profile=read('profile.json');
  const declared=attachment.projections.find(p=>p.namespace==='postgres');
  const typed = (value,type) => ({kind:typeof value==='boolean'?'boolean':typeof value==='number'?'integer':type?.name==='decimal'?'decimal':'text',value:typeof value==='number'?String(value):value});
  for (const table of projection.tables) {
    const entity=attachment.entities.find(e=>e.entityKey===table.entity);
    const declaration=declared.tables.find(t=>t.entity===table.entity);
    table.enumMembers={};
    for (const column of table.columns) {
      column.generated=column.generatedKind;
      const field=entity.fields.find(f=>f.field===column.name);
      if (column.origin==='field' && field) column.sourceType=field.type;
      if (field?.type.name==='enum') table.enumMembers[column.name]=field.type.members;
      if (column.default?.kind==='literal') column.default.value=typed(column.default.value,field?.type);
    }
    table.checks=(declaration.checks ?? []).map(c=>({...c,predicates:c.where}));
    for (const check of table.checks) for (const p of check.predicates) if (p.value!==undefined) p.value=typed(p.value);
    for (const index of table.indexes ?? []) for (const p of index.where ?? []) if (p.value!==undefined) p.value=typed(p.value);
  }
  for (const join of projection.joins) {
    const relation=attachment.relations.find(r=>r.relationId===join.relation);
    join.references=[relation.owner,relation.target].map(e=>{const table=projection.tables.find(t=>t.entity===e);return {table:table.table,column:table.primaryKey[0]};});
  }
  return {profile,projection};
}
test('complete PostgreSQL DDL is byte-compatible with the pre-extraction golden',()=>{
  const {profile,projection}=fixture();
  const actual=renderDdl(profile,projection), expected=read('ddl.golden.json');
  assert.equal(actual.engineVersion,expected.engineVersion);
  assert.deepEqual(actual.statements,expected.statements);
});
test('version rows and capability differences are owner data',()=>{
  assert.deepEqual(matrix.rows.map(r=>r.major),[15,16,17,18]);
  for (const row of matrix.rows) {assert.equal(row.answers.length,17);assert.deepEqual(row.answers.map(a=>a[0]),matrix.rows[0].answers.map(a=>a[0]));}
  assert.equal(new Map(matrix.rows[0].answers).get('storage.postgres.sql_json'),'partial');
  assert.equal(new Map(matrix.rows[3].answers).get('storage.postgres.temporal_constraint'),'full');
});
test('type policies preserve native, JSON and refused cases',()=>{
  const p={json:'jsonb',array:'native',enum:'check'};
  for (const [name,sql] of Object.entries({boolean:'boolean',integer:'bigint',text:'text',uuid:'uuid',date:'date',timestamp:'timestamptz',binary:'bytea',json:'jsonb',enum:'varchar(64)'})) assert.equal(mapType({name},p),sql);
  assert.equal(mapType({name:'array',element:{name:'uuid'}},p),'uuid[]');
  assert.equal(mapType({name:'array',element:{name:'uuid'}},{...p,array:'json'}),'jsonb');
  assert.throws(()=>mapType({name:'array'},{...p,array:'unsupported'}),/array-unsupported/);
  assert.throws(()=>mapType({name:'enum'},{...p,enum:'native_enum'}),/native-enum/);
});
test('defaults preserve exact integers, decimals, quoting and bounded names',()=>{
  for (const value of ['-9223372036854775808','9223372036854775807']) assert.equal(renderDefault({kind:'literal',value:{kind:'integer',value}},'task'),value);
  assert.equal(renderDefault({kind:'literal',value:{kind:'decimal',value:'1234567890.123456789'}},'task'),'1234567890.123456789');
  assert.equal(renderDefault({kind:'literal',value:{kind:'text',value:"a'b"}},'task'),"'a''b'");
  assert.equal(sequenceDefault('task','id'),"nextval('seq_task_id')");
  assert.equal(indexName('task',{columns:['id'],unique:true}),'idx_task_id_uq');
  assert.throws(()=>sequenceDefault('a'.repeat(60),'id'),/sequence-name/);
  assert.throws(()=>dispatch('storage.execute',{}),/operation-unsupported/);
});
test('single-file binary echoes envelope and handles an external DTO',()=>{
  const request={protocol:'lekalo/runtime/v1',request_id:'sha256:'+'a'.repeat(64),operation:'storage.ddl',input:fixture()};
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../bin/lekalo-postgres.mjs', import.meta.url))],{input:JSON.stringify(request),encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const reply=JSON.parse(result.stdout); assert.equal(reply.request_id,request.request_id);assert.equal(reply.protocol,request.protocol);
  assert.deepEqual(reply.result.value.statements,read('ddl.golden.json').statements);
});

const goProvider = process.env.LEKALO_SQL_GO_BIN ?? process.env.LEKALO_POSTGRES_GO_BIN;
test('Go executable matches the packaged provider over the runtime protocol', {skip: !goProvider}, () => {
  const {profile, projection} = fixture();
  const name = basename(goProvider).startsWith('lekalo-postgres') ? 'lekalo-postgres' : 'lekalo-sql';
  const executable = fileURLToPath(new URL('../bin/' + name + '.mjs', import.meta.url));
  const typePolicies = {json: 'jsonb', enum: 'check', array: 'native'};
  const cases = [
    ['describe', {}],
    ['check', {rules: []}],
    ['storage.matrix', {}],
    ['storage.assignment-cast', {from:'numeric(10,2)',to:'numeric(12,4)'}],
    ['storage.assignment-cast', {from:'bigint',to:'integer'}],
    ['storage.assignment-cast', {from:'integer'}],
    ['storage.ddl', {profile, projection}],
    ['storage.ddl', {profile: {...profile, engineVersion: '14.0.0'}, projection}],
    ['storage.table', {profile, table: projection.tables[0]}],
    ['storage.join', {join: projection.joins[0]}],
    ['storage.type', {policies: typePolicies, type: {name: 'array', element: {name: 'decimal', precision: 19, scale: 5}}}],
    ['storage.type', {policies: {...typePolicies, enum: 'native_enum'}, type: {name: 'enum'}}],
    ['storage.type', {policies: {...typePolicies, array: 'unsupported'}, type: {name: 'array'}}],
    ['storage.type', {policies: typePolicies, type: {name: 'tsvector'}}],
    ['storage.sequence', {table: 'task', column: 'id'}],
    ['storage.sequence', {table: 'a'.repeat(60), column: 'id'}],
    ['storage.index-name', {table: 'task', index: {columns: ['id'], unique: true}}],
    ['storage.execute', {}],
    ['storage.normalize-default', {expressions: ["nextval('seq_task_id'::regclass)", '  0  ', 'now()', "nextval('a'::regclass)::regclass"]}],
    ['storage.normalize-default', {expressions: []}],
    ['storage.normalize-default', {expressions: [null]}],
    ['storage.normalize-default', {expressions: ['a'], extra: true}],
    ['storage.divergences', {}],
    ['storage.divergences', {source: 'postgres', target: 'mysql'}],
    ['storage.divergences', {source: 'postgres', target: 'mariadb'}],
    ['storage.divergences', {source: 'mysql', target: 'postgres'}],
    ['storage.divergences', {source: 'postgres'}],
    ['storage.render-statements', {statements: []}],
    ['storage.render-statements', {statements: allMigrationStatements(profile, projection)}],
    ['storage.render-statements', {statements: [{op: 'unknown-op'}]}],
    ['storage.render-statements', {statements: [{op: 'add-column', table: 'task', column: 'c', storageType: 'text', generated: 'computed', nullable: true}]}],
    ['storage.render-statements', {statements: [{op: 'backfill-column', table: 'task', column: 'c', storageType: 'uuid'}]}],
    ['storage.render-statements', {statements: [{op: 'backfill-column', table: 'task', column: 'c'}]}],
    ['storage.render-statements', {statements: [{op: 'create-policy', table: 'task', name: 'pol_task_tenant', column: 'tenant_id', sessionVariable: 'x', castType: 'uuid'}]}],
    ['storage.render-statements', {statements: [{op: 'add-foreign-key', table: 'task', column: 'owner_id', targetTable: 'user', targetColumn: '', onDelete: 'CASCADE'}]}],
    ['storage.render-statements', {statements: [{op: 'add-foreign-key', table: 'task', column: 'owner_id', targetTable: 'user', targetColumn: 'id', onDelete: 'INVALID'}]}],
    ['storage.render-statements', {statements: [{op: 'row-security', table: 'task', forward: 'ENABLE', reverse: 'BOGUS'}]}],
    ['storage.render-statements', {statements: [{op: 'rename-relation', family: 'VIEW', from: 'a', to: 'b'}]}],
    ['storage.render-statements', {statements: [{op: 'rename-member', table: 'task', family: 'INDEX', from: 'a', to: 'b'}]}],
    ['storage.render-statements', {statements: [{op: 'alter-column-nullable', table: 'task', column: 'note'}]}],
    ['storage.render-statements', {statements: [{op: 'add-check', table: 'task', name: 'chk_a', predicates: []}]}],
    ['storage.render-statements', {statements: [{op: 'add-enum-check', table: 'task', column: 'status', members: []}]}],
    ['storage.render-statements', {statements: [{op: 'alter-column-type', table: 'task', column: 'note', storageType: 'text; DROP TABLE x'}]}],
    ['storage.render-statements', {statements: [{op: 'create-index', table: 'task', unique: false, columns: []}]}],
    ['storage.render-statements', {statements: [{op: 'create-extension', name: 'BAD'}]}],
    ['storage.render-statements', {statements: [], extra: 1}],
  ];
  for (const [kind, value] of [
    ['integer', '-9223372036854775808'],
    ['integer', '9223372036854775807'],
    ['decimal', '1234567890.123456789'],
    ['text', "a'é<&"],
    ['boolean', false],
    ['integer', 2147483647],
  ]) {
    cases.push(['storage.default', {table: 'task', value: {kind: 'literal', value: {kind, value}}}]);
  }
  cases.push(['storage.table', {
    profile,
    table: {
      ...projection.tables[0],
      columns: [{...projection.tables[0].columns[0], generated: 'computed'}],
    },
  }]);

  const requestID = 'sha256:' + 'a'.repeat(64);
  for (const [operation,input] of [...cases]) {
    if (operation.startsWith('storage.') && operation !== 'storage.execute') {
      cases.push(['sql.dispatch',{dialect:'postgres',operation,input}]);
    }
  }
  cases.push(
    ['storage.introspect-dialect', {dialect: 'mysql', engine: 'mysql', version: '8.0.36', sqlMode: ['ERROR_FOR_DIVISION_BY_ZERO','NO_ENGINE_SUBSTITUTION','NO_ZERO_DATE','NO_ZERO_IN_DATE','STRICT_TRANS_TABLES'], tableEngines: ['innodb','myisam']}],
    ['storage.introspect-dialect', {dialect: 'mariadb', engine: 'mysql', version: '10.11.6', sqlMode: ['STRICT_TRANS_TABLES'], tableEngines: []}],
    ['storage.introspect-dialect', {dialect: 'postgres', engine: 'postgres', version: '16.0', sqlMode: [], tableEngines: []}],
    ['storage.introspect-dialect', {engine: 'mysql', version: '8.0.36', sqlMode: [], tableEngines: []}],
    ['sql.dispatch', {dialect: 'mysql', operation: 'storage.introspect-dialect', input: {engine: 'mysql', version: '8.0.36', sqlMode: ['ERROR_FOR_DIVISION_BY_ZERO','NO_ENGINE_SUBSTITUTION','NO_ZERO_DATE','NO_ZERO_IN_DATE','STRICT_TRANS_TABLES'], tableEngines: ['innodb']}}],
    ['sql.dispatch', {dialect: 'mariadb', operation: 'storage.introspect-dialect', input: {engine: 'mariadb', version: '11.4.2', sqlMode: ['ANSI_QUOTES','ERROR_FOR_DIVISION_BY_ZERO','NO_ENGINE_SUBSTITUTION','NO_ZERO_DATE','NO_ZERO_IN_DATE','STRICT_TRANS_TABLES'], tableEngines: ['innodb','aria']}}],
    ['sql.dispatch', {dialect: 'mysql', operation: 'storage.divergences', input: {}}],
    ['sql.dispatch', {dialect: 'mariadb', operation: 'storage.divergences', input: {source: 'postgres', target: 'mariadb'}}],
  );
  for (const [operation, input] of cases) {
    const request = JSON.stringify({protocol: 'lekalo/runtime/v1', request_id: requestID, operation, input});
    const options = {input: request, encoding: 'utf8', timeout: 5000};
    const legacy = spawnSync(process.execPath, [executable], options);
    const native = spawnSync(goProvider, [], options);
    assert.equal(legacy.status, 0, operation + ': ' + legacy.stderr);
    assert.equal(native.status, 0, operation + ': ' + native.stderr);
    assert.deepEqual(JSON.parse(native.stdout), JSON.parse(legacy.stdout), operation);
  }
});

function allMigrationStatements(profile, projection) {
  return [
    {op: 'create-extension', name: 'pgcrypto'},
    {op: 'create-sequence', name: 'seq_task_num'},
    {op: 'drop-sequence', name: 'seq_task_num'},
    {op: 'sequence-owner', name: 'seq_task_num', table: 'task', column: 'num'},
    {op: 'drop-table', table: 'old_task'},
    {op: 'rename-relation', family: 'TABLE', from: 'focus_session', to: 'session'},
    {op: 'rename-relation', family: 'INDEX', from: 'idx_old', to: 'idx_new'},
    {op: 'rename-relation', family: 'SEQUENCE', from: 'seq_old_id', to: 'seq_new_id'},
    {op: 'rename-member', table: 'task', family: 'COLUMN', from: 'title', to: 'summary'},
    {op: 'rename-member', table: 'task', family: 'CONSTRAINT', from: 'pk_old', to: 'pk_task'},
    {op: 'drop-index', name: 'idx_task_due'},
    {op: 'create-index', name: 'idx_task_due', table: 'task', unique: false, columns: ['due_date']},
    {op: 'create-index', table: 'task', unique: true, columns: ['tenant_id', 'slug'], where: [{column: 'deleted_at', op: 'is-null'}, {column: 'status', op: 'ne', value: {kind: 'text', value: "a'b"}}]},
    {op: 'drop-constraint', table: 'session', name: 'fk_session_task_id'},
    {op: 'add-foreign-key', table: 'session', name: 'fk_session_focus_task_id', column: 'focus_task_id', targetTable: 'task', targetColumn: 'id', onDelete: 'RESTRICT'},
    {op: 'add-foreign-key', table: 'session', column: 'owner_id', targetTable: 'member', targetColumn: 'id', onDelete: 'SET NULL'},
    {op: 'add-primary-key', table: 'session', name: 'pk_session', columns: ['tenant_id', 'id']},
    {op: 'add-check', table: 'task', name: 'chk_task_state', predicates: [{column: 'status', op: 'eq', value: {kind: 'text', value: 'open'}}, {column: 'archived_at', op: 'is-not-null'}, {column: 'note', op: 'eq', value: null}]},
    {op: 'add-enum-check', table: 'task', name: 'chk_task_color', column: 'color', members: ['red', "o'clock", 'blue']},
    {op: 'add-enum-check', table: 'task', column: 'priority', members: ['low', 'high']},
    {op: 'create-policy', table: 'session', name: 'pol_session_tenant', column: 'tenant_id', sessionVariable: 'lekalo.tenant_id', castType: 'uuid'},
    {op: 'drop-policy', table: 'session', name: 'pol_session_tenant'},
    {op: 'row-security', table: 'task', forward: 'ENABLE', reverse: 'DISABLE'},
    {op: 'row-security', table: 'task', forward: 'FORCE', reverse: 'NO FORCE'},
    {op: 'row-security', table: 'task', forward: 'DISABLE', reverse: 'ENABLE'},
    {op: 'add-column', table: 'task', column: 'seq_id', storageType: 'bigint', generated: 'identity', nullable: false},
    {op: 'add-column', table: 'task', column: 'num', storageType: 'bigint', generated: 'sequence', nullable: false},
    {op: 'add-column', table: 'task', column: 'minutes', storageType: 'bigint', default: {kind: 'literal', value: {kind: 'integer', value: '0'}}, nullable: false},
    {op: 'add-column', table: 'task', column: 'note', storageType: 'text', nullable: true},
    {op: 'drop-column', table: 'task', column: 'due_date'},
    {op: 'backfill-column', table: 'task', column: 'active', storageType: 'boolean'},
    {op: 'backfill-column', table: 'task', column: 'minutes', storageType: 'bigint'},
    {op: 'backfill-column', table: 'task', column: 'note', storageType: 'text'},
    {op: 'backfill-column', table: 'task', column: 'created_at', default: {kind: 'now'}},
    {op: 'backfill-column', table: 'task', column: 'seq_no', default: {kind: 'sequence', ref: 'seq_no'}},
    {op: 'backfill-column', table: 'task', column: 'label', literal: {kind: 'text', value: "a'b"}},
    {op: 'alter-column-type', table: 'task', column: 'title', storageType: 'varchar(256)'},
    {op: 'alter-column-default', table: 'task', column: 'minutes', default: {kind: 'literal', value: {kind: 'integer', value: '15'}}},
    {op: 'alter-column-default', table: 'task', column: 'minutes', default: null},
    {op: 'alter-column-nullable', table: 'task', column: 'note', nullable: true},
    {op: 'alter-column-nullable', table: 'task', column: 'minutes', nullable: false},
    {op: 'create-table', profile, table: projection.tables[0]},
    {op: 'create-join', join: projection.joins[0]},
  ];
}

test('storage.render-statements renders every migration statement byte-for-byte with inverses', () => {
  const {profile, projection} = fixture();
  const result = dispatch('storage.render-statements', {statements: allMigrationStatements(profile, projection)});
  const expected = [
    {forward: 'CREATE EXTENSION IF NOT EXISTS "pgcrypto";', inverse: null},
    {forward: 'CREATE SEQUENCE "seq_task_num";', inverse: null},
    {forward: 'DROP SEQUENCE "seq_task_num";', inverse: null},
    {forward: 'ALTER SEQUENCE "seq_task_num" OWNED BY "task"."num";', inverse: 'ALTER SEQUENCE "seq_task_num" OWNED BY NONE;'},
    {forward: 'DROP TABLE "old_task";', inverse: null},
    {forward: 'ALTER TABLE "focus_session" RENAME TO "session";', inverse: 'ALTER TABLE "session" RENAME TO "focus_session";'},
    {forward: 'ALTER INDEX "idx_old" RENAME TO "idx_new";', inverse: 'ALTER INDEX "idx_new" RENAME TO "idx_old";'},
    {forward: 'ALTER SEQUENCE "seq_old_id" RENAME TO "seq_new_id";', inverse: 'ALTER SEQUENCE "seq_new_id" RENAME TO "seq_old_id";'},
    {forward: 'ALTER TABLE "task" RENAME COLUMN "title" TO "summary";', inverse: 'ALTER TABLE "task" RENAME COLUMN "summary" TO "title";'},
    {forward: 'ALTER TABLE "task" RENAME CONSTRAINT "pk_old" TO "pk_task";', inverse: 'ALTER TABLE "task" RENAME CONSTRAINT "pk_task" TO "pk_old";'},
    {forward: 'DROP INDEX "idx_task_due";', inverse: null},
    {forward: 'CREATE INDEX "idx_task_due" ON "task" ("due_date");', inverse: 'DROP INDEX "idx_task_due";'},
    {forward: `CREATE UNIQUE INDEX "idx_task_tenant_id_slug_uq" ON "task" ("tenant_id", "slug") WHERE "deleted_at" IS NULL AND "status" <> 'a''b';`, inverse: 'DROP INDEX "idx_task_tenant_id_slug_uq";'},
    {forward: 'ALTER TABLE "session" DROP CONSTRAINT "fk_session_task_id";', inverse: null},
    {forward: 'ALTER TABLE "session" ADD CONSTRAINT "fk_session_focus_task_id" FOREIGN KEY ("focus_task_id") REFERENCES "task"("id") ON DELETE RESTRICT;', inverse: 'ALTER TABLE "session" DROP CONSTRAINT "fk_session_focus_task_id";'},
    {forward: 'ALTER TABLE "session" ADD CONSTRAINT "fk_session_owner_id" FOREIGN KEY ("owner_id") REFERENCES "member"("id") ON DELETE SET NULL;', inverse: 'ALTER TABLE "session" DROP CONSTRAINT "fk_session_owner_id";'},
    {forward: 'ALTER TABLE "session" ADD CONSTRAINT "pk_session" PRIMARY KEY ("tenant_id", "id");', inverse: 'ALTER TABLE "session" DROP CONSTRAINT "pk_session";'},
    {forward: `ALTER TABLE "task" ADD CONSTRAINT "chk_task_state" CHECK ("status" = 'open' AND "archived_at" IS NOT NULL AND "note" IS NOT NULL);`, inverse: 'ALTER TABLE "task" DROP CONSTRAINT "chk_task_state";'},
    {forward: `ALTER TABLE "task" ADD CONSTRAINT "chk_task_color" CHECK ("color" IN ('red', 'o''clock', 'blue'));`, inverse: 'ALTER TABLE "task" DROP CONSTRAINT "chk_task_color";'},
    {forward: `ALTER TABLE "task" ADD CONSTRAINT "chk_task_priority" CHECK ("priority" IN ('low', 'high'));`, inverse: 'ALTER TABLE "task" DROP CONSTRAINT "chk_task_priority";'},
    {forward: `CREATE POLICY "pol_session_tenant" ON "session" USING ("tenant_id" = current_setting('lekalo.tenant_id')::uuid);`, inverse: 'DROP POLICY "pol_session_tenant" ON "session";'},
    {forward: 'DROP POLICY "pol_session_tenant" ON "session";', inverse: null},
    {forward: 'ALTER TABLE "task" ENABLE ROW LEVEL SECURITY;', inverse: 'ALTER TABLE "task" DISABLE ROW LEVEL SECURITY;'},
    {forward: 'ALTER TABLE "task" FORCE ROW LEVEL SECURITY;', inverse: 'ALTER TABLE "task" NO FORCE ROW LEVEL SECURITY;'},
    {forward: 'ALTER TABLE "task" DISABLE ROW LEVEL SECURITY;', inverse: 'ALTER TABLE "task" ENABLE ROW LEVEL SECURITY;'},
    {forward: 'ALTER TABLE "task" ADD COLUMN "seq_id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL;', inverse: null},
    {forward: `ALTER TABLE "task" ADD COLUMN "num" bigint DEFAULT nextval('seq_task_num') NOT NULL;`, inverse: null},
    {forward: 'ALTER TABLE "task" ADD COLUMN "minutes" bigint DEFAULT 0 NOT NULL;', inverse: null},
    {forward: 'ALTER TABLE "task" ADD COLUMN "note" text;', inverse: null},
    {forward: 'ALTER TABLE "task" DROP COLUMN "due_date";', inverse: null},
    {forward: 'UPDATE "task" SET "active" = FALSE WHERE "active" IS NULL;', inverse: null},
    {forward: 'UPDATE "task" SET "minutes" = 0 WHERE "minutes" IS NULL;', inverse: null},
    {forward: `UPDATE "task" SET "note" = '' WHERE "note" IS NULL;`, inverse: null},
    {forward: 'UPDATE "task" SET "created_at" = now() WHERE "created_at" IS NULL;', inverse: null},
    {forward: `UPDATE "task" SET "seq_no" = nextval('seq_task_seq_no') WHERE "seq_no" IS NULL;`, inverse: null},
    {forward: `UPDATE "task" SET "label" = 'a''b' WHERE "label" IS NULL;`, inverse: null},
    {forward: 'ALTER TABLE "task" ALTER COLUMN "title" TYPE varchar(256);', inverse: null},
    {forward: 'ALTER TABLE "task" ALTER COLUMN "minutes" SET DEFAULT 15;', inverse: null},
    {forward: 'ALTER TABLE "task" ALTER COLUMN "minutes" DROP DEFAULT;', inverse: null},
    {forward: 'ALTER TABLE "task" ALTER COLUMN "note" DROP NOT NULL;', inverse: 'ALTER TABLE "task" ALTER COLUMN "note" SET NOT NULL;'},
    {forward: 'ALTER TABLE "task" ALTER COLUMN "minutes" SET NOT NULL;', inverse: 'ALTER TABLE "task" ALTER COLUMN "minutes" DROP NOT NULL;'},
    {forward: dispatch('storage.table', {profile, table: projection.tables[0]}), inverse: null},
    {forward: dispatch('storage.join', {join: projection.joins[0]}), inverse: null},
  ];
  assert.deepEqual(result, {statements: expected});
  assert.deepEqual(dispatch('storage.render-statements', {statements: []}), {statements: []});
  assert.throws(() => dispatch('storage.render-statements', {statements: [{op: 'add-column', table: 'task', column: 'x', storageType: 'text', generated: 'computed', nullable: true}]}), err => err.kind === 'render' && err.message === 'computed-column');
  assert.throws(() => dispatch('storage.render-statements', {statements: [{op: 'backfill-column', table: 'task', column: 'x', storageType: 'uuid'}]}), err => err.kind === 'render' && err.message === 'backfill-literal');
  assert.throws(() => dispatch('storage.render-statements', {statements: [{op: 'unknown'}]}), /statement-unsupported/);
});

test('storage.normalize-default trims and strips ::regclass casts', () => {
  assert.deepEqual(
    dispatch('storage.normalize-default', {expressions: ["nextval('seq_task_id'::regclass)", '  0  ', 'now()', '']}),
    {expressions: ["nextval('seq_task_id')", '0', 'now()', '']},
  );
  assert.deepEqual(dispatch('storage.normalize-default', {expressions: []}), {expressions: []});
  assert.throws(() => dispatch('storage.normalize-default', {expressions: [123]}), /input-invalid/);
});

test('assignment casts preserve the closed migration rewrite policy', () => {
  for (const {source, target, allowed} of read('assignment-casts.json')) {
    assert.equal(dispatch('storage.assignment-cast', {from:source,to:target}), allowed, `${source} -> ${target}`);
  }
  assert.throws(() => dispatch('storage.assignment-cast', {from:'text'}), /input-invalid/);
});

test('storage.batch executes sub-requests in order and preserves per-item refusals', () => {
  const policies = {json:'jsonb', enum:'check', array:'unsupported'};
  const result = dispatch('storage.batch', {
    requests: [
      {operation: 'storage.type', input: {type: {name: 'integer'}, policies}},
      {operation: 'storage.type', input: {type: {name: 'array', element: {name: 'text'}}, policies}},
      {operation: 'storage.sequence', input: {table: 'task', column: 'id'}},
      {operation: 'storage.default', input: {table: 'task', value: {kind: 'literal', value: {kind: 'boolean', value: true}}}},
      {operation: 'storage.index-name', input: {table: 'task', index: {name: null, columns: ['tenant_id', 'slug'], unique: true, where: []}}},
      {operation: 'storage.assignment-cast', input: {from: 'integer', to: 'bigint'}},
      {operation: 'storage.unknown', input: {}},
    ],
  });
  assert.deepEqual(result, {
    results: [
      {value: 'bigint'},
      {error: {kind: 'render', detail: 'array-unsupported'}},
      {value: "nextval('seq_task_id')"},
      {value: 'TRUE'},
      {value: 'idx_task_tenant_id_slug_uq'},
      {value: true},
      {error: {kind: 'mapping', detail: 'operation-unsupported'}},
    ],
  });
  assert.deepEqual(dispatch('storage.batch', {requests: []}), {results: []});
  assert.throws(() => dispatch('storage.batch', {requests: [{operation: 'storage.batch', input: {requests: []}}]}), /input-invalid/);
  assert.throws(() => dispatch('storage.batch', {requests: [{operation: 'storage.type', input: null}]}), /input-invalid/);
  assert.throws(() => dispatch('storage.batch', {requests: [], extra: 1}), /input-invalid/);
});
